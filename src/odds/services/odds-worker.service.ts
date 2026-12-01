import { createHash, randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { AdminGateway } from '../../realtime/admin.gateway';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BackgroundWorkLimiterService } from '../../common/background-work/background-work-limiter.service';
import { SportsDomainReadService } from '../../sports/services/sports-domain-read.service';
import type { SportsFixtureRecord } from '../../sports/interfaces/sports-domain.interface';
import { getGrivitCheckpointAt, getGrivitCheckpointSchedule, ODDS_CONFIG } from '../config/odds.config';
import { OddsService } from './odds.service';
import { FixtureOddsCheckpoint } from '../schemas/fixture-odds-checkpoint.schema';

const QUEUE_POLL_MS = 3_000;

type FixturePricingOutcome =
  | { status: 'PRICED'; priceCount: number }
  | { status: 'UNPRICEABLE'; priceCount: 0 }
  | { status: 'NO_PRICE'; priceCount: 0 };

/** A valid upcoming fixture that produced no prices must remain retryable. */
class RetryableOddsPricingOutputError extends Error {
  readonly retryable = true;

  constructor(fixtureId: string) {
    super(`Grivit pricing produced no price rows for eligible fixture ${fixtureId}.`);
    this.name = 'RetryableOddsPricingOutputError';
  }
}

