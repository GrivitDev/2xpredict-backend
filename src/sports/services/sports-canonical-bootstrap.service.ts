import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { createHash, randomUUID } from 'node:crypto';

import { EspnV2Client } from '../providers/espn-v2.client';
import { EspnV2Normalizer } from '../providers/espn-v2.normalizer';
import { SportsProviderRequestError } from '../providers/sports-provider-request.error';
import type {
  SportsCompetitionRecord,
  SportsFixtureRecord,
} from '../interfaces/sports-domain.interface';
import type {
  SportsLeagueRecord,
  SportsLeagueSeasonRecord,
} from '../interfaces/sports-core.interface';
import { SportsLeague } from '../schemas/domain/league.schema';
import { SportsFixture } from '../schemas/domain/fixture.schema';
import { SportsMatchSummary } from '../schemas/domain/match-summary.schema';
import { SportsMatchFacts } from '../schemas/domain/match-facts.schema';
import { SportsTeamPerformance } from '../schemas/domain/team-performance.schema';
import { SportsHeadToHead } from '../schemas/derived/head-to-head.schema';
import { SportsMatchIntelligenceService } from './sports-match-intelligence.service';
import { SportsMatchFactsNormalizationService } from './sports-match-facts-normalization.service';
import { SPORTS_COLLECTION_LANES_CONFIG as CFG } from '../config/sports-collection-lanes.config';
import {
  SportsCanonicalBootstrapPhase,
  SportsCanonicalBootstrapState,
} from '../schemas/operations/sports-canonical-bootstrap-state.schema';
import { SportsBootstrapCoverageGap } from '../schemas/operations/sports-bootstrap-coverage-gap.schema';
import {
  asRecord,
  extractScoreboardEvents,
  monthKeysBetween,
} from '../utils/sports-canonical-bootstrap.utils';

const STATE_KEY = 'sports-canonical-bootstrap-v1';
const LEGACY_SUMMARY_CLEANUP_KEY = 'sports-match-summary-normalized-fields-v1';
const PAGE_SIZE = 30;
const LEASE_MS = 15 * 60_000;
const REQUEST_PAUSE_MS = 150;
const MAX_RECENT_FAILURES = 300;

type FixtureMonthWork = {
  leagueId: string;
  competitionId: string;
  seasonId: string;
  seasonYear: number;
  month: string;
  seasonStartAt: Date;
  seasonEndAt: Date;
};

type BootstrapState = SportsCanonicalBootstrapState & {
  [key: string]: any;
};

/**
 * Canonical Sports bootstrap. It writes the five target domain collections and
 * uses separate operational collections only for resumability and coverage gaps.
 * All provider reads use the existing ESPN client/rate limiter.
 */
