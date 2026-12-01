import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { Model } from 'mongoose';
import type { AnyBulkWriteOperation } from 'mongoose';

import { SportsDomainReadService } from '../../sports/services/sports-domain-read.service';
import type { SportsFixtureRecord } from '../../sports/interfaces/sports-domain.interface';
import { PredictionQueue } from '../schemas/prediction-queue.schema';
import { PredictionQueueStatus } from '../enums/prediction-queue-status.enum';
import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import { PredictionQueueSyncResult } from '../interfaces/prediction-queue.interface';
import { PredictionEngineMonitorService } from './prediction-engine-monitor.service';
import { SportsCanonicalRevisionService } from '../../sports/services/sports-canonical-revision.service';
import { getPredictionSourceRevisionSnapshots } from '../utils/prediction-source-revision.util';

export type ClaimedPredictionQueueJob = Pick<
  PredictionQueue,
  | 'eventId'
  | 'attempts'
  | 'lockToken'
  | 'summaryCollectedAt'
  | 'oddsUpdatedAt'
  | 'scoreSnapshot'
  | 'fixtureSourceRevision'
  | 'sourceRevisionFingerprint'
  | 'forceRecalculation'
  | 'predictionCheckpointAt'
  | 'oddsCheckpointAt'
  | 'oddsCheckpointId'
> & { lockToken: string };

const PREDICTION_QUEUE_SYNC_PAGE_SIZE = 100;
const PREDICTION_QUEUE_SYNC_WRITE_BATCH_SIZE = 100;

const TERMINAL_FIXTURE_STATES = new Set([
  'COMPLETED',
  'POSTPONED',
  'CANCELLED',
  'CANCELED',
  'ABANDONED',
]);

const LIVE_FIXTURE_STATES = new Set([
  'LIVE',
  'HALFTIME',
  'EXTRA_TIME',
  'PENALTIES',
  'IN_PROGRESS',
  'INPLAY',
  'IN_PLAY',
  'PLAYING',
  'SUSPENDED',
  'INTERRUPTED',
]);

@Injectable()
export class PredictionQueueService {
  private readonly logger = new Logger(PredictionQueueService.name);

  constructor(
    private readonly sportsRead: SportsDomainReadService,
    private readonly sportsRevisions: SportsCanonicalRevisionService,
    @InjectModel(PredictionQueue.name)
    private readonly queueModel: Model<PredictionQueue>,
    private readonly monitor: PredictionEngineMonitorService,
  ) {}

  /**
   * Reconciles only retained Sports fixtures inside the rolling prediction
   * horizon. Fixtures further away are picked up automatically when they enter
   * this window; canonical Sports revision changes are reconciled by this same bounded pass.
   *
   * Fixtures are processed page-by-page to keep memory and MongoDB $in queries
   * bounded. Every otherwise eligible upcoming Sports fixture receives a
   * durable PENDING prediction job, independently of Grivit/Odds readiness.
   */
  async syncUpcomingFixtures(
    _force = false,
  ): Promise<PredictionQueueSyncResult> {
    const now = new Date();
    const horizonEnd = new Date(
      now.getTime() + PREDICTION_ENGINE_CONFIG.queue.forwardWindowHours * 60 * 60_000,
    );
    let cursor: string | undefined;
    let pagesScanned = 0;
    const totals: PredictionQueueSyncResult = {
      scannedFixtures: 0,
      eligibleFixtures: 0,
      enqueued: 0,
      refreshed: 0,
      missingSummary: 0,
      oddsNotReady: 0,
    };

    do {
      const page = await this.sportsRead.getFixtures({
        from: now,
        to: horizonEnd,
        limit: PREDICTION_QUEUE_SYNC_PAGE_SIZE,
        sortOrder: 'ASC',
        retainedOnly: true,
        ...(cursor ? { cursor } : {}),
      });
      pagesScanned += 1;
      const fixtures = (page.items ?? []).filter((fixture) => {
        if (!fixture?.id) return false;
        const state = String(fixture.status?.state ?? 'UNKNOWN').toUpperCase();
        if (TERMINAL_FIXTURE_STATES.has(state) || fixture.status?.isFinal === true) return false;
        if (LIVE_FIXTURE_STATES.has(state)) return false;
        const kickoff = this.toDate(fixture.kickoffAt);
        const home = fixture.competitors?.find((competitor) => competitor.homeAway === 'HOME');
        const away = fixture.competitors?.find((competitor) => competitor.homeAway === 'AWAY');
        return Boolean(
          kickoff
          && kickoff.getTime() > now.getTime()
          && kickoff.getTime() <= horizonEnd.getTime()
          && home?.teamId
          && away?.teamId,
        );
      });

      if (fixtures.length) {
        const result = await this.syncFixtureBatch(fixtures, now, false);
        totals.scannedFixtures += result.scannedFixtures;
        totals.eligibleFixtures += result.eligibleFixtures;
        totals.enqueued += result.enqueued;
        totals.refreshed += result.refreshed;
        totals.missingSummary += result.missingSummary;
      }
      cursor = page.nextCursor;
    } while (cursor);

    await this.monitor.recordQueueSync(totals);
    this.logger.log(
      `T-72 prediction schedule reconciliation completed: pages=${pagesScanned}, fixtures=${totals.scannedFixtures}, eligible=${totals.eligibleFixtures}, newlyScheduled=${totals.enqueued}, scheduleUpdates=${totals.refreshed}. Completed prediction snapshots are immutable and were not reopened.`,
    );
    return totals;
  }