@Injectable()
export class OddsWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OddsWorkerService.name);
  private readonly workerId = `odds-checkpoint-${randomUUID()}`;
  private timer?: ReturnType<typeof setInterval>;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private queueTimer?: ReturnType<typeof setInterval>;
  private stopping = false;
  private initialized = false;
  private busy = false;
  private cleanupBusy = false;
  private queueBusy = false;
  private queuePasses = 0;
  private queueJobsClaimed = 0;
  private queueJobsCompleted = 0;
  private queueJobsFailed = 0;
  private lastQueuePassAt?: Date;
  private lastQueueError?: string;
  private cursor?: string;
  private startedAt?: Date;

  private inventorySweepStartedAt?: Date;
  /** Fixed window boundaries are retained until the current keyset sweep completes. */
  private inventoryWindowFrom?: Date;
  private inventoryWindowTo?: Date;
  private inventorySweepPages = 0;
  private inventorySweepFixtures = 0;
  private inventorySweepSucceeded = 0;
  private inventorySweepFailed = 0;
  private inventorySweepNoPriceCount = 0;
  private inventorySweepsCompleted = 0;
  private lastInventorySweepStartedAt?: Date;
  private lastInventorySweepCompletedAt?: Date;
  private lastInventorySweepDurationMs?: number;
  private lastInventorySweepPages = 0;
  private lastInventorySweepFixtures = 0;
  private lastInventorySweepSucceeded = 0;
  private lastInventorySweepFailed = 0;
  private lastInventorySweepNoPriceCount = 0;
  private lastSuccessfulInventorySweepAt?: Date;
  private inventoryBackfillRequested = false;
  private inventoryBackfillInProgress = false;
  private lastInventoryBackfillRequestedAt?: Date;
  private lastInventoryBackfillStartedAt?: Date;
  private lastInventoryBackfillCompletedAt?: Date;
  private consecutivePartialInventorySweeps = 0;

  private cyclesCompleted = 0;
  private cyclesFailed = 0;
  private consecutiveCycleFailures = 0;
  private consecutivePartialFailureCycles = 0;
  private lastCycleStartedAt?: Date;
  private lastCycleCompletedAt?: Date;
  private lastSuccessfulCycleAt?: Date;
  private lastCycleDurationMs?: number;
  private lastCycleError?: string;
  private lastBatchSize = 0;
  private lastRefreshedCount = 0;
  private lastFailedCount = 0;
  private lastNoPriceCount = 0;

  private retentionCyclesCompleted = 0;
  private retentionCyclesFailed = 0;
  private retentionConsecutiveFailures = 0;
  private lastRetentionStartedAt?: Date;
  private lastRetentionCompletedAt?: Date;
  private lastRetentionDurationMs?: number;
  private lastRetentionError?: string;
  private lastRetentionFixtureCount = 0;
  private lastRetentionPages = 0;
  private lastCompletedRetentionCount = 0;


  constructor(
    private readonly sportsRead: SportsDomainReadService,
    private readonly oddsService: OddsService,
    private readonly adminGateway: AdminGateway,
    @InjectModel(FixtureOddsCheckpoint.name)
    private readonly checkpointModel: Model<FixtureOddsCheckpoint>,
    private readonly backgroundWork: BackgroundWorkLimiterService,
  ) {}

  onModuleInit(): void {
    this.initialized = true;
    this.startedAt = new Date();

    if (!ODDS_CONFIG.enabled) {
      this.adminGateway.setModuleOperationalStatus(
        'odds', 'STOPPED', 'Grivit odds pricing is disabled by configuration.',
      );
      return;
    }

    this.adminGateway.setModuleOperationalStatus(
      'odds', 'STARTING',
      `Grivit is scheduling one immutable pricing snapshot at T-${ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff} hours and consuming due checkpoint jobs.`,
    );

    void this.runSafely();
    void this.runRetentionSafely();
    void this.runQueueSafely();
    this.timer = setInterval(() => void this.runSafely(), ODDS_CONFIG.workerIntervalMs);
    this.cleanupTimer = setInterval(() => void this.runRetentionSafely(), ODDS_CONFIG.cleanupIntervalMs);
    this.queueTimer = setInterval(() => void this.runQueueSafely(), QUEUE_POLL_MS);
  }

  onModuleDestroy(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.queueTimer) clearInterval(this.queueTimer);
    this.timer = undefined;
    this.cleanupTimer = undefined;
    this.queueTimer = undefined;
  }

  /** Read-only worker telemetry for the Odds operational monitor. */
  getMonitorStatus() {
    return {
      enabled: ODDS_CONFIG.enabled,
      initialized: this.initialized,
      running: Boolean(this.timer) && !this.stopping,
      stopping: this.stopping,
      startedAt: this.startedAt ?? null,
      busy: this.busy,
      cleanupBusy: this.cleanupBusy,
      queueBusy: this.queueBusy,
      pricingCheckpointQueue: {
        passes: this.queuePasses,
        jobsClaimed: this.queueJobsClaimed,
        jobsCompleted: this.queueJobsCompleted,
        jobsFailed: this.queueJobsFailed,
        lastPassAt: this.lastQueuePassAt ?? null,
        lastError: this.lastQueueError ?? null,
      },
      cyclesCompleted: this.cyclesCompleted,
      cyclesFailed: this.cyclesFailed,
      consecutiveCycleFailures: this.consecutiveCycleFailures,
      consecutivePartialFailureCycles: this.consecutivePartialFailureCycles,
      lastCycleStartedAt: this.lastCycleStartedAt ?? null,
      lastCycleCompletedAt: this.lastCycleCompletedAt ?? null,
      lastSuccessfulCycleAt: this.lastSuccessfulCycleAt ?? null,
      lastCycleDurationMs: this.lastCycleDurationMs ?? null,
      lastCycleError: this.lastCycleError ?? null,
      lastBatchSize: this.lastBatchSize,
      lastRefreshedCount: this.lastRefreshedCount,
      lastFailedCount: this.lastFailedCount,
      lastNoPriceCount: this.lastNoPriceCount,
      cursorPresent: Boolean(this.cursor),
      inventoryBackfill: {
        requested: this.inventoryBackfillRequested,
        inProgress: this.inventoryBackfillInProgress,
        lastRequestedAt: this.lastInventoryBackfillRequestedAt ?? null,
        lastStartedAt: this.lastInventoryBackfillStartedAt ?? null,
        lastCompletedAt: this.lastInventoryBackfillCompletedAt ?? null,
      },
      inventorySweep: {
        inProgress: Boolean(this.inventorySweepStartedAt),
        startedAt: this.inventorySweepStartedAt ?? null,
        elapsedMs: this.inventorySweepStartedAt
          ? Math.max(0, Date.now() - this.inventorySweepStartedAt.getTime())
          : 0,
        completedPages: this.inventorySweepPages,
        visitedFixtures: this.inventorySweepFixtures,
        successfullyPricedFixtures: this.inventorySweepSucceeded,
        checkpointJobsScheduled: this.inventorySweepSucceeded,
        failedFixtures: this.inventorySweepFailed,
        fixturesWithNoPriceOutput: this.inventorySweepNoPriceCount,
        fixturesPerMinute: this.inventorySweepStartedAt
          ? Number((this.inventorySweepFixtures / Math.max(1 / 60, (Date.now() - this.inventorySweepStartedAt.getTime()) / 60_000)).toFixed(1))
          : null,
        sweepsCompleted: this.inventorySweepsCompleted,
        lastStartedAt: this.lastInventorySweepStartedAt ?? null,
        lastCompletedAt: this.lastInventorySweepCompletedAt ?? null,
        lastDurationMs: this.lastInventorySweepDurationMs ?? null,
        lastPages: this.lastInventorySweepPages,
        lastFixtures: this.lastInventorySweepFixtures,
        lastSuccessfullyPricedFixtures: this.lastInventorySweepSucceeded,
        lastCheckpointJobsScheduled: this.lastInventorySweepSucceeded,
        lastFailedFixtures: this.lastInventorySweepFailed,
        lastFixturesWithNoPriceOutput: this.lastInventorySweepNoPriceCount,
        lastSuccessfulAt: this.lastSuccessfulInventorySweepAt ?? null,
        consecutivePartialFailureSweeps: this.consecutivePartialInventorySweeps,
      },
      retentionCyclesCompleted: this.retentionCyclesCompleted,
      retentionCyclesFailed: this.retentionCyclesFailed,
      retentionConsecutiveFailures: this.retentionConsecutiveFailures,
      lastRetentionStartedAt: this.lastRetentionStartedAt ?? null,
      lastRetentionCompletedAt: this.lastRetentionCompletedAt ?? null,
      lastRetentionDurationMs: this.lastRetentionDurationMs ?? null,
      lastRetentionError: this.lastRetentionError ?? null,
      lastRetentionFixtureCount: this.lastRetentionFixtureCount,
      lastRetentionPages: this.lastRetentionPages,
      lastCompletedRetentionCount: this.lastCompletedRetentionCount,
      configuredIntervalMs: ODDS_CONFIG.workerIntervalMs,
      configuredBatchSize: ODDS_CONFIG.workerBatchSize,
      configuredConcurrency: ODDS_CONFIG.workerConcurrency,
      configuredLookaheadHours: ODDS_CONFIG.pricingLookaheadHours,
      configuredScanScope: 'T_MINUS_80_CHECKPOINT_DISCOVERY',
      configuredDiscoveryIntervalMs: ODDS_CONFIG.workerIntervalMs,
      configuredCheckpointHoursBeforeKickoff: ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff,
      configuredCleanupIntervalMs: ODDS_CONFIG.cleanupIntervalMs,
      configuredRetentionGraceMonths: ODDS_CONFIG.seasonRetentionGraceMonths,
      queueWorkerId: this.workerId,
      dataSource: 'SPORTS_MODULE',
      externalApiCalls: 0,
    };
  }

  /**
   * Schedule a fresh pass over the configured upcoming-fixture window.
   * This does not run an unbounded HTTP request or bypass the worker's normal
   * page size, concurrency, background-work limiter, or retry behaviour.
   */
  requestInventoryBackfill(): {
    accepted: boolean;
    status: 'QUEUED' | 'ALREADY_PENDING' | 'DISABLED';
    requestedAt: Date | null;
    lookaheadHours: number;
  } {
    if (this.stopping || !ODDS_CONFIG.enabled) {
      return {
        accepted: false,
        status: 'DISABLED',
        requestedAt: null,
        lookaheadHours: ODDS_CONFIG.pricingLookaheadHours,
      };
    }

    if (this.inventoryBackfillRequested || this.inventoryBackfillInProgress) {
      return {
        accepted: false,
        status: 'ALREADY_PENDING',
        requestedAt: this.lastInventoryBackfillRequestedAt ?? null,
        lookaheadHours: ODDS_CONFIG.pricingLookaheadHours,
      };
    }

    const requestedAt = new Date();
    this.inventoryBackfillRequested = true;
    this.lastInventoryBackfillRequestedAt = requestedAt;
    // Run immediately when idle. If the worker is busy, its next scheduled
    // cycle consumes the request after the active page has safely completed.
    if (!this.busy) void this.runSafely();

    return {
      accepted: true,
      status: 'QUEUED',
      requestedAt,
      lookaheadHours: ODDS_CONFIG.pricingLookaheadHours,
    };
  }

  /** Read-only telemetry for the Odds-owned durable Grivit checkpoint queue. */
  async getQueueMonitorStatus(): Promise<Record<string, unknown>> {
    try {
      const now = new Date();
      const [rows, duePendingCount, oldestDue, staleProcessingCount, failedCount] = await Promise.all([
        this.checkpointModel.aggregate([
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ]).exec(),
        this.checkpointModel.countDocuments({
          status: { $in: ['PENDING', 'FAILED'] },
          checkpointAt: { $lte: now },
          expectedKickoffAt: { $gt: now },
        }).exec(),
        this.checkpointModel.findOne({
          status: { $in: ['PENDING', 'FAILED'] },
          checkpointAt: { $lte: now },
          expectedKickoffAt: { $gt: now },
        }).sort({ checkpointAt: 1 }).select('checkpointAt').lean().exec(),
        this.checkpointModel.countDocuments({
          status: 'PRICING',
          $or: [{ leaseExpiresAt: { $lte: now } }, { leaseExpiresAt: { $exists: false } }],
        }).exec(),
        this.checkpointModel.countDocuments({ status: 'FAILED' }).exec(),
      ]);
      const counts: Record<string, number> = { PENDING: 0, PRICING: 0, COMPLETE: 0, FAILED: 0 };
      for (const row of rows as Array<{ _id: string; count: number }>) {
        counts[String(row._id)] = Number(row.count ?? 0);
      }
      return {
        available: true,
        owner: 'ODDS',
        type: 'GRIVIT_T80_CHECKPOINT',
        counts,
        duePendingCount,
        oldestDuePendingAt: oldestDue?.checkpointAt ?? null,
        staleProcessingCount,
        quarantinedCount: 0,
        failedCount,
      };
    } catch (error) {
      return {
        available: false,
        owner: 'ODDS',
        type: 'GRIVIT_T80_CHECKPOINT',
        error: this.errorMessage(error).slice(0, 300),
      };
    }
  }

  private beginInventorySweep(at: Date): void {
    if (this.inventorySweepStartedAt) return;
    this.inventorySweepStartedAt = at;
    this.inventoryWindowFrom = new Date(at);
    this.inventoryWindowTo = new Date(
      at.getTime() + ODDS_CONFIG.pricingLookaheadHours * 60 * 60_000,
    );
    this.lastInventorySweepStartedAt = at;
    this.inventorySweepPages = 0;
    this.inventorySweepFixtures = 0;
    this.inventorySweepSucceeded = 0;
    this.inventorySweepFailed = 0;
    this.inventorySweepNoPriceCount = 0;
  }

  private completeInventorySweep(at: Date): void {
    if (!this.inventorySweepStartedAt) return;
    this.inventorySweepsCompleted += 1;
    this.lastInventorySweepCompletedAt = at;
    this.lastInventorySweepDurationMs = Math.max(
      0,
      at.getTime() - this.inventorySweepStartedAt.getTime(),
    );
    this.lastInventorySweepPages = this.inventorySweepPages;
    this.lastInventorySweepFixtures = this.inventorySweepFixtures;
    this.lastInventorySweepSucceeded = this.inventorySweepSucceeded;
    this.lastInventorySweepFailed = this.inventorySweepFailed;
    this.lastInventorySweepNoPriceCount = this.inventorySweepNoPriceCount;
    if (this.inventoryBackfillInProgress) {
      this.inventoryBackfillInProgress = false;
      this.lastInventoryBackfillCompletedAt = at;
    }
    if (this.inventorySweepFailed > 0) {
      this.consecutivePartialInventorySweeps += 1;
    } else {
      this.consecutivePartialInventorySweeps = 0;
      this.lastSuccessfulInventorySweepAt = at;
    }
    this.inventorySweepStartedAt = undefined;
    this.inventoryWindowFrom = undefined;
    this.inventoryWindowTo = undefined;
    this.inventorySweepPages = 0;
    this.inventorySweepFixtures = 0;
    this.inventorySweepSucceeded = 0;
    this.inventorySweepFailed = 0;
    this.inventorySweepNoPriceCount = 0;
  }

  /** One page per pass; repeated six-hour passes cover the fourteen-day discovery window. */
  /**
   * Bounded recovery discovery. This scan only parks T-80 jobs in the durable
   * queue; it never calculates prices. Sports checkpoint events remain the
   * primary producer, while this pass recovers fixtures already in storage.
   */
  private async runSafely(): Promise<void> {
    if (this.stopping || !ODDS_CONFIG.enabled || this.busy) return;
    this.busy = true;
    const startedAt = Date.now();
    this.lastCycleStartedAt = new Date(startedAt);

    if (this.inventoryBackfillRequested) {
      this.cursor = undefined;
      this.inventorySweepStartedAt = undefined;
      this.inventoryWindowFrom = undefined;
      this.inventoryWindowTo = undefined;
      this.inventorySweepPages = 0;
      this.inventorySweepFixtures = 0;
      this.inventorySweepSucceeded = 0;
      this.inventorySweepFailed = 0;
      this.inventorySweepNoPriceCount = 0;
      this.inventoryBackfillRequested = false;
      this.inventoryBackfillInProgress = true;
      this.lastInventoryBackfillStartedAt = new Date(startedAt);
    }

    this.beginInventorySweep(new Date(startedAt));
    let releasePermit: (() => void) | undefined;
    try {
      releasePermit = await this.backgroundWork.acquire('odds:checkpoint-discovery');
      if (this.stopping) return;

      const windowFrom = this.inventoryWindowFrom ?? new Date(startedAt);
      const windowTo = this.inventoryWindowTo ?? new Date(
        windowFrom.getTime() + ODDS_CONFIG.pricingLookaheadHours * 60 * 60_000,
      );
      let result = await this.sportsRead.getFixtures({
        from: windowFrom,
        to: windowTo,
        limit: ODDS_CONFIG.workerBatchSize,
        cursor: this.cursor,
        sortOrder: 'ASC',
      });

      if (!result.items.length && this.cursor) {
        this.completeInventorySweep(new Date());
        this.cursor = undefined;
        this.beginInventorySweep(new Date());
        const restartedFrom = this.inventoryWindowFrom ?? new Date();
        const restartedTo = this.inventoryWindowTo ?? new Date(
          restartedFrom.getTime() + ODDS_CONFIG.pricingLookaheadHours * 60 * 60_000,
        );
        result = await this.sportsRead.getFixtures({
          from: restartedFrom,
          to: restartedTo,
          limit: ODDS_CONFIG.workerBatchSize,
          sortOrder: 'ASC',
        });
      }

      const fixtures = result.items;
      this.lastBatchSize = fixtures.length;
      const candidates = fixtures.filter((fixture) =>
        this.isWithinPricingWindow(fixture) && this.isCheckpointableFixture(fixture),
      );
      const skipped = fixtures.length - candidates.length;
      let scheduled = 0;
      let failed = 0;
      if (!this.stopping && candidates.length) {
        try {
          scheduled = await this.enqueueCheckpointJobs(candidates);
        } catch (error) {
          failed = candidates.length;
          this.logger.warn(`Could not schedule Grivit T-80 checkpoint batch (${candidates.length} fixtures): ${this.errorMessage(error)}`);
        }
      }
      if (this.stopping) return;

      this.inventorySweepPages += 1;
      this.inventorySweepFixtures += fixtures.length;
      this.inventorySweepSucceeded += scheduled;
      this.inventorySweepFailed += failed;
      this.cursor = result.nextCursor;
      if (!result.nextCursor) this.completeInventorySweep(new Date());

      this.lastRefreshedCount = scheduled;
      this.lastFailedCount = failed;
      this.lastNoPriceCount = 0;
      this.cyclesCompleted += 1;
      this.consecutiveCycleFailures = 0;
      this.consecutivePartialFailureCycles = failed > 0
        ? this.consecutivePartialFailureCycles + 1
        : 0;
      this.lastCycleError = failed > 0
        ? `${failed} T-80 checkpoint job(s) could not be scheduled.`
        : undefined;
      this.lastSuccessfulCycleAt = failed === 0 ? new Date() : this.lastSuccessfulCycleAt;

      this.adminGateway.setModuleOperationalStatus(
        'odds', failed ? 'DEGRADED' : 'READY',
        `Grivit T-80 discovery processed ${fixtures.length} fixtures (${scheduled} new checkpoint jobs, ${skipped} skipped, ${failed} scheduling errors).`,
      );
      this.adminGateway.publishModuleEvent('odds', 'odds:checkpoint-discovery-completed', {
        fixtureCount: fixtures.length,
        scheduled,
        skipped,
        failed,
        nextPageAvailable: Boolean(result.nextCursor),
        checkpointHoursBeforeKickoff: ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff,
        scanScope: 'T_MINUS_80_CHECKPOINT_DISCOVERY',
        inventorySweep: this.getMonitorStatus().inventorySweep,
        bookmaker: 'Grivit',
        externalApiCalls: 0,
        occurredAt: new Date().toISOString(),
      });
    } catch (error) {
      const message = this.errorMessage(error);
      this.lastCycleError = message.slice(0, 500);
      this.cyclesFailed += 1;
      this.consecutiveCycleFailures += 1;
      this.adminGateway.setModuleOperationalStatus(
        'odds', 'DEGRADED', `Grivit T-80 checkpoint discovery failed: ${message.slice(0, 300)}`,
      );
      this.adminGateway.publishModuleEvent('odds', 'odds:worker-error', {
        message: message.slice(0, 500), occurredAt: new Date().toISOString(),
      });
      this.logger.error(`Grivit T-80 checkpoint discovery failed: ${message}`);
    } finally {
      releasePermit?.();
      this.lastCycleCompletedAt = new Date();
      this.lastCycleDurationMs = Date.now() - startedAt;
      this.busy = false;
      if (this.inventoryBackfillInProgress && !this.cursor) {
        this.inventoryBackfillInProgress = false;
        this.lastInventoryBackfillCompletedAt = new Date();
      }
    }
  }

  /**
   * Reconcile one bounded Sports page against the checkpoint ledger. Existing
   * checkpoint state is fetched once and all eligible inserts/updates are sent
   * as one unordered bulk write instead of issuing a findOne plus write for
   * every fixture in the page.
   */
  private async enqueueCheckpointJobs(fixtures: SportsFixtureRecord[]): Promise<number> {
    const now = new Date();
    const candidates = fixtures.flatMap((fixture) => {
      const eventId = String(fixture.id ?? '').trim();
      const kickoffAt = this.toDate(fixture.kickoffAt);
      if (!eventId || !kickoffAt) return [];
      const scheduledFor = getGrivitCheckpointSchedule(kickoffAt, now);
      const checkpointAt = getGrivitCheckpointAt(kickoffAt);
      if (!scheduledFor || !checkpointAt) return [];
      const checkpointId = createHash('sha256')
        .update(`${eventId}|${kickoffAt.toISOString()}|${ODDS_CONFIG.modelVersion}`)
        .digest('hex');
      return [{
        eventId,
        kickoffAt,
        checkpointAt,
        checkpointId,
        expiresAt: this.toDate((fixture as any).retentionExpiresAt) ?? undefined,
      }];
    });
    if (!candidates.length) return 0;

    const eventIds = candidates.map((item) => item.eventId);
    const existingRows = await this.checkpointModel.find({ eventId: { $in: eventIds } })
      .select('eventId checkpointId status selectionCount leaseExpiresAt')
      .lean()
      .exec() as Array<Record<string, any>>;
    const existingByEvent = new Map(existingRows.map((row) => [String(row.eventId), row]));
    const operations: any[] = [];

    for (const candidate of candidates) {
      const existing = existingByEvent.get(candidate.eventId);
      if (existing?.status === 'COMPLETE'
        && (Number(existing.selectionCount ?? 0) > 0
          || String(existing.checkpointId) === candidate.checkpointId)) {
        continue;
      }
      if (existing && String(existing.checkpointId) === candidate.checkpointId) continue;

      const checkpointFields = {
        checkpointId: candidate.checkpointId,
        expectedKickoffAt: candidate.kickoffAt,
        checkpointAt: candidate.checkpointAt,
        status: 'PENDING',
        ...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
      };

      if (existing) {
        const leaseExpiresAt = this.toDate(existing.leaseExpiresAt);
        if (existing.status === 'PRICING' && leaseExpiresAt && leaseExpiresAt.getTime() > now.getTime()) {
          continue;
        }
        operations.push({
          updateOne: {
            filter: {
              eventId: candidate.eventId,
              checkpointId: existing.checkpointId,
              $or: [
                { status: { $ne: 'PRICING' } },
                { leaseExpiresAt: { $lte: now } },
                { leaseExpiresAt: { $exists: false } },
                { leaseExpiresAt: null },
              ],
            },
            update: {
              $set: checkpointFields,
              $unset: { ownerId: 1, leaseExpiresAt: 1, failureReason: 1, failedAt: 1 },
            },
            upsert: false,
          },
        });
      } else {
        operations.push({
          updateOne: {
            filter: { eventId: candidate.eventId },
            update: {
              $setOnInsert: {
                eventId: candidate.eventId,
                ...checkpointFields,
                attempts: 0,
              },
            },
            upsert: true,
          },
        });
      }
    }

    if (!operations.length) return 0;
    const result = await this.checkpointModel.bulkWrite(operations, { ordered: false });
    return Number(result.modifiedCount ?? 0) + Number(result.upsertedCount ?? 0);
  }

  /** Single-fixture compatibility path used when a due job detects a kickoff change. */
  private async enqueueCheckpointJob(fixture: SportsFixtureRecord): Promise<boolean> {
    return (await this.enqueueCheckpointJobs([fixture])) > 0;
  }

  private isCheckpointableFixture(fixture: SportsFixtureRecord): boolean {
    const state = String(fixture.status?.state ?? 'UNKNOWN').toUpperCase();
    return ![
      'LIVE', 'HALFTIME', 'EXTRA_TIME', 'PENALTIES',
      'COMPLETED', 'POSTPONED', 'CANCELLED', 'CANCELED', 'ABANDONED',
    ].includes(state) && fixture.status?.isFinal !== true;
  }

  /** Consume due work from the Odds-owned immutable T-80 checkpoint collection. */
  private async runQueueSafely(): Promise<void> {
    if (this.stopping || !ODDS_CONFIG.enabled || this.queueBusy) return;
    this.queueBusy = true;
    this.queuePasses += 1;
    this.lastQueuePassAt = new Date();
    let releasePermit: (() => void) | undefined;
    try {
      releasePermit = await this.backgroundWork.acquire('odds:checkpoint-worker');
      if (this.stopping) return;
      const now = new Date();
      const due = await this.checkpointModel.find({
        checkpointAt: { $lte: now },
        expectedKickoffAt: { $gt: now },
        $or: [
          { status: { $in: ['PENDING', 'FAILED'] } },
          { status: 'PRICING', leaseExpiresAt: { $lte: now } },
          { status: 'PRICING', leaseExpiresAt: { $exists: false } },
        ],
      }).sort({ checkpointAt: 1, eventId: 1 })
        .limit(Math.max(1, ODDS_CONFIG.workerConcurrency * 2))
        .lean().exec() as Array<Record<string, any>>;

      this.queueJobsClaimed += due.length;
      await Promise.all(due.map((checkpoint) => this.processDueCheckpoint(checkpoint)));
    } catch (error) {
      this.lastQueueError = this.errorMessage(error).slice(0, 500);
      this.logger.warn(`Grivit checkpoint worker pass failed: ${this.lastQueueError}`);
    } finally {
      releasePermit?.();
      this.queueBusy = false;
    }
  }

  private async processDueCheckpoint(checkpoint: Record<string, any>): Promise<void> {
    const fixtureId = String(checkpoint.eventId ?? '').trim();
    if (!fixtureId) return;
    try {
      const fixture = await this.sportsRead.getFixture(fixtureId);
      if (!fixture || !this.isCheckpointableFixture(fixture)) {
        await this.checkpointModel.updateOne(
          { eventId: fixtureId, checkpointId: checkpoint.checkpointId, status: { $ne: 'COMPLETE' } },
          { $set: { status: 'COMPLETE', selectionCount: 0, completedAt: new Date(), failureReason: 'FIXTURE_NOT_PRICEABLE' } },
        ).exec();
        return;
      }
      const kickoffAt = this.toDate(fixture.kickoffAt);
      const queuedKickoffAt = this.toDate(checkpoint.expectedKickoffAt);
      if (!kickoffAt || !queuedKickoffAt || kickoffAt.getTime() !== queuedKickoffAt.getTime()) {
        await this.enqueueCheckpointJob(fixture);
        return;
      }
      const result = await this.refreshFixtureWithOutcome(fixture);
      if (result.status === 'NO_PRICE') throw new RetryableOddsPricingOutputError(fixtureId);
      this.queueJobsCompleted += 1;
      this.lastQueueError = undefined;
    } catch (error) {
      this.queueJobsFailed += 1;
      this.lastQueueError = this.errorMessage(error).slice(0, 500);
      this.logger.warn(`Grivit checkpoint ${fixtureId} failed and remains retryable: ${this.lastQueueError}`);
    }
  }

  /**
   * A successful method call is not enough: refreshFixture returns the number
   * of persisted rows, and zero rows on an eligible fixture is missing coverage.
   */
  private async refreshFixtureWithOutcome(
    fixture: SportsFixtureRecord,
  ): Promise<FixturePricingOutcome> {
    const priceCount = Number(await this.oddsService.refreshFixture(String(fixture.id), this.toDate(fixture.kickoffAt) ?? undefined));
    if (Number.isFinite(priceCount) && priceCount > 0) {
      return { status: 'PRICED', priceCount };
    }
    if (this.isPermanentlyUnpriceableFixture(fixture)) {
      return { status: 'UNPRICEABLE', priceCount: 0 };
    }
    return { status: 'NO_PRICE', priceCount: 0 };
  }

  /** Only genuinely non-priceable fixture states are acknowledged without retry. */
  private isPermanentlyUnpriceableFixture(fixture: SportsFixtureRecord): boolean {
    const state = String(fixture.status?.state ?? 'UNKNOWN').toUpperCase();
    if (['POSTPONED', 'CANCELLED', 'CANCELED', 'ABANDONED'].includes(state)) return true;
    const retentionExpiresAt = this.toDate((fixture as any).retentionExpiresAt);
    return Boolean(retentionExpiresAt && retentionExpiresAt.getTime() <= Date.now());
  }

  /** Discovery eligibility is separate from prediction eligibility; cancelled
   * fixtures are excluded before an immutable T-80 job can be created. */
  private isWithinPricingWindow(fixture: SportsFixtureRecord): boolean {
    const kickoffAt = this.toDate(fixture.kickoffAt);
    const now = Date.now();
    const horizonEnd = now + ODDS_CONFIG.pricingLookaheadHours * 60 * 60_000;
    return Boolean(
      kickoffAt &&
      kickoffAt.getTime() > now &&
      kickoffAt.getTime() <= horizonEnd,
    );
  }

  private toDate(value: unknown): Date | null {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value;
    if (typeof value === 'string' || typeof value === 'number') {
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date : null;
    }
    return null;
  }

  /** TTL is the primary expiry mechanism; this bounded sweep removes expired rows promptly. */
  private async runRetentionSafely(): Promise<void> {
    if (this.stopping || !ODDS_CONFIG.enabled || this.cleanupBusy) return;
    this.cleanupBusy = true;
    const startedAt = Date.now();
    this.lastRetentionStartedAt = new Date(startedAt);
    let releasePermit: (() => void) | undefined;
    try {
      releasePermit = await this.backgroundWork.acquire('odds:retention');
      if (this.stopping) return;
      const deleted = await this.oddsService.pruneExpiredPrices(ODDS_CONFIG.expiredPriceCleanupBatchSize);
      this.lastRetentionFixtureCount = deleted;
      this.lastRetentionPages = deleted > 0 ? 1 : 0;
      this.lastCompletedRetentionCount = deleted;
      this.retentionCyclesCompleted += 1;
      this.retentionConsecutiveFailures = 0;
      this.lastRetentionError = undefined;
      if (deleted > 0) {
        this.adminGateway.publishModuleEvent('odds', 'odds:retention-completed', {
          expiredSelectionsDeleted: deleted,
          retentionRule: 'SPORTS_FIXTURE_SEASON_DURATION_PLUS_3_MONTHS',
          occurredAt: new Date().toISOString(),
        });
      }
    } catch (error) {
      const message = this.errorMessage(error);
      this.lastRetentionError = message.slice(0, 500);
      this.retentionCyclesFailed += 1;
      this.retentionConsecutiveFailures += 1;
      this.logger.warn(`Grivit expired-price cleanup failed: ${message}`);
      this.adminGateway.publishModuleEvent('odds', 'odds:retention-error', {
        message: message.slice(0, 300), occurredAt: new Date().toISOString(),
      });
    } finally {
      releasePermit?.();
      this.lastRetentionCompletedAt = new Date();
      this.lastRetentionDurationMs = Date.now() - startedAt;
      this.cleanupBusy = false;
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}