@Injectable()
export class SportsCanonicalBootstrapService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(SportsCanonicalBootstrapService.name);
  private readonly instanceId = `canonical-bootstrap:${process.env.HOSTNAME ?? 'node'}:${randomUUID()}`;
  private running = false;
  private stopped = false;
  private runPromise?: Promise<void>;
  private watchdogTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly espn: EspnV2Client,
    private readonly normalizer: EspnV2Normalizer,
    private readonly factsNormalizer: SportsMatchFactsNormalizationService,
    private readonly matchIntelligence: SportsMatchIntelligenceService,
    @InjectModel(SportsLeague.name)
    private readonly leagueModel: Model<any>,
    @InjectModel(SportsFixture.name)
    private readonly fixtureModel: Model<any>,
    @InjectModel(SportsMatchSummary.name)
    private readonly summaryModel: Model<any>,
    @InjectModel(SportsMatchFacts.name)
    private readonly factsModel: Model<any>,
    @InjectModel(SportsTeamPerformance.name)
    private readonly teamPerformanceModel: Model<any>,
    @InjectModel(SportsHeadToHead.name)
    private readonly headToHeadModel: Model<any>,
    @InjectModel(SportsCanonicalBootstrapState.name)
    private readonly stateModel: Model<any>,
    @InjectModel(SportsBootstrapCoverageGap.name)
    private readonly gapModel: Model<any>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // This storage migration is independent of the one-time bootstrap mode.
    // Run it on ordinary production starts too, including deployments whose
    // canonical bootstrap was already marked COMPLETED before this migration
    // was introduced. A failure is logged and surfaced by production readiness.
    try {
      await this.removeLegacyNormalizedSummaryFields();
    } catch (error) {
      this.logger.error(
        `Legacy SportsMatchSummary cleanup migration failed: ${this.errorMessage(error)}`,
      );
    }

    if (process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE !== 'true') return;

    const state = await this.readState();
    if (state?.status === 'COMPLETED') {
      this.logger.log('Canonical Sports bootstrap is already complete.');
      return;
    }

    // A PARTIAL/FAILED run is retried once at process startup. If it remains
    // partial in this same process, it pauses for inspection/admin resume
    // instead of repeatedly replaying a large historical backfill.
    if (!state) await this.start();
    else if (state.status === 'PARTIAL' || state.status === 'FAILED') await this.resume();
    else if (state.status === 'RUNNING') await this.watchdogTick();

    // Renew long-running aggregation leases and recover a process that died
    // while its persisted lease was still valid. The database lease remains
    // the cross-instance single-owner guard.
    this.watchdogTimer = setInterval(() => {
      void this.watchdogTick();
    }, 30_000);
    this.watchdogTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
  }

  private async watchdogTick(): Promise<void> {
    if (this.stopped) return;
    try {
      const state = await this.readState();
      if (this.running) {
        if (state?.status === 'RUNNING' && state.leaseOwner === this.instanceId) {
          await this.heartbeat();
        }
        return;
      }

      if (!state) {
        await this.start();
        return;
      }
      // A PARTIAL/FAILED state is deliberately operator-visible. Automatic
      // retries happen once at startup; subsequent retries require admin resume.
      if (state.status === 'RUNNING') {
        const expiresAt = state.leaseExpiresAt ? new Date(state.leaseExpiresAt).getTime() : 0;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
          // start() reacquires the expired lease and continues from the saved
          // phase cursor without resetting all previously completed work.
          await this.start();
        }
      }
    } catch (error) {
      this.logger.warn(`Canonical bootstrap watchdog pass failed: ${this.errorMessage(error)}`);
    }
  }

  /** Starts a new bootstrap, or safely attaches to an existing active run. */
  async start(): Promise<Record<string, unknown>> {
    this.assertCanonicalModeEnabled();
    if (this.running) return this.getStatus();
    const existing = await this.readState();
    if (existing?.status === 'COMPLETED') return this.getStatus();
    if (
      existing?.status === 'RUNNING' &&
      existing.leaseExpiresAt &&
      new Date(existing.leaseExpiresAt).getTime() > Date.now()
    ) {
      return this.getStatus();
    }

    if (!existing) {
      await this.stateModel.updateOne(
        { key: STATE_KEY },
        {
          $setOnInsert: {
            key: STATE_KEY,
            runId: randomUUID(),
            status: 'PARTIAL',
            phase: 'LEAGUE_DISCOVERY',
            discoveredLeagueIds: [],
            leagueCursor: 0,
            fixtureWorkCursor: 0,
            failureCount: 0,
            recentFailures: [],
          },
        },
        { upsert: true, setDefaultsOnInsert: true },
      ).exec();
    }

    const locked = await this.acquireLease();
    if (!locked) return this.getStatus();

    this.launchRun();
    return this.getStatus();
  }

  /** Replays idempotent inventory/backfill phases and retries classified gaps. */
  async resume(): Promise<Record<string, unknown>> {
    this.assertCanonicalModeEnabled();
    if (this.running) return this.getStatus();
    const existing = await this.readState();
    if (existing?.status === 'COMPLETED') return this.getStatus();
    if (
      existing?.status === 'RUNNING' &&
      existing.leaseExpiresAt &&
      new Date(existing.leaseExpiresAt).getTime() > Date.now()
    ) {
      return this.getStatus();
    }

    if (existing) {
      await this.stateModel.updateOne(
        { key: STATE_KEY },
        {
          $set: {
            status: 'PARTIAL',
            phase: existing.discoveredLeagueIds?.length
              ? 'LEAGUE_DETAILS'
              : 'LEAGUE_DISCOVERY',
            leagueCursor: 0,
            fixtureWorkCursor: 0,
            summaryCursorKickoffAt: null,
            summaryCursorFixtureId: null,
            leagueCount: 0,
            fixtureCount: 0,
            fixtureMonthsCompleted: 0,
            summaryFixturesProcessed: 0,
            summaryAvailable: 0,
            summaryUnavailable: 0,
            failureCount: 0,
            teamProfileCount: 0,
            headToHeadPairCount: 0,
            validation: {},
            recentFailures: [],
            lastError: null,
            completedAt: null,
          },
          $unset: { leaseOwner: 1, leaseExpiresAt: 1 },
        },
      ).exec();
    }
    return this.start();
  }

  async getStatus(): Promise<Record<string, unknown>> {
    const state = await this.readState();
    if (!state) {
      return {
        key: STATE_KEY,
        status: 'NOT_STARTED',
        ready: false,
        message: 'Canonical Sports bootstrap has not started.',
      };
    }

    const [leagueCount, fixtureCount, summaryCoverage, teamProfileCount, headToHeadPairCount] =
      await Promise.all([
        this.leagueModel.countDocuments({}).exec(),
        this.fixtureModel.countDocuments({}).exec(),
        this.getBootstrapFixtureSummaryCoverage(),
        this.teamPerformanceModel.countDocuments({}).exec(),
        this.headToHeadModel.countDocuments({ id: /^h2h:global:/ }).exec(),
      ]);
    const summaryCoveragePercent = summaryCoverage.fixturesThroughToday > 0
      ? Number((((summaryCoverage.rawSummaries + summaryCoverage.unavailableGaps) /
        summaryCoverage.fixturesThroughToday) * 100).toFixed(2))
      : null;

    return {
      key: state.key,
      runId: state.runId,
      status: state.status,
      phase: state.phase,
      ready: state.status === 'COMPLETED',
      heartbeatAt: state.heartbeatAt,
      startedAt: state.startedAt,
      completedAt: state.completedAt,
      progress: {
        discoveredLeagues: state.discoveredLeagueIds?.length ?? 0,
        leagueCursor: state.leagueCursor ?? 0,
        fixtureMonthsCompleted: state.fixtureMonthsCompleted ?? 0,
        fixtureWorkCursor: state.fixtureWorkCursor ?? 0,
        summaryFixturesProcessed: state.summaryFixturesProcessed ?? 0,
      },
      coverage: {
        leagues: leagueCount,
        fixtures: fixtureCount,
        fixturesThroughToday: summaryCoverage.fixturesThroughToday,
        completedFixtures: summaryCoverage.fixturesThroughToday,
        rawSummaries: summaryCoverage.rawSummaries,
        normalizedSummaries: summaryCoverage.normalizedSummaries,
        summariesUnavailable: summaryCoverage.unavailableGaps,
        summariesRetryable: summaryCoverage.retryableGaps,
        unclassifiedCompletedFixtures: Math.max(
          0,
          summaryCoverage.fixturesThroughToday - summaryCoverage.rawSummaries - summaryCoverage.unavailableGaps,
        ),
        summaryCoveragePercent,
        teamPerformanceProfiles: teamProfileCount,
        headToHeadPairs: headToHeadPairCount,
      },
      failureCount: state.failureCount ?? 0,
      validation: state.validation ?? {},
      recentFailures: state.recentFailures ?? [],
      lastError: state.lastError,
    };
  }

  /** Summary coverage for every fixture in a still-active season up to today. */
  private async getBootstrapFixtureSummaryCoverage(): Promise<{
    fixturesThroughToday: number;
    rawSummaries: number;
    normalizedSummaries: number;
    unavailableGaps: number;
    retryableGaps: number;
  }> {
    const now = new Date();
    const activeLeagues = await this.leagueModel.find({ 'seasons.endDate': { $gt: now } })
      .select('seasons').lean().exec() as Array<{ seasons?: Array<{ id?: string; endDate?: Date }> }>;
    const activeSeasonIds = [...new Set(activeLeagues.flatMap((league) =>
      (league.seasons ?? [])
        .filter((season) => season.id && season.endDate && new Date(season.endDate).getTime() > now.getTime())
        .map((season) => String(season.id)),
    ))];
    if (!activeSeasonIds.length) {
      return { fixturesThroughToday: 0, rawSummaries: 0, normalizedSummaries: 0, unavailableGaps: 0, retryableGaps: 0 };
    }

    const rows = await this.fixtureModel.aggregate([
      { $match: { seasonId: { $in: activeSeasonIds }, kickoffAt: { $lte: now } } },
      {
        $lookup: {
          from: 'sports_match_summaries',
          localField: 'id',
          foreignField: 'fixtureId',
          as: 'summaryRows',
        },
      },
      {
        $lookup: {
          from: 'sports_match_facts',
          localField: 'id',
          foreignField: 'fixtureId',
          as: 'factsRows',
        },
      },
      {
        $lookup: {
          from: 'sports_bootstrap_coverage_gaps',
          localField: 'id',
          foreignField: 'fixtureId',
          as: 'gapRows',
        },
      },
      {
        $set: {
          summaryRow: { $arrayElemAt: ['$summaryRows', 0] },
          factsRow: { $arrayElemAt: ['$factsRows', 0] },
          gapRow: { $arrayElemAt: ['$gapRows', 0] },
        },
      },
      {
        $group: {
          _id: null,
          fixturesThroughToday: { $sum: 1 },
          rawSummaries: {
            $sum: {
              $cond: [
                { $and: [
                  { $ne: [{ $type: '$summaryRow.rawPayload' }, 'missing'] },
                  { $ne: [{ $type: '$summaryRow.rawPayload' }, 'null'] },
                ] },
                1,
                0,
              ],
            },
          },
          normalizedSummaries: {
            $sum: {
              $cond: [
                { $and: [
                  { $ne: [{ $type: '$factsRow.normalizationHash' }, 'missing'] },
                  { $ne: [{ $type: '$factsRow.normalizationHash' }, 'null'] },
                ] },
                1,
                0,
              ],
            },
          },
          unavailableGaps: { $sum: { $cond: [{ $eq: ['$gapRow.status', 'UNAVAILABLE'] }, 1, 0] } },
          retryableGaps: { $sum: { $cond: [{ $eq: ['$gapRow.status', 'RETRYABLE'] }, 1, 0] } },
        },
      },
    ]).allowDiskUse(true).exec() as Array<Record<string, number>>;

    const row = rows[0] ?? {};
    return {
      fixturesThroughToday: Number(row.fixturesThroughToday ?? 0),
      rawSummaries: Number(row.rawSummaries ?? 0),
      normalizedSummaries: Number(row.normalizedSummaries ?? 0),
      unavailableGaps: Number(row.unavailableGaps ?? 0),
      retryableGaps: Number(row.retryableGaps ?? 0),
    };
  }

  private launchRun(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.runPromise = this.executeRun()
      .catch(async (error: unknown) => {
        const message = this.errorMessage(error);
        this.logger.error(`Canonical bootstrap failed: ${message}`);
        await this.stateModel.updateOne(
          { key: STATE_KEY, leaseOwner: this.instanceId },
          {
            $set: { status: 'FAILED', lastError: message, heartbeatAt: new Date() },
            $unset: { leaseOwner: 1, leaseExpiresAt: 1 },
          },
        ).exec();
      })
      .finally(() => {
        this.running = false;
        this.runPromise = undefined;
      });
  }

  private async acquireLease(): Promise<boolean> {
    const now = new Date();
    const state = await this.stateModel.findOneAndUpdate(
      {
        key: STATE_KEY,
        $or: [
          { status: { $ne: 'RUNNING' } },
          { leaseExpiresAt: { $lte: now } },
          { leaseOwner: this.instanceId },
          { leaseExpiresAt: { $exists: false } },
        ],
      },
      {
        $set: {
          status: 'RUNNING',
          leaseOwner: this.instanceId,
          leaseExpiresAt: new Date(Date.now() + LEASE_MS),
          heartbeatAt: now,
          startedAt: now,
          lastError: null,
        },
      },
      { returnDocument: 'after' },
    ).lean().exec() as BootstrapState | null;
    return Boolean(state);
  }

  private async executeRun(): Promise<void> {
    while (!this.stopped) {
      const state = await this.readState();
      if (!state || state.leaseOwner !== this.instanceId) return;

      switch (state.phase as SportsCanonicalBootstrapPhase) {
        case 'LEAGUE_DISCOVERY':
          await this.runLeagueDiscovery();
          break;
        case 'LEAGUE_DETAILS':
          await this.runLeagueDetails();
          break;
        case 'FIXTURE_INVENTORY':
          await this.runFixtureInventory();
          break;
        case 'SUMMARY_BACKFILL':
          await this.runSummaryBackfill();
          break;
        case 'TEAM_BASELINE':
          await this.runTeamBaseline();
          break;
        case 'VALIDATION':
          await this.runValidation();
          return;
        default:
          throw new Error(`Unsupported canonical bootstrap phase: ${String(state.phase)}`);
      }
    }
  }

  private async runLeagueDiscovery(): Promise<void> {
    await this.heartbeat();
    const catalogue = await this.espn.getLeagueCatalogue();
    const leagueIds = [...new Set(
      catalogue.items
        .map((item) => this.normalizer.readLeagueId(item))
        .filter((item): item is string => Boolean(item))
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    )].sort();
    if (!leagueIds.length) throw new Error('ESPN league catalogue returned no usable league IDs.');

    await this.stateModel.updateOne(
      { key: STATE_KEY, leaseOwner: this.instanceId },
      {
        $set: {
          discoveredLeagueIds: leagueIds,
          leagueCursor: 0,
          leagueCount: leagueIds.length,
          phase: 'LEAGUE_DETAILS',
          heartbeatAt: new Date(),
          validation: {
            catalogueEndpoint: catalogue.endpoint,
            catalogueTotalCount: catalogue.totalCount ?? leagueIds.length,
            catalogueDiscoveredAt: new Date(),
          },
        },
      },
    ).exec();
    this.logger.log(`Canonical bootstrap discovered ${leagueIds.length} ESPN soccer leagues without a league allowlist.`);
  }

  private async runLeagueDetails(): Promise<void> {
    const state = await this.readState();
    if (!state) throw new Error('Canonical bootstrap state disappeared.');
    const leagueIds = state.discoveredLeagueIds ?? [];
    let failedLeagueDetails = 0;

    while (!this.stopped) {
      const current = await this.readState();
      if (!current || current.leaseOwner !== this.instanceId) return;
      const cursor = Number(current.leagueCursor ?? 0);
      if (cursor >= leagueIds.length) break;
      const leagueId = leagueIds[cursor];
      try {
        await this.heartbeat();
        const [raw, seasonCatalogue] = await Promise.all([
          this.espn.getLeagueDetails(leagueId),
          this.espn.getLeagueSeasons(leagueId),
        ]);
        const competition = this.normalizer.normalizeCompetition(raw, leagueId);
        const seasonItems = Array.isArray(seasonCatalogue.items) ? seasonCatalogue.items : [];
        await this.saveCanonicalLeague(competition, seasonItems);
      } catch (error) {
        failedLeagueDetails += 1;
        await this.recordFailure('LEAGUE_DETAILS', leagueId, error);
      }
      await this.stateModel.updateOne(
        { key: STATE_KEY, leaseOwner: this.instanceId },
        { $set: { leagueCursor: cursor + 1, heartbeatAt: new Date() } },
      ).exec();
      await this.pauseBetweenRequests();
    }

    if (this.stopped) return;
    if (failedLeagueDetails > 0) {
      throw new Error(`League details are incomplete: ${failedLeagueDetails} of ${leagueIds.length} leagues failed. Fixture inventory will not start until league details are complete.`);
    }
    await this.setPhase('FIXTURE_INVENTORY', { fixtureWorkCursor: 0 });
  }

  private async saveCanonicalLeague(
    competition: SportsCompetitionRecord,
    seasonItems: unknown[] = [],
  ): Promise<void> {
    const raw = asRecord(competition.rawPayload) ?? {};
    const embeddedCurrentSeason = asRecord(raw.season) ?? asRecord(raw.currentSeason);
    const currentSeasonYear = competition.currentSeasonYear;
    const existing = await this.leagueModel.findOne({ id: competition.id }).lean().exec() as SportsLeagueRecord | null;
    const seasonsById = new Map<string, SportsLeagueSeasonRecord>();

    for (const oldSeason of existing?.seasons ?? []) {
      if (oldSeason?.id) seasonsById.set(String(oldSeason.id), { ...oldSeason, isCurrent: false });
    }

    const seasonInputs = [...seasonItems];
    if (embeddedCurrentSeason && !seasonInputs.some((item) => {
      const row = asRecord(item) ?? {};
      return Number(row.year ?? row.seasonYear ?? row.id) === Number(currentSeasonYear);
    })) {
      seasonInputs.push(embeddedCurrentSeason);
    }

    for (const item of seasonInputs) {
      const row = asRecord(item);
      if (!row) throw new Error(`ESPN returned a non-object season row for league ${competition.slug}.`);
      const seasonYear = this.normalizer.readSeasonYear(row);
      const normalized = this.normalizer.normalizeSeason(
        row,
        competition.id,
        Boolean(row.isCurrent) || Boolean(currentSeasonYear && seasonYear === currentSeasonYear),
      );
      seasonsById.set(normalized.id, {
        id: normalized.id,
        espnId: normalized.espnId,
        year: normalized.year,
        displayName: normalized.displayName,
        shortDisplayName: normalized.shortDisplayName,
        startDate: normalized.startDate,
        endDate: normalized.endDate,
        isCurrent: normalized.isCurrent,
        rawPayload: normalized.rawPayload,
      });
    }

    const seasons = [...seasonsById.values()].sort((a, b) => a.year - b.year);
    const now = new Date();
    const isActive = seasons.some((season) => {
      const endDate = season.endDate ? new Date(season.endDate) : undefined;
      return Boolean(endDate && Number.isFinite(endDate.getTime()) && endDate.getTime() > now.getTime());
    });

    const league: SportsLeagueRecord = {
      id: competition.id,
      espnId: competition.espnId,
      slug: competition.slug,
      name: competition.name,
      displayName: competition.displayName,
      abbreviation: competition.abbreviation,
      type: competition.type,
      region: competition.region,
      country: competition.country,
      logo: competition.logo,
      isActive,
      seasons,
      rawPayload: competition.rawPayload,
      source: competition.source,
    };
    await this.leagueModel.updateOne(
      { id: league.id },
      { $set: league, $setOnInsert: { createdAt: new Date() } },
      { upsert: true, runValidators: true },
    ).exec();
  }

  private async buildFixtureMonthWork(): Promise<FixtureMonthWork[]> {
    const leagues = await this.leagueModel.find({})
      .sort({ slug: 1, id: 1 }).lean().exec() as SportsLeagueRecord[];
    const works: FixtureMonthWork[] = [];
    const now = new Date();

    for (const league of leagues) {
      for (const season of league.seasons ?? []) {
        const seasonStartAt = season.startDate ? new Date(season.startDate) : undefined;
        const seasonEndAt = season.endDate ? new Date(season.endDate) : undefined;
        if (!seasonEndAt || !Number.isFinite(seasonEndAt.getTime()) || seasonEndAt.getTime() <= now.getTime()) continue;
        if (!seasonStartAt || !Number.isFinite(seasonStartAt.getTime()) || seasonStartAt.getTime() > seasonEndAt.getTime()) {
          const error = new Error('An active season is missing a valid start date or has an invalid date range.');
          await this.recordFailure('FIXTURE_INVENTORY', `${league.slug}:${season.id}`, error);
          throw error;
        }
        const months = monthKeysBetween(seasonStartAt, seasonEndAt);
        for (const month of months) {
          works.push({
            leagueId: league.slug,
            competitionId: league.id,
            seasonId: season.id,
            seasonYear: season.year,
            month,
            seasonStartAt,
            seasonEndAt,
          });
        }
      }
    }
    return works;
  }

  /** Canonical fixture upsert with durable completion and retention metadata. */
  private async saveCanonicalFixtures(items: SportsFixtureRecord[]): Promise<number> {
    if (!items.length) return 0;
    const ids = [...new Set(items.map((item) => String(item.id)).filter(Boolean))];
    const competitionIds = [...new Set(items.map((item) => String(item.competitionId)).filter(Boolean))];
    const [previousRows, leagueRows] = await Promise.all([
      this.fixtureModel.find({ id: { $in: ids } })
        .select('id status completedAt kickoffAt competitors periodScores rawPayload source collectionState retentionExpiresAt retentionDurationMonths')
        .lean().exec() as Promise<Array<Record<string, any>>>,
      this.leagueModel.find({ id: { $in: competitionIds } })
        .select('id slug seasons isActive').lean().exec() as Promise<Array<Record<string, any>>>,
    ]);
    const previousById = new Map(previousRows.map((row) => [String(row.id), row]));
    const leagueById = new Map(leagueRows.map((row) => [String(row.id), row]));
    const now = new Date();

    const operations = items.map((incoming) => {
      const previous = previousById.get(String(incoming.id));
      const wasFinal = previous?.status?.isFinal === true || previous?.status?.state === 'COMPLETED';
      const incomingFinal = incoming.status?.isFinal === true || incoming.status?.state === 'COMPLETED';
      const incomingKickoff = incoming.kickoffAt instanceof Date ? incoming.kickoffAt : new Date(incoming.kickoffAt);
      const priorKickoff = previous?.kickoffAt ? new Date(previous.kickoffAt) : undefined;
      const kickoffChanged = Boolean(priorKickoff && Number.isFinite(priorKickoff.getTime()) && priorKickoff.getTime() !== incomingKickoff.getTime());
      let safeIncoming: SportsFixtureRecord = incoming;
      if (wasFinal && !incomingFinal) {
        const previousByTeam = new Map<string, any>(
          (previous?.competitors ?? []).map((competitor: any) => [String(competitor.teamId), competitor] as [string, any]),
        );
        safeIncoming = {
          ...incoming,
          status: previous.status as SportsFixtureRecord['status'],
          completedAt: previous.completedAt ?? incoming.completedAt ?? now,
          periodScores: (previous.periodScores?.length ? previous.periodScores : incoming.periodScores) as SportsFixtureRecord['periodScores'],
          rawPayload: previous.rawPayload ?? incoming.rawPayload,
          source: (previous.source ?? incoming.source) as SportsFixtureRecord['source'],
          competitors: incoming.competitors.map((competitor) => {
            const old = previousByTeam.get(String(competitor.teamId));
            if (!old || old.score === undefined || old.score === null) return competitor;
            return { ...competitor, score: old.score as number, ...(typeof old.winner === 'boolean' ? { winner: old.winner } : {}) };
          }) as SportsFixtureRecord['competitors'],
        };
      } else if (incomingFinal) {
        safeIncoming = { ...incoming, completedAt: previous?.completedAt ?? incoming.completedAt ?? now };
      }

      const actualFinal = wasFinal || incomingFinal;
      const league = leagueById.get(String(safeIncoming.competitionId));
      const season = (league?.seasons ?? []).find((item: any) => String(item.id) === String(safeIncoming.seasonId))
        ?? (league?.seasons ?? []).find((item: any) => Number(item.year) === Number(safeIncoming.seasonYear));
      const seasonEnd = season?.endDate ? new Date(season.endDate) : undefined;
      const graceMonths = CFG.fixtureRetentionGraceMonths;
      const durationMonths = seasonEnd && Number.isFinite(seasonEnd.getTime())
        ? Math.max(1, Math.ceil((seasonEnd.getTime() - incomingKickoff.getTime()) / (30.4375 * 24 * 60 * 60_000)) + graceMonths)
        : CFG.defaultFixtureRetentionMonths;
      const calculatedExpiry = seasonEnd && Number.isFinite(seasonEnd.getTime())
        ? new Date(Date.UTC(seasonEnd.getUTCFullYear(), seasonEnd.getUTCMonth() + graceMonths, seasonEnd.getUTCDate(), 23, 59, 59, 999))
        : new Date(Date.UTC(incomingKickoff.getUTCFullYear(), incomingKickoff.getUTCMonth() + durationMonths, incomingKickoff.getUTCDate(), 23, 59, 59, 999));
      const previousExpiry = previous?.retentionExpiresAt ? new Date(previous.retentionExpiresAt) : undefined;
      const retentionExpiresAt = previousExpiry && Number.isFinite(previousExpiry.getTime()) && previousExpiry > calculatedExpiry
        ? previousExpiry
        : calculatedExpiry;

      const collectionState = { ...(previous?.collectionState ?? {}) };
      if (!previous || kickoffChanged) {
        collectionState.preMatchSummary = { status: 'PENDING', expectedKickoffAt: incomingKickoff, resetAt: now };
      }
      if (actualFinal && !wasFinal) {
        collectionState.postMatchSummary = { status: 'PENDING', expectedCompletedAt: safeIncoming.completedAt ?? now, detectedAt: now };
        collectionState.preMatchSummary = { status: 'CANCELLED', reason: 'FIXTURE_COMPLETED', updatedAt: now };
      }

      const fields = {
        ...safeIncoming,
        completedAt: actualFinal ? (safeIncoming.completedAt ?? previous?.completedAt ?? now) : safeIncoming.completedAt,
        retentionExpiresAt,
        retentionDurationMonths: durationMonths,
        collectionState,
      } as Record<string, unknown>;
      delete fields.createdAt;
      delete fields.updatedAt;
      return {
        updateOne: {
          filter: { id: safeIncoming.id },
          update: { $set: fields, $setOnInsert: { createdAt: safeIncoming.createdAt ?? now } },
          upsert: true,
        },
      };
    });
    const result = await this.fixtureModel.bulkWrite(operations, { ordered: false });
    return Number(result.upsertedCount ?? 0) + Number(result.modifiedCount ?? 0);
  }

  private async runFixtureInventory(): Promise<void> {
    const works = await this.buildFixtureMonthWork();
    let cursor = Number((await this.readState())?.fixtureWorkCursor ?? 0);

    while (!this.stopped && cursor < works.length) {
      const state = await this.readState();
      if (!state || state.leaseOwner !== this.instanceId) return;
      cursor = Number(state.fixtureWorkCursor ?? cursor);
      if (cursor >= works.length) break;
      const work = works[cursor];

      try {
        await this.heartbeat();
        const response = await this.espn.getMonthlyScoreboard(work.leagueId, work.month);
        const eventRows = extractScoreboardEvents(response);
        const normalized: SportsFixtureRecord[] = [];
        const normalizationFailures: string[] = [];
        for (const event of eventRows) {
          try {
            const fixture = this.normalizer.normalizeFixture(event, {
              leagueId: work.leagueId,
              competitionId: work.competitionId,
              seasonId: work.seasonId,
              seasonYear: work.seasonYear,
              collectedAt: new Date(),
            });
            const kickoffAt = new Date(fixture.kickoffAt);
            if (kickoffAt >= work.seasonStartAt && kickoffAt <= work.seasonEndAt) normalized.push(fixture);
          } catch (error) {
            normalizationFailures.push(`${String(event.id ?? 'unknown')}: ${this.errorMessage(error)}`);
          }
        }

        if (normalized.length) {
          const savedCount = await this.saveCanonicalFixtures(normalized);
          await this.stateModel.updateOne(
            { key: STATE_KEY, leaseOwner: this.instanceId },
            { $inc: { fixtureCount: savedCount } },
          ).exec();
        }
        if (normalizationFailures.length) {
          throw new Error(`Could not normalize ${normalizationFailures.length} fixture(s) from ${work.leagueId}/${work.month}: ${normalizationFailures.slice(0, 10).join(' | ')}`);
        }
      } catch (error) {
        await this.recordFailure('FIXTURE_INVENTORY', `${work.leagueId}:${work.month}`, error);
        // Keep the cursor on this month. Bootstrap cannot begin Summary until
        // every monthly inventory request has been collected and saved.
        throw error;
      }

      await this.stateModel.updateOne(
        { key: STATE_KEY, leaseOwner: this.instanceId },
        {
          $inc: { fixtureMonthsCompleted: 1 },
          $set: { fixtureWorkCursor: cursor + 1, heartbeatAt: new Date() },
        },
      ).exec();
      cursor += 1;
      await this.pauseBetweenRequests();
    }

    if (this.stopped) return;
    await this.setPhase('SUMMARY_BACKFILL', {
      summaryCursorKickoffAt: null,
      summaryCursorFixtureId: null,
    });
  }

  private async runSummaryBackfill(): Promise<void> {
    const now = new Date();
    const activeLeagues = await this.leagueModel.find({ 'seasons.endDate': { $gt: now } })
      .select('seasons').lean().exec() as Array<{ seasons?: Array<{ id?: string; endDate?: Date }> }>;
    const activeSeasonIds = [...new Set(activeLeagues.flatMap((league) =>
      (league.seasons ?? [])
        .filter((season) => season.id && season.endDate && new Date(season.endDate).getTime() > now.getTime())
        .map((season) => String(season.id)),
    ))];
    if (!activeSeasonIds.length) {
      await this.removeLegacyNormalizedSummaryFields();
      await this.setPhase('TEAM_BASELINE');
      return;
    }

    while (!this.stopped) {
      const state = await this.readState();
      if (!state || state.leaseOwner !== this.instanceId) return;
      const cursorAt = state.summaryCursorKickoffAt ? new Date(state.summaryCursorKickoffAt) : null;
      const cursorId = String(state.summaryCursorFixtureId ?? '');
      const filter: Record<string, any> = {
        seasonId: { $in: activeSeasonIds },
        kickoffAt: { $lte: now },
      };
      if (cursorAt && cursorId) {
        filter.$and = [{
          $or: [
            { kickoffAt: { $gt: cursorAt, $lte: now } },
            { kickoffAt: cursorAt, id: { $gt: cursorId } },
          ],
        }];
      }
      const fixtures = await this.fixtureModel.find(filter)
        .sort({ kickoffAt: 1, id: 1 })
        .limit(PAGE_SIZE)
        .lean()
        .exec() as SportsFixtureRecord[];
      if (!fixtures.length) break;

      for (const fixture of fixtures) {
        if (this.stopped) return;
        try {
          await this.heartbeat();
          await this.collectAndNormalizeSummary(fixture);
        } catch (error) {
          await this.recordSummaryGap(fixture, 'RETRYABLE', this.errorMessage(error));
          await this.recordFailure('SUMMARY_BACKFILL', fixture.id, error);
        }
        await this.stateModel.updateOne(
          { key: STATE_KEY, leaseOwner: this.instanceId },
          {
            $set: {
              summaryCursorKickoffAt: fixture.kickoffAt,
              summaryCursorFixtureId: fixture.id,
              heartbeatAt: new Date(),
            },
            $inc: { summaryFixturesProcessed: 1 },
          },
        ).exec();
      }
    }
    await this.removeLegacyNormalizedSummaryFields();
    await this.setPhase('TEAM_BASELINE');
  }

  /**
   * One-time raw Mongo migration: legacy versions embedded normalized facts in
   * SportsMatchSummary. Strip only those duplicate fields; preserve rawPayload,
   * payload hash, revision and all collection metadata.
   */
  private async removeLegacyNormalizedSummaryFields(): Promise<void> {
    const migration = await this.stateModel.findOne({ key: LEGACY_SUMMARY_CLEANUP_KEY })
      .select('status').lean().exec();
    if (migration?.status === 'COMPLETED') return;

    const collection = this.summaryModel.collection;
    let lastId: Types.ObjectId | undefined;
    let removedDocuments = 0;
    while (!this.stopped) {
      const legacyFields = {
        $or: [
          { normalizedFacts: { $exists: true } },
          { normalization: { $exists: true } },
        ],
      };
      const filter = lastId
        ? { $and: [legacyFields, { _id: { $gt: lastId } }] }
        : legacyFields;
      const rows = await collection.find(filter, { projection: { _id: 1 } })
        .sort({ _id: 1 }).limit(PAGE_SIZE).toArray();
      if (!rows.length) break;
      lastId = rows[rows.length - 1]._id;
      await collection.bulkWrite(rows.map((row: any) => ({
        updateOne: {
          filter: { _id: row._id },
          update: { $unset: { normalizedFacts: '', normalization: '' } },
        },
      })), { ordered: false });
      removedDocuments += rows.length;
    }
    // Persist a separate marker document in the same operational collection.
    // It intentionally uses a different key from the resumable bootstrap state,
    // so this migration cannot make an unstarted bootstrap appear completed.
    await this.stateModel.updateOne(
      { key: LEGACY_SUMMARY_CLEANUP_KEY },
      {
        $setOnInsert: {
          key: LEGACY_SUMMARY_CLEANUP_KEY,
          runId: LEGACY_SUMMARY_CLEANUP_KEY,
          status: 'COMPLETED',
          phase: 'VALIDATION',
          validation: {
            migration: 'legacy-summary-normalized-fields',
            removedDocuments,
            completedAt: new Date(),
          },
          completedAt: new Date(),
        },
      },
      { upsert: true },
    ).exec();

    if (removedDocuments) {
      this.logger.log(`Removed duplicate normalized Summary fields from ${removedDocuments} legacy SportsMatchSummary documents; raw ESPN payloads were preserved.`);
    }
  }

  private async collectAndNormalizeSummary(fixture: SportsFixtureRecord): Promise<void> {
    const isFinal = fixture.status?.isFinal === true || fixture.status?.state === 'COMPLETED';
    const collectionPath = isFinal
      ? 'collectionState.postMatchSummary'
      : 'collectionState.bootstrapSummary';
    const existing = await this.summaryModel.findOne({ fixtureId: fixture.id }).lean().exec() as any;
    const existingFacts = existing?.payloadHash
      ? await this.factsModel.findOne({ fixtureId: fixture.id, sourcePayloadHash: existing.payloadHash })
        .select('normalizationHash revision').lean().exec()
      : null;
    if (existing?.rawPayload && existingFacts) {
      await this.fixtureModel.updateOne({ id: fixture.id }, {
        $set: { [collectionPath]: {
          status: 'COMPLETED', completedAt: existing.lastCollectedAt ?? new Date(),
          summaryRevision: existing.revision ?? 1, payloadHash: existing.payloadHash,
          normalizationRevision: existingFacts.revision ?? 1, bootstrapBackfill: true,
        } },
      }).exec();
      await this.resolveCoverageGap(fixture, 'Raw Summary is retained and canonical SportsMatchFacts are already normalized.');
      return;
    }

    const league = await this.leagueModel.findOne({ id: fixture.competitionId }).lean().exec() as SportsLeagueRecord | null;
    const fixtureSourceEndpoint = String(fixture.source?.endpoint ?? '');
    const sourceLeagueSlug = fixtureSourceEndpoint.match(/\/leagues\/([^/?#]+)\/(?:scoreboard|summary)/i)?.[1];
    const leagueSlug = league?.slug ?? sourceLeagueSlug;
    if (!leagueSlug) throw new Error(`No canonical league or retained ESPN league reference found for fixture ${fixture.id}.`);

    let rawPayload = asRecord(existing?.rawPayload) as Record<string, unknown> | undefined;
    let collectedAt = existing?.lastCollectedAt ? new Date(existing.lastCollectedAt) : new Date();
    let endpoint = String(existing?.endpoint ?? `/leagues/${leagueSlug}/summary?event=${fixture.espnEventId}`);
    let payloadHash = String(existing?.payloadHash ?? '');
    let revision = Number(existing?.revision ?? 0);

    if (!rawPayload) {
      let response: Record<string, unknown>;
      try {
        response = await this.espn.getMatchSummary(leagueSlug, fixture.espnEventId);
      } catch (error) {
        const statusCode = error instanceof SportsProviderRequestError ? error.statusCode : undefined;
        const unavailable = statusCode === 404 || statusCode === 410;
        await this.recordSummaryGap(fixture, unavailable ? 'UNAVAILABLE' : 'RETRYABLE', this.errorMessage(error));
        await this.fixtureModel.updateOne({ id: fixture.id }, {
          $set: { [collectionPath]: { status: unavailable ? 'UNAVAILABLE' : 'RETRYABLE', lastAttemptAt: new Date(), reason: this.errorMessage(error).slice(0, 400) } },
        }).exec();
        return;
      }
      rawPayload = asRecord(response) as Record<string, unknown> | undefined;
      if (!rawPayload || Object.keys(rawPayload).length === 0) {
        await this.recordSummaryGap(fixture, 'RETRYABLE', 'ESPN returned an empty Summary payload; it will be retried after inspection/resume.');
        await this.fixtureModel.updateOne({ id: fixture.id }, {
          $set: { [collectionPath]: { status: 'RETRYABLE', lastAttemptAt: new Date(), reason: 'EMPTY_SUMMARY' } },
        }).exec();
        return;
      }
      collectedAt = new Date();
      endpoint = `/leagues/${leagueSlug}/summary?event=${fixture.espnEventId}`;
      const serializedPayload = JSON.stringify(rawPayload);
      payloadHash = createHash('sha256').update(serializedPayload).digest('hex');
      revision = existing?.payloadHash === payloadHash
        ? Math.max(1, Number(existing.revision ?? 1))
        : Math.max(1, Number(existing?.revision ?? 0) + 1);
      await this.summaryModel.updateOne(
        { fixtureId: fixture.id },
        {
          $set: {
            espnEventId: fixture.espnEventId,
            competitionId: fixture.competitionId,
            seasonId: fixture.seasonId,
            seasonYear: fixture.seasonYear,
            provider: 'ESPN', endpoint, rawPayload, payloadHash, revision,
            payloadSizeBytes: Buffer.byteLength(serializedPayload, 'utf8'),
            lastCollectedAt: collectedAt,
          },
          $setOnInsert: { fixtureId: fixture.id, firstCollectedAt: collectedAt },
        },
        { upsert: true, setDefaultsOnInsert: true },
      ).exec();
    }

    const normalized = this.factsNormalizer.normalize({
      fixtureId: fixture.id,
      espnEventId: fixture.espnEventId,
      competitionId: fixture.competitionId,
      seasonId: fixture.seasonId,
      seasonYear: fixture.seasonYear,
      endpoint,
      sourcePayloadHash: payloadHash,
      sourceRevision: Math.max(1, revision),
      sourceCollectedAt: collectedAt,
      rawPayload,
      fixture,
    });
    const normalizationResult = await this.factsNormalizer.persistNormalized(normalized);
    await this.fixtureModel.updateOne({ id: fixture.id }, {
      $set: { [collectionPath]: {
        status: 'COMPLETED', completedAt: collectedAt, summaryRevision: Math.max(1, revision),
        payloadHash, normalizationRevision: normalizationResult.revision, bootstrapBackfill: true,
      } },
    }).exec();
    await this.resolveCoverageGap(fixture, 'Full raw Summary retained; canonical SportsMatchFacts normalized separately.');
  }

  private async runTeamBaseline(): Promise<void> {
    await this.heartbeat();
    const intelligence = await this.matchIntelligence.rebuildHistoricalIntelligence();
    const counts = (intelligence as any)?.counts ?? {};
    await this.stateModel.updateOne(
      { key: STATE_KEY, leaseOwner: this.instanceId },
      {
        $set: {
          phase: 'VALIDATION',
          teamProfileCount: Number(counts.teamProfiles ?? 0),
          headToHeadPairCount: Number(counts.globalHeadToHeadPairs ?? 0),
          intelligenceBaseline: intelligence,
          heartbeatAt: new Date(),
        },
      },
    ).exec();
  }

  private async runValidation(): Promise<void> {
    await this.heartbeat();
    const now = new Date();
    const activeLeagues = await this.leagueModel.find({ 'seasons.endDate': { $gt: now } })
      .select('seasons').lean().exec() as Array<{ seasons?: Array<{ id?: string; endDate?: Date }> }>;
    const activeSeasonIds = [...new Set(activeLeagues.flatMap((league) =>
      (league.seasons ?? [])
        .filter((season) => season.id && season.endDate && new Date(season.endDate).getTime() > now.getTime())
        .map((season) => String(season.id)),
    ))];
    const historicalCompletedFixtureFilter = {
      seasonId: { $in: activeSeasonIds },
      kickoffAt: { $lte: now },
      $or: [{ 'status.isFinal': true }, { 'status.state': 'COMPLETED' }],
    };
    const [state, leagues, fixtures, summaryCoverage, teamProfiles, profileTeamIds, h2hPairs, distinctTeamIds] =
      await Promise.all([
        this.readState(),
        this.leagueModel.countDocuments({}).exec(),
        this.fixtureModel.countDocuments({}).exec(),
        this.getBootstrapFixtureSummaryCoverage(),
        this.teamPerformanceModel.countDocuments({}).exec(),
        this.teamPerformanceModel.distinct('teamId', {}).exec() as Promise<unknown[]>,
        this.headToHeadModel.countDocuments({ id: /^h2h:global:/ }).exec(),
        activeSeasonIds.length
          ? this.fixtureModel.distinct('competitors.teamId', historicalCompletedFixtureFilter).exec() as Promise<unknown[]>
          : Promise.resolve([]),
      ]);
    if (!state) throw new Error('Canonical Sports bootstrap state disappeared during validation.');

    const expectedTeamIds = new Set(
      distinctTeamIds.map((value) => String(value ?? '').trim()).filter(Boolean),
    );
    const existingProfileIds = new Set(
      profileTeamIds.map((value) => String(value ?? '').trim()).filter(Boolean),
    );
    const expectedTeamProfiles = expectedTeamIds.size;
    const missingTeamProfileCount = [...expectedTeamIds].filter(
      (teamId) => !existingProfileIds.has(teamId),
    ).length;
    const unclassifiedCompletedFixtures = Math.max(
      0,
      summaryCoverage.fixturesThroughToday - summaryCoverage.rawSummaries - summaryCoverage.unavailableGaps,
    );
    const summaryCoveragePercent = summaryCoverage.fixturesThroughToday > 0
      ? Number((((summaryCoverage.rawSummaries + summaryCoverage.unavailableGaps) /
        summaryCoverage.fixturesThroughToday) * 100).toFixed(2))
      : null;
    const ready =
      leagues > 0 && fixtures > 0 && expectedTeamProfiles > 0 &&
      missingTeamProfileCount === 0 &&
      (state.failureCount ?? 0) === 0 &&
      summaryCoverage.retryableGaps === 0 &&
      unclassifiedCompletedFixtures === 0 &&
      summaryCoverage.normalizedSummaries >= summaryCoverage.rawSummaries;

    const validation = {
      passed: ready,
      readiness: ready
        ? (summaryCoverage.unavailableGaps > 0 ? 'READY_WITH_CLASSIFIED_SUMMARY_GAPS' : 'READY')
        : 'INCOMPLETE',
      checkedAt: new Date(),
      leagueCount: leagues,
      fixtureCount: fixtures,
      fixturesThroughToday: summaryCoverage.fixturesThroughToday,
      rawSummaryCount: summaryCoverage.rawSummaries,
      normalizedSummaryCount: summaryCoverage.normalizedSummaries,
      unavailableSummaryCount: summaryCoverage.unavailableGaps,
      retryableSummaryGapCount: summaryCoverage.retryableGaps,
      unclassifiedCompletedFixtureCount: unclassifiedCompletedFixtures,
      summaryCoveragePercent,
      expectedTeamProfileCount: expectedTeamProfiles,
      teamPerformanceCount: teamProfiles,
      missingTeamProfileCount,
      globalHeadToHeadPairCount: h2hPairs,
      failureCount: state.failureCount ?? 0,
    };

    await this.stateModel.updateOne(
      { key: STATE_KEY, leaseOwner: this.instanceId },
      {
        $set: {
          status: ready ? 'COMPLETED' : 'PARTIAL',
          validation,
          summaryAvailable: summaryCoverage.rawSummaries,
          summaryUnavailable: summaryCoverage.unavailableGaps,
          completedAt: new Date(),
          heartbeatAt: new Date(),
          ...(ready ? { lastError: null } : { lastError: 'Bootstrap validation found incomplete or retryable data coverage.' }),
        },
        $unset: { leaseOwner: 1, leaseExpiresAt: 1 },
      },
    ).exec();

    this.logger.log(
      `Canonical Sports bootstrap ${ready ? 'completed' : 'is partial'}: ${JSON.stringify(validation)}`,
    );
  }

  private async recordSummaryGap(
    fixture: SportsFixtureRecord,
    status: 'RETRYABLE' | 'UNAVAILABLE',
    reason: string,
  ): Promise<void> {
    const now = new Date();
    await this.gapModel.updateOne(
      { fixtureId: fixture.id },
      {
        $set: {
          fixtureId: fixture.id,
          espnEventId: fixture.espnEventId,
          competitionId: fixture.competitionId,
          status,
          reason: reason.slice(0, 500),
          lastAttemptAt: now,
          ...(status === 'UNAVAILABLE' ? {} : { resolvedAt: null }),
        },
        $inc: { attempts: 1 },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true, setDefaultsOnInsert: true },
    ).exec();
  }

  private async resolveCoverageGap(
    fixture: SportsFixtureRecord,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    // Keep this collection limited to actual gaps. A successful first-pass
    // Summary must not create a synthetic RESOLVED gap document.
    await this.gapModel.updateOne(
      { fixtureId: fixture.id, status: { $in: ['RETRYABLE', 'UNAVAILABLE'] } },
      {
        $set: {
          status: 'RESOLVED',
          reason: reason.slice(0, 500),
          lastAttemptAt: now,
          lastSuccessfulAt: now,
          resolvedAt: now,
        },
        $inc: { attempts: 1 },
      },
    ).exec();
  }

  private async recordFailure(phase: string, scope: string, error: unknown): Promise<void> {
    const message = this.errorMessage(error);
    const failure = {
      phase,
      scope,
      message: message.slice(0, 800),
      occurredAt: new Date(),
      ...(error instanceof SportsProviderRequestError
        ? { providerStatusCode: error.statusCode, retryable: error.retryable }
        : {}),
    };
    await this.stateModel.updateOne(
      { key: STATE_KEY, leaseOwner: this.instanceId },
      {
        $inc: { failureCount: 1 },
        $set: { lastError: message.slice(0, 800), heartbeatAt: new Date() },
        $push: { recentFailures: { $each: [failure], $slice: -MAX_RECENT_FAILURES } },
      },
    ).exec();
    this.logger.warn(`Canonical bootstrap ${phase} failed for ${scope}: ${message}`);
  }

  private async setPhase(
    phase: SportsCanonicalBootstrapPhase,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await this.stateModel.updateOne(
      { key: STATE_KEY, leaseOwner: this.instanceId },
      { $set: { phase, ...extra, heartbeatAt: new Date() } },
    ).exec();
  }

  private async heartbeat(): Promise<void> {
    const now = new Date();
    const result = await this.stateModel.updateOne(
      { key: STATE_KEY, leaseOwner: this.instanceId, status: 'RUNNING' },
      { $set: { heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + LEASE_MS) } },
    ).exec();
    if (Number(result.matchedCount ?? 0) !== 1) {
      throw new Error('Canonical bootstrap lost its lease; stopping this worker.');
    }
  }

  private async readState(): Promise<BootstrapState | null> {
    return this.stateModel.findOne({ key: STATE_KEY }).lean().exec() as Promise<BootstrapState | null>;
  }

  private async pauseBetweenRequests(): Promise<void> {
    if (REQUEST_PAUSE_MS <= 0 || this.stopped) return;
    await new Promise((resolve) => setTimeout(resolve, REQUEST_PAUSE_MS));
  }

  private assertCanonicalModeEnabled(): void {
    if (process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE !== 'true') {
      throw new Error('Set SPORTS_CANONICAL_BOOTSTRAP_MODE=true before starting or resuming the canonical Sports bootstrap.');
    }
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try { return JSON.stringify(error); } catch { return 'Unknown bootstrap error'; }
  }
}