  /** Register upcoming fixtures and calculate their exact immutable T-72 due time. */
  private async syncFixtureBatch(
    fixtures: SportsFixtureRecord[],
    now: Date,
    _force: boolean,
  ): Promise<PredictionQueueSyncResult> {
    if (!fixtures.length) {
      return {
        scannedFixtures: 0,
        eligibleFixtures: 0,
        enqueued: 0,
        refreshed: 0,
        missingSummary: 0,
        oddsNotReady: 0,
      };
    }

    const competitionIds = [...new Set(
      fixtures.map((fixture) => String(fixture.competitionId)).filter(Boolean),
    )];
    // Resolve all competition metadata in one projected Sports read. The old
    // per-competition Promise.all issued one MongoDB query per league on every
    // reconciliation page, even when many fixtures shared the same league.
    const competitions = await this.sportsRead.getCompetitionRegionsByIdentifiers(competitionIds);
    const priorityMap = new Map<string, number>();
    for (const competition of competitions) {
      if (!competition?.id) continue;
      const region = String(competition.region ?? '').toUpperCase();
      const priority = region === 'EUROPE' ? 400
        : region === 'WORLD' ? 350
          : region === 'AFRICA' ? 300
            : region === 'SOUTH_AMERICA' ? 300
              : region === 'NIGERIA' ? 280
                : region === 'NORTH_AMERICA' ? 240
                  : region === 'ASIA' ? 220
                    : region === 'OCEANIA' ? 200 : 100;
      priorityMap.set(String(competition.id), priority);
    }

    const eventIds = fixtures.map((fixture) => String(fixture.id));
    const sourceSnapshotsByEvent = await getPredictionSourceRevisionSnapshots(
      fixtures,
      this.sportsRevisions,
    );
    const existingRows = (await this.queueModel
      .find({ eventId: { $in: eventIds } })
      .select({
        _id: 0,
        eventId: 1,
        leagueId: 1,
        fixtureDate: 1,
        priority: 1,
        status: 1,
        availableAt: 1,
        predictionCheckpointAt: 1,
        oddsCheckpointAt: 1,
        fixtureSourceRevision: 1,
        sourceRevisionFingerprint: 1,
        modelVersion: 1,
        summaryCollectedAt: 1,
        scoreSnapshot: 1,
        retentionExpiresAt: 1,
        reason: 1,
        attempts: 1,
      })
      .lean()
      .exec()) as PredictionQueue[];
    const existingByEvent = new Map(
      existingRows.map((row) => [String(row.eventId), row]),
    );

    const operations: AnyBulkWriteOperation<PredictionQueue>[] = [];
    let enqueued = 0;
    let refreshed = 0;
    let missingSummary = 0;

    const snapshotScore = (value: unknown): number | 'NA' => {
      if (value === null || value === undefined || value === '') return 'NA';
      const number = Number(value);
      return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 'NA';
    };

    for (const fixture of fixtures) {
      const eventId = String(fixture.id);
      const kickoffAt = this.toDate(fixture.kickoffAt);
      if (!kickoffAt || kickoffAt.getTime() <= now.getTime()) continue;

      const existing = existingByEvent.get(eventId);
      // Successful, partial, failed and deliberately skipped queue rows are
      // terminal. PROCESSING is also left untouched; leases own that row.
      if (existing && [
        PredictionQueueStatus.COMPLETED,
        PredictionQueueStatus.FAILED,
        PredictionQueueStatus.SKIPPED,
        PredictionQueueStatus.PROCESSING,
      ].includes(existing.status)) {
        continue;
      }

      const state = String(fixture.status?.state ?? 'UNKNOWN').toUpperCase();
      const home = fixture.competitors?.find((item) => item.homeAway === 'HOME');
      const away = fixture.competitors?.find((item) => item.homeAway === 'AWAY');
      if (!home?.teamId || !away?.teamId || TERMINAL_FIXTURE_STATES.has(state) || LIVE_FIXTURE_STATES.has(state)) {
        continue;
      }

      const predictionCheckpointAt = new Date(
        kickoffAt.getTime()
          - PREDICTION_ENGINE_CONFIG.queue.predictionCheckpointHoursBeforeKickoff * 60 * 60_000,
      );
      const oddsCheckpointAt = new Date(
        kickoffAt.getTime()
          - PREDICTION_ENGINE_CONFIG.queue.oddsCheckpointHoursBeforeKickoff * 60 * 60_000,
      );
      const dueAt = predictionCheckpointAt.getTime() > now.getTime()
        ? predictionCheckpointAt
        : now;
      const oldAvailableAt = this.toDate(existing?.availableAt);
      const waitingForT80Retry = existing?.status === PredictionQueueStatus.PENDING
        && existing.reason === 'WAITING_FOR_T80_ODDS_SNAPSHOT'
        && oldAvailableAt !== null
        && oldAvailableAt.getTime() > now.getTime();
      const availableAt = existing?.status === PredictionQueueStatus.RETRY && oldAvailableAt
        ? new Date(Math.max(dueAt.getTime(), oldAvailableAt.getTime()))
        : waitingForT80Retry && oldAvailableAt
          ? new Date(Math.max(dueAt.getTime(), oldAvailableAt.getTime()))
          : dueAt;

      const sourceValue = fixture.source?.providerUpdatedAt
        ?? fixture.source?.collectedAt
        ?? fixture.updatedAt;
      const sourceDate = this.toDate(sourceValue) ?? kickoffAt;
      if (!this.toDate(sourceValue)) missingSummary += 1;
      const sourceSnapshot = sourceSnapshotsByEvent.get(eventId);
      const fixtureSourceRevision = sourceSnapshot?.fixtureSourceRevision ?? 0;
      const sourceRevisionFingerprint = sourceSnapshot?.fingerprint ?? '';
      const retentionExpiresAt = this.toDate(fixture.retentionExpiresAt);
      const priority = priorityMap.get(String(fixture.competitionId)) ?? 100;
      const scoreSnapshot = [
        snapshotScore(home.score),
        snapshotScore(away.score),
        state,
        String(fixture.status?.period ?? ''),
        String(fixture.status?.clock ?? fixture.status?.displayClock ?? ''),
      ].join('|');
      const status = existing?.status === PredictionQueueStatus.RETRY
        ? PredictionQueueStatus.RETRY
        : PredictionQueueStatus.PENDING;
      const reason = waitingForT80Retry
        ? 'WAITING_FOR_T80_ODDS_SNAPSHOT'
        : status === PredictionQueueStatus.RETRY
          ? 'GENERATION_RETRY_BACKOFF'
          : predictionCheckpointAt.getTime() <= now.getTime()
            ? 'PREDICTION_T72_DUE'
            : 'PREDICTION_T72_SCHEDULED';

      const setFields: Record<string, unknown> = {
        eventId,
        leagueId: String(fixture.competitionId),
        fixtureDate: kickoffAt,
        priority,
        status,
        availableAt,
        predictionCheckpointAt,
        oddsCheckpointAt,
        summaryCollectedAt: sourceDate,
        fixtureSourceRevision,
        sourceRevisionFingerprint,
        modelVersion: PREDICTION_ENGINE_CONFIG.modelVersion,
        scoreSnapshot,
        reason,
        ...(retentionExpiresAt ? { retentionExpiresAt } : {}),
      };

      const sameDate = (a: unknown, b: unknown) => {
        const left = this.toDate(a);
        const right = this.toDate(b);
        return (left?.getTime() ?? 0) === (right?.getTime() ?? 0);
      };
      const changed = !existing
        || existing.status === PredictionQueueStatus.WAITING_FOR_ODDS
        || existing.leagueId !== String(fixture.competitionId)
        || !sameDate(existing.fixtureDate, kickoffAt)
        || existing.priority !== priority
        || !sameDate(existing.availableAt, availableAt)
        || !sameDate(existing.predictionCheckpointAt, predictionCheckpointAt)
        || !sameDate(existing.oddsCheckpointAt, oddsCheckpointAt)
        || !sameDate(existing.summaryCollectedAt, sourceDate)
        || Number(existing.fixtureSourceRevision ?? -1) !== fixtureSourceRevision
        || String(existing.sourceRevisionFingerprint ?? '') !== sourceRevisionFingerprint
        || existing.modelVersion !== PREDICTION_ENGINE_CONFIG.modelVersion
        || String(existing.scoreSnapshot ?? '') !== scoreSnapshot
        || existing.status !== status
        || existing.reason !== reason
        || (retentionExpiresAt && !sameDate(existing.retentionExpiresAt, retentionExpiresAt));
      if (!changed) continue;

      const update: Record<string, unknown> = {
        $set: setFields,
        $unset: {
          forceRecalculation: 1,
          refreshRequestedAt: 1,
          refreshRequestedReason: 1,
          sourceChangeEventId: 1,
          errorMessage: 1,
          lockedAt: 1,
          lockToken: 1,
          completedAt: 1,
          generatedAt: 1,
          generatedRunId: 1,
          oddsCheckpointId: 1,
          ...(!retentionExpiresAt ? { retentionExpiresAt: 1 } : {}),
        },
      };
      if (!existing) {
        (update as any).$setOnInsert = { attempts: 0, refreshCount: 0 };
        operations.push({
          updateOne: {
            filter: { eventId },
            update,
            upsert: true,
          },
        });
        enqueued += 1;
      } else {
        if (existing.status === PredictionQueueStatus.WAITING_FOR_ODDS) {
          (update as any).$set.attempts = 0;
        }
        operations.push({
          updateOne: {
            filter: {
              eventId,
              status: {
                $in: [
                  PredictionQueueStatus.PENDING,
                  PredictionQueueStatus.RETRY,
                  PredictionQueueStatus.WAITING_FOR_ODDS,
                ],
              },
            },
            update,
            upsert: false,
          },
        });
        refreshed += 1;
      }
    }

    for (let offset = 0; offset < operations.length; offset += PREDICTION_QUEUE_SYNC_WRITE_BATCH_SIZE) {
      await this.queueModel.bulkWrite(
        operations.slice(offset, offset + PREDICTION_QUEUE_SYNC_WRITE_BATCH_SIZE),
        { ordered: false },
      );
    }

    return {
      scannedFixtures: fixtures.length,
      eligibleFixtures: fixtures.length,
      enqueued,
      refreshed,
      missingSummary,
      oddsNotReady: 0,
    };
  }

  private toDate(value: unknown): Date | null {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value;
    if (typeof value === 'string' || typeof value === 'number') {
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date : null;
    }
    return null;
  }

  /**
   * Register a not-yet-known fixture from the Sports outbox. Existing pending
   * jobs keep their original T-72 schedule; completed snapshots are immutable.
   */
  async requestFixtureRefresh(
    eventId: string,
    _sourceChangeEventId?: string,
  ): Promise<'QUEUED' | 'WAITING_FOR_ODDS' | 'REFRESH_REQUESTED' | 'SKIPPED'> {
    const id = String(eventId ?? '').trim();
    if (!id) return 'SKIPPED';

    const existing = await this.queueModel.findOne({ eventId: id })
      .select({ status: 1 })
      .lean()
      .exec() as Pick<PredictionQueue, 'status'> | null;
    if (existing) {
      // Canonical Sports changes are inputs to the single T-72 calculation, not reasons
      // to regenerate an already-created prediction snapshot.
      if ([
        PredictionQueueStatus.COMPLETED,
        PredictionQueueStatus.FAILED,
        PredictionQueueStatus.SKIPPED,
        PredictionQueueStatus.PROCESSING,
      ].includes(existing.status)) return 'SKIPPED';
      return 'QUEUED';
    }

    const fixture = await this.sportsRead.getFixture(id);
    if (!fixture) return 'SKIPPED';
    const now = new Date();
    const kickoffAt = this.toDate(fixture.kickoffAt);
    const horizonEnd = new Date(
      now.getTime() + PREDICTION_ENGINE_CONFIG.queue.forwardWindowHours * 60 * 60_000,
    );
    const state = String(fixture.status?.state ?? 'UNKNOWN').toUpperCase();
    const home = fixture.competitors?.find((item) => item.homeAway === 'HOME');
    const away = fixture.competitors?.find((item) => item.homeAway === 'AWAY');
    if (
      !kickoffAt
      || kickoffAt.getTime() <= now.getTime()
      || kickoffAt.getTime() > horizonEnd.getTime()
      || TERMINAL_FIXTURE_STATES.has(state)
      || LIVE_FIXTURE_STATES.has(state)
      || fixture.status?.isFinal === true
      || !home?.teamId
      || !away?.teamId
    ) return 'SKIPPED';

    await this.syncFixtureBatch([fixture], now, false);
    return 'QUEUED';
  }

  async recoverStaleProcessing(): Promise<number> {
    const now = new Date();
    const cutoff = new Date(
      now.getTime() - PREDICTION_ENGINE_CONFIG.queue.staleProcessingMs,
    );
    // A normal claim always writes lockedAt. Older deployments or interrupted
    // migrations can leave PROCESSING rows without that field, however. Use
    // updatedAt as a conservative fallback so those orphaned leases are
    // recoverable without immediately reclaiming a freshly-written row.
    const staleLeaseFilter = {
      status: PredictionQueueStatus.PROCESSING,
      $or: [
        { lockedAt: { $lt: cutoff } },
        { lockedAt: { $exists: false }, updatedAt: { $lte: cutoff } },
        { lockedAt: null, updatedAt: { $lte: cutoff } },
      ],
    };
    const retry = await this.queueModel.updateMany(
      {
        ...staleLeaseFilter,
        attempts: { $lt: PREDICTION_ENGINE_CONFIG.queue.maxAttempts },
      },
      {
        $set: {
          status: PredictionQueueStatus.RETRY,
          availableAt: new Date(now.getTime() + PREDICTION_ENGINE_CONFIG.queue.retryBaseMs),
          errorMessage: 'Recovered an expired prediction-processing lease; retry scheduled.',
          reason: 'STALE_PROCESSING_RECOVERY',
        },
        $unset: {
          lockedAt: 1,
          lockToken: 1,
          refreshRequestedAt: 1,
          refreshRequestedReason: 1,
          sourceChangeEventId: 1,
        },
      },
    ).exec();
    const failed = await this.queueModel.updateMany(
      {
        ...staleLeaseFilter,
        attempts: { $gte: PREDICTION_ENGINE_CONFIG.queue.maxAttempts },
      },
      {
        $set: {
          status: PredictionQueueStatus.FAILED,
          completedAt: now,
          errorMessage: 'Recovered an expired processing lease after the retry limit was exhausted.',
          reason: 'STALE_PROCESSING_RETRY_EXHAUSTED',
        },
        $unset: { lockedAt: 1, lockToken: 1 },
      },
    ).exec();
    return (retry.modifiedCount ?? 0) + (failed.modifiedCount ?? 0);
  }

  /** Temporarily defer a due T-72 job while the immutable Grivit T-80 snapshot is incomplete. */
  async deferForOddsCheckpoint(
    job: Pick<ClaimedPredictionQueueJob, 'eventId' | 'attempts' | 'lockToken'>,
    reason: string,
  ): Promise<boolean> {
    const availableAt = new Date(
      Date.now() + PREDICTION_ENGINE_CONFIG.queue.oddsCheckpointRetryIntervalMs,
    );
    const result = await this.queueModel.updateOne(
      {
        eventId: String(job.eventId),
        status: PredictionQueueStatus.PROCESSING,
        lockToken: job.lockToken,
      },
      {
        $set: {
          status: PredictionQueueStatus.PENDING,
          availableAt,
          attempts: Math.max(0, Number(job.attempts ?? 1) - 1),
          reason: 'WAITING_FOR_T80_ODDS_SNAPSHOT',
          errorMessage: reason,
        },
        $unset: { lockedAt: 1, lockToken: 1, completedAt: 1 },
      },
    ).exec();
    return (result.modifiedCount ?? 0) > 0;
  }

  async skip(
    job: Pick<ClaimedPredictionQueueJob, 'eventId' | 'attempts' | 'lockToken'>,
    reason: string,
    durationMs = 0,
  ): Promise<boolean> {
    const result = await this.queueModel.updateOne(
      {
        eventId: String(job.eventId),
        status: PredictionQueueStatus.PROCESSING,
        lockToken: job.lockToken,
      },
      {
        $set: {
          status: PredictionQueueStatus.SKIPPED,
          completedAt: new Date(),
          processingDurationMs: durationMs,
          errorMessage: reason,
          reason: 'PREDICTION_SKIPPED',
        },
        $unset: {
          lockedAt: 1,
          lockToken: 1,
          refreshRequestedAt: 1,
          refreshRequestedReason: 1,
          sourceChangeEventId: 1,
        },
      },
    ).exec();
    const skipped = (result.modifiedCount ?? 0) > 0;
    if (!skipped) return false;
    await this.monitor.recordEvent({
      type: 'PREDICTION_PARTIAL',
      level: 'WARNING',
      eventId: String(job.eventId),
      message: `Prediction queue item skipped for ${job.eventId}: ${reason}`,
      metadata: { attempts: job.attempts, reason },
    });
    return true;
  }

  async claimNext(): Promise<ClaimedPredictionQueueJob | null> {
    const now = new Date();
    const horizonEnd = new Date(
      now.getTime() + PREDICTION_ENGINE_CONFIG.queue.forwardWindowHours * 60 * 60_000,
    );
    const lockToken = randomUUID();
    const job = await this.queueModel
      .findOneAndUpdate(
        {
          status: {
            $in: [PredictionQueueStatus.PENDING, PredictionQueueStatus.RETRY],
          },
          // Existing queue rows outside the rolling horizon remain persisted,
          // but cannot consume worker capacity before they enter the window.
          fixtureDate: { $gt: now, $lte: horizonEnd },
          predictionCheckpointAt: { $lte: now },
          availableAt: { $lte: now },
          attempts: { $lt: PREDICTION_ENGINE_CONFIG.queue.maxAttempts },
        },
        {
          $set: {
            status: PredictionQueueStatus.PROCESSING,
            lockedAt: now,
            lockToken,
          },
          $unset: { errorMessage: 1, completedAt: 1 },
          $inc: { attempts: 1 },
        },
        { sort: { priority: -1, fixtureDate: 1, createdAt: 1 }, returnDocument: 'after' },
      )
      .lean()
      .exec();
    if (job) {
      void this.monitor
        .recordEvent({
          type: 'QUEUE_CLAIMED',
          level: 'INFO',
          eventId: job.eventId,
          message: `Prediction queue claimed event ${job.eventId} (attempt ${job.attempts}).`,
          metadata: {
            priority: job.priority,
            fixtureDate: job.fixtureDate,
            attempts: job.attempts,
          },
        })
        .catch((error) =>
          this.logger.warn(
            `Could not record prediction queue claim for ${job.eventId}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      return job as unknown as ClaimedPredictionQueueJob;
    }
    return null;
  }

  async renewProcessingLease(eventId: string, lockToken: string): Promise<boolean> {
    const result = await this.queueModel
      .updateOne(
        {
          eventId,
          status: PredictionQueueStatus.PROCESSING,
          lockToken,
        },
        { $set: { lockedAt: new Date() } },
      )
      .exec();
    return (result.modifiedCount ?? 0) > 0;
  }

  async complete(
    job: Pick<
      ClaimedPredictionQueueJob,
      'eventId' | 'lockToken' | 'summaryCollectedAt' | 'oddsUpdatedAt' | 'scoreSnapshot' | 'fixtureSourceRevision' | 'sourceRevisionFingerprint' | 'predictionCheckpointAt' | 'oddsCheckpointAt' | 'oddsCheckpointId'
    >,
    durationMs: number,
    processedFixtureSourceRevision?: number,
    processedSourceRevisionFingerprint?: string,
    completion: { alreadyGenerated?: boolean; runId?: string; oddsCheckpointId?: string; oddsCheckpointAt?: Date; generatedAt?: Date } = {},
  ): Promise<boolean> {
    const filter = {
      eventId: job.eventId,
      status: PredictionQueueStatus.PROCESSING,
      lockToken: job.lockToken,
    };
    const processedRevisionValue = Number(
      processedFixtureSourceRevision ?? job.fixtureSourceRevision ?? 0,
    );
    const processedRevision = Number.isSafeInteger(processedRevisionValue)
      && processedRevisionValue >= 0
      ? processedRevisionValue
      : 0;
    const currentFixture = await this.sportsRead.getFixture(String(job.eventId));
    const currentSourceSnapshot = currentFixture
      ? (await getPredictionSourceRevisionSnapshots([currentFixture], this.sportsRevisions))
        .get(String(currentFixture.id))
      : undefined;
    const currentFixtureSourceRevision = currentSourceSnapshot?.fixtureSourceRevision
      ?? await this.sportsRevisions.getCurrentRevision('FIXTURE', String(job.eventId));
    const consumedFingerprint = String(
      processedSourceRevisionFingerprint ?? job.sourceRevisionFingerprint ?? '',
    );
    const sourceChangedDuringCalculation = Boolean(
      !completion.alreadyGenerated
      && (
        currentFixtureSourceRevision !== processedRevision
        || (currentSourceSnapshot?.fingerprint && consumedFingerprint
          && currentSourceSnapshot.fingerprint !== consumedFingerprint)
      ),
    );

    if (sourceChangedDuringCalculation) {
      const now = new Date();
      const kickoffAt = this.toDate(currentFixture?.kickoffAt);
      const state = String(currentFixture?.status?.state ?? 'UNKNOWN').toUpperCase();
      const stillPreMatch = Boolean(
        kickoffAt
        && kickoffAt.getTime() > now.getTime()
        && !TERMINAL_FIXTURE_STATES.has(state)
        && !LIVE_FIXTURE_STATES.has(state)
        && currentFixture?.status?.isFinal !== true,
      );
      if (!stillPreMatch) {
        const skipped = await this.queueModel.updateOne(
          filter,
          {
            $set: {
              status: PredictionQueueStatus.SKIPPED,
              completedAt: now,
              processingDurationMs: durationMs,
              errorMessage: 'Sports fixture changed or entered play before the immutable prediction snapshot could be committed.',
              reason: 'SOURCE_CHANGED_AFTER_KICKOFF',
            },
            $unset: { lockedAt: 1, lockToken: 1, refreshRequestedAt: 1, refreshRequestedReason: 1, sourceChangeEventId: 1 },
          },
        ).exec();
        return (skipped.modifiedCount ?? 0) > 0;
      }

      const checkpointAt = this.toDate(job.predictionCheckpointAt)
        ?? new Date(kickoffAt!.getTime() - PREDICTION_ENGINE_CONFIG.queue.predictionCheckpointHoursBeforeKickoff * 60 * 60_000);
      const requeued = await this.queueModel.updateOne(
        filter,
        {
          $set: {
            status: PredictionQueueStatus.PENDING,
            availableAt: now,
            attempts: 0,
            reason: 'SPORTS_SOURCE_CHANGED_DURING_T72_GENERATION',
            fixtureSourceRevision: currentFixtureSourceRevision,
            sourceRevisionFingerprint: currentSourceSnapshot?.fingerprint ?? '',
            lastProcessedFixtureSourceRevision: processedRevision,
            lastProcessedSourceRevisionFingerprint: consumedFingerprint || undefined,
            lastProcessedSummaryAt: job.summaryCollectedAt,
            ...(job.oddsUpdatedAt ? { lastProcessedOddsAt: job.oddsUpdatedAt } : {}),
            ...(job.scoreSnapshot ? { lastProcessedScoreSnapshot: job.scoreSnapshot } : {}),
            predictionCheckpointAt: checkpointAt,
            processingDurationMs: durationMs,
          },
          $inc: { refreshCount: 1 },
          $unset: {
            lockedAt: 1,
            lockToken: 1,
            errorMessage: 1,
            completedAt: 1,
            generatedAt: 1,
            generatedRunId: 1,
            refreshRequestedAt: 1,
            refreshRequestedReason: 1,
            sourceChangeEventId: 1,
          },
        },
      ).exec();
      if ((requeued.modifiedCount ?? 0) > 0) return true;
      return false;
    }

    const completed = await this.queueModel.updateOne(
      filter,
      {
        $set: {
          status: PredictionQueueStatus.COMPLETED,
          completedAt: new Date(),
          generatedAt: this.toDate(completion.generatedAt) ?? new Date(),
          ...(completion.runId ? { generatedRunId: completion.runId } : {}),
          ...(completion.oddsCheckpointId ? { oddsCheckpointId: completion.oddsCheckpointId } : {}),
          ...(completion.oddsCheckpointAt ? { oddsCheckpointAt: completion.oddsCheckpointAt } : {}),
          fixtureSourceRevision: currentFixtureSourceRevision,
          sourceRevisionFingerprint: currentSourceSnapshot?.fingerprint ?? (consumedFingerprint || undefined),
          lastProcessedFixtureSourceRevision: processedRevision,
          lastProcessedSourceRevisionFingerprint: consumedFingerprint || undefined,
          lastProcessedSummaryAt: job.summaryCollectedAt,
          ...(job.oddsUpdatedAt ? { lastProcessedOddsAt: job.oddsUpdatedAt } : {}),
          ...(job.scoreSnapshot ? { lastProcessedScoreSnapshot: job.scoreSnapshot } : {}),
          processingDurationMs: durationMs,
          reason: completion.alreadyGenerated
            ? 'EXISTING_T72_PREDICTION_CONFIRMED'
            : 'PREDICTION_GENERATED_T72',
        },
        $unset: {
          lockedAt: 1,
          lockToken: 1,
          errorMessage: 1,
          forceRecalculation: 1,
          refreshRequestedAt: 1,
          refreshRequestedReason: 1,
          sourceChangeEventId: 1,
        },
      },
    ).exec();
    return (completed.modifiedCount ?? 0) > 0;
  }

  async fail(
    job: Pick<ClaimedPredictionQueueJob, 'eventId' | 'attempts' | 'lockToken'>,
    errorMessage: string,
    durationMs: number,
  ): Promise<boolean> {
    const exhausted = Number(job.attempts ?? 0) >= PREDICTION_ENGINE_CONFIG.queue.maxAttempts;
    const delay = Math.min(
      PREDICTION_ENGINE_CONFIG.queue.maxRetryMs,
      PREDICTION_ENGINE_CONFIG.queue.retryBaseMs
        * Math.pow(2, Math.max(0, Number(job.attempts ?? 1) - 1)),
    );
    const result = await this.queueModel.updateOne(
      {
        eventId: String(job.eventId),
        status: PredictionQueueStatus.PROCESSING,
        lockToken: job.lockToken,
      },
      {
        $set: {
          status: exhausted ? PredictionQueueStatus.FAILED : PredictionQueueStatus.RETRY,
          availableAt: new Date(Date.now() + delay),
          errorMessage,
          processingDurationMs: durationMs,
          reason: exhausted ? 'GENERATION_RETRY_EXHAUSTED' : 'GENERATION_RETRY_SCHEDULED',
          ...(exhausted ? { completedAt: new Date() } : {}),
        },
        $unset: {
          lockedAt: 1,
          lockToken: 1,
          ...(exhausted ? {} : { completedAt: 1 }),
          refreshRequestedAt: 1,
          refreshRequestedReason: 1,
          sourceChangeEventId: 1,
        },
      },
    ).exec();
    const failed = (result.modifiedCount ?? 0) > 0;
    if (!failed) return false;
    await this.monitor.recordEvent({
      type: exhausted ? 'PREDICTION_FAILED' : 'RETRY_SCHEDULED',
      level: exhausted ? 'ERROR' : 'WARNING',
      eventId: job.eventId,
      message: exhausted
        ? `Prediction queue exhausted retries for ${job.eventId}: ${errorMessage}`
        : `Prediction retry scheduled for ${job.eventId} in ${Math.round(delay / 1000)} seconds: ${errorMessage}`,
      metadata: { attempts: job.attempts, delayMs: delay, exhausted, errorMessage },
    });
    return true;
  }

}




