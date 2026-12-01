import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { Model } from 'mongoose';

import { SportsLeague } from '../schemas/domain/league.schema';
import { SportsFixture } from '../schemas/domain/fixture.schema';
import { SportsYoutubeHighlight } from '../schemas/domain/youtube-highlight.schema';
import { SportsCanonicalBootstrapState } from '../schemas/operations/sports-canonical-bootstrap-state.schema';
import { SportsMatchIntelligenceFixture } from '../schemas/operations/sports-match-intelligence-fixture.schema';
import { SportsCollectionLaneQueueService } from './sports-collection-lane-queue.service';
import { getLiveScoreboardShard } from './sports-collection-lanes.utils';
import { SportsCollectionLane } from '../interfaces/sports-collection-lane.interface';
import { SPORTS_COLLECTION_LANES_CONFIG as CFG } from '../config/sports-collection-lanes.config';
import { YOUTUBE_CONFIG } from '../config/youtube.config';
import { fixtureRevisionMarker } from '../utils/sports-match-intelligence.utils';

const BOOTSTRAP_KEY = CFG.bootstrapStateKey;
const DAY_MS = 24 * 60 * 60_000;
const RETENTION_EXTENSION_MS = 30 * DAY_MS;
const RETENTION_BATCH_SIZE = 250;
const YOUTUBE_RETRY_BATCH_SIZE = 200;

function asDate(value: unknown): Date | undefined {
  const date = value instanceof Date ? value : new Date(String(value ?? ''));
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function utcDateKey(value: Date): string {
  return value.toISOString().slice(0, 10);
}

@Injectable()
export class SportsCollectionLaneSchedulerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SportsCollectionLaneSchedulerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private stopped = false;
  private lastTickAt?: Date;
  private lastTickError?: string;
  private lastPreMatchScanBucket = -1;
  private lastPostMatchScanBucket = -1;
  private lastLeagueDiscoveryBucket = -1;
  private lastFixtureDateRefreshDay?: string;
  private lastLiveScheduleBucket = -1;
  private lastRetentionBucket = -1;

  constructor(
    private readonly queue: SportsCollectionLaneQueueService,
    @InjectModel(SportsCanonicalBootstrapState.name) private readonly bootstrapModel: Model<any>,
    @InjectModel(SportsLeague.name) private readonly leagueModel: Model<any>,
    @InjectModel(SportsFixture.name) private readonly fixtureModel: Model<any>,
    @InjectModel(SportsYoutubeHighlight.name) private readonly youtubeModel: Model<any>,
    @InjectModel(SportsMatchIntelligenceFixture.name) private readonly intelligenceFixtureModel: Model<any>,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.SPORTS_CANONICAL_LANES_ENABLED !== 'true') {
      this.logger.log('Canonical Sports collection lanes are disabled; set SPORTS_CANONICAL_LANES_ENABLED=true to activate them.');
      return;
    }
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), CFG.dispatcherIntervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  getRuntimeStatus(): Record<string, unknown> {
    return {
      enabled: process.env.SPORTS_CANONICAL_LANES_ENABLED === 'true',
      bootstrapModeActive: process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE === 'true',
      dispatcherIntervalMs: CFG.dispatcherIntervalMs,
      preMatchHorizonHours: CFG.preMatchLeadMs / (60 * 60_000),
      postMatchRecoveryLookbackHours: CFG.postMatchRecoveryLookbackMs / (60 * 60_000),
      liveActiveWindowHours: CFG.liveActiveWindowMs / (60 * 60_000),
      fixtureDiscoveryLeadHours: CFG.fixtureDiscoveryLeadMs / (60 * 60_000),
      lastTickAt: this.lastTickAt,
      lastTickError: this.lastTickError,
      laneNames: Object.values(SportsCollectionLane),
    };
  }

  async tick(): Promise<void> {
    if (this.stopped || this.ticking || process.env.SPORTS_CANONICAL_LANES_ENABLED !== 'true') return;
    this.ticking = true;
    try {
      if (!(await this.bootstrapIsReady())) return;
      const now = new Date();
      const weekBucket = Math.floor(now.getTime() / CFG.leagueDiscoveryIntervalMs);
      if (this.lastLeagueDiscoveryBucket < 0) {
        const bootstrapState = await this.bootstrapModel.findOne({ key: BOOTSTRAP_KEY })
          .select('completedAt').lean().exec();
        const bootstrapCompletedAt = asDate(bootstrapState?.completedAt);
        this.lastLeagueDiscoveryBucket = bootstrapCompletedAt
          ? Math.floor(bootstrapCompletedAt.getTime() / CFG.leagueDiscoveryIntervalMs)
          : weekBucket;
      }
      if (weekBucket !== this.lastLeagueDiscoveryBucket) {
        await this.scheduleLeagueDiscovery(now);
        this.lastLeagueDiscoveryBucket = weekBucket;
      }
      const preMatchBucket = Math.floor(now.getTime() / CFG.preMatchRecoveryIntervalMs);
      if (preMatchBucket !== this.lastPreMatchScanBucket) {
        await this.schedulePreMatchWork(now);
        this.lastPreMatchScanBucket = preMatchBucket;
      }
      // Fixture-date scoreboard jobs are keyed once per UTC day. Re-running
      // the same full seven-day fixture scan every five minutes only repeats
      // identical queue upserts without changing the requested work.
      const fixtureDateRefreshDay = utcDateKey(now);
      if (fixtureDateRefreshDay !== this.lastFixtureDateRefreshDay) {
        await this.scheduleFixtureDateRefreshWork(now);
        this.lastFixtureDateRefreshDay = fixtureDateRefreshDay;
      }
      const postMatchBucket = Math.floor(now.getTime() / CFG.postMatchRecoveryIntervalMs);
      if (postMatchBucket !== this.lastPostMatchScanBucket) {
        await this.recoverMissedPostMatchWork(now);
        this.lastPostMatchScanBucket = postMatchBucket;
      }
      // The live queue key is five-minute bucketed. Avoid repeating the same
      // active-fixture scan and identical queue upserts on intervening ticks.
      const liveScheduleBucket = Math.floor(now.getTime() / CFG.liveIntervalMs);
      if (liveScheduleBucket !== this.lastLiveScheduleBucket) {
        // Only matches reported by ESPN in an active game state enter this lane.
        await this.scheduleLiveScoreboardWork(now);
        this.lastLiveScheduleBucket = liveScheduleBucket;
      }
      await this.scheduleYoutubeRetries(now);
      const retentionBucket = Math.floor(now.getTime() / CFG.retentionCleanupIntervalMs);
      if (retentionBucket !== this.lastRetentionBucket) {
        await this.cleanupExpiredFixtures(now);
        this.lastRetentionBucket = retentionBucket;
      }
      this.lastTickAt = now;
      this.lastTickError = undefined;
    } catch (error) {
      this.lastTickError = this.errorMessage(error);
      this.logger.error(`Canonical Sports lane scheduling pass failed: ${this.lastTickError}`);
    } finally {
      this.ticking = false;
    }
  }

  private async bootstrapIsReady(): Promise<boolean> {
    const state = await this.bootstrapModel.findOne({ key: BOOTSTRAP_KEY }).lean().exec();
    const readiness = String(state?.validation?.readiness ?? '');
    const ready = state?.status === 'COMPLETED'
      && state?.validation?.passed === true
      && (readiness === 'READY' || readiness === 'READY_WITH_CLASSIFIED_SUMMARY_GAPS');
    if (!ready) this.logger.warn('Sports collection lanes remain gated: canonical bootstrap has not passed validation.');
    return ready;
  }

  private async scheduleLeagueDiscovery(now: Date): Promise<void> {
    const weekBucket = Math.floor(now.getTime() / CFG.leagueDiscoveryIntervalMs);
    await this.queue.enqueue({
      lane: SportsCollectionLane.LEAGUE_DISCOVERY,
      provider: 'ESPN',
      scope: { operation: 'LEAGUE_CATALOGUE', attempt: weekBucket },
      scheduledFor: now,
      priority: 100,
      jobKey: this.queue.jobKey(['LEAGUE_CATALOGUE', weekBucket]),
    });
  }

  /** Queue Summary refreshes four days before kickoff. */
  private async schedulePreMatchWork(now: Date): Promise<void> {
    const horizon = new Date(now.getTime() + CFG.preMatchLeadMs);
    const leagueMap = await this.getLeagueSlugMap();
    if (!leagueMap.size) return;
    const cursor = this.fixtureModel.find({
      competitionId: { $in: [...leagueMap.keys()] },
      kickoffAt: { $gte: now, $lte: horizon },
      'status.isFinal': { $ne: true },
      'status.state': { $nin: ['COMPLETED', 'POSTPONED', 'CANCELLED', 'ABANDONED'] },
      'collectionState.preMatchSummary.status': { $nin: ['QUEUED', 'PROCESSING', 'COMPLETED'] },
    })
      .select('id espnEventId competitionId kickoffAt seasonId seasonYear source')
      .sort({ kickoffAt: 1, id: 1 }).lean().cursor();

    for await (const fixture of cursor as any) {
      const kickoffAt = asDate(fixture.kickoffAt);
      if (!kickoffAt) continue;
      const leagueId = String(leagueMap.get(String(fixture.competitionId)) ?? this.leagueFromEndpoint(fixture.source?.endpoint) ?? '');
      if (!leagueId) continue;
      const calendarDate = utcDateKey(kickoffAt);
      const scheduledFor = new Date(Math.max(now.getTime(), kickoffAt.getTime() - CFG.preMatchLeadMs));
      const queueState = await this.queue.ensureQueued({
        lane: SportsCollectionLane.PRE_MATCH_SUMMARY,
        provider: 'ESPN',
        lifecycle: 'PRE_MATCH',
        scope: {
          operation: 'SUMMARY_REFRESH', fixtureId: String(fixture.id), espnEventId: String(fixture.espnEventId),
          competitionId: String(fixture.competitionId), leagueId, calendarDate,
          expectedKickoffAt: kickoffAt.toISOString(), seasonId: fixture.seasonId ? String(fixture.seasonId) : undefined,
          seasonYear: Number.isFinite(Number(fixture.seasonYear)) ? Number(fixture.seasonYear) : undefined,
        },
        scheduledFor, priority: 85,
        jobKey: this.queue.jobKey(['PRE_MATCH_SUMMARY', fixture.id, kickoffAt.toISOString()]),
      });
      await this.fixtureModel.updateOne({ id: fixture.id, kickoffAt }, {
        $set: { 'collectionState.preMatchSummary': {
          status: queueState, expectedKickoffAt: kickoffAt,
          ...(queueState === 'QUEUED' ? { queuedAt: now } : { completedAt: now }),
        } },
      }).exec();
    }
  }

  /**
   * Refresh daily ESPN scoreboards for each league/date containing a known
   * fixture in the next seven days. One request covers every fixture on that
   * league/date; a daily key prevents the five-minute dispatcher from
   * repeating the same request throughout the day.
   */
  private async scheduleFixtureDateRefreshWork(now: Date): Promise<void> {
    const horizon = new Date(now.getTime() + CFG.fixtureDiscoveryLeadMs);
    const leagueMap = await this.getLeagueSlugMap();
    if (!leagueMap.size) return;
    const cursor = this.fixtureModel.find({
      competitionId: { $in: [...leagueMap.keys()] },
      kickoffAt: { $gte: now, $lte: horizon },
      'status.isFinal': { $ne: true },
      'status.state': { $nin: ['COMPLETED', 'POSTPONED', 'CANCELLED', 'ABANDONED'] },
    })
      .select('competitionId kickoffAt source')
      .sort({ kickoffAt: 1, competitionId: 1 }).lean().cursor();

    const dateGroups = new Map<string, { leagueId: string; competitionId: string; calendarDate: string }>();
    for await (const fixture of cursor as any) {
      const kickoffAt = asDate(fixture.kickoffAt);
      if (!kickoffAt) continue;
      const competitionId = String(fixture.competitionId);
      const leagueId = String(leagueMap.get(competitionId) ?? this.leagueFromEndpoint(fixture.source?.endpoint) ?? '');
      if (!leagueId) continue;
      const calendarDate = utcDateKey(kickoffAt);
      dateGroups.set(`${competitionId}:${calendarDate}`, { leagueId, competitionId, calendarDate });
    }

    const dailyBucket = utcDateKey(now);
    for (const group of dateGroups.values()) {
      await this.queue.enqueue({
        lane: SportsCollectionLane.PRE_MATCH_FIXTURES,
        provider: 'ESPN',
        lifecycle: 'PRE_MATCH',
        scope: {
          operation: 'FIXTURE_DATE_REFRESH', leagueId: group.leagueId,
          competitionId: group.competitionId, calendarDate: group.calendarDate,
        },
        scheduledFor: now,
        priority: 80,
        jobKey: this.queue.jobKey(['FIXTURE_DATE_REFRESH', group.competitionId, group.calendarDate, dailyBucket]),
      });
    }
  }

  /**
   * Four hours after kickoff, recover the daily scoreboard refresh and Summary
   * for fixtures that did not receive an immediate final-state dispatch. The
   * Summary fallback is allowed even when ESPN has not yet flipped the final
   * status; a later final transition queues the authoritative post-match pass.
   */
  private async recoverMissedPostMatchWork(now: Date): Promise<void> {
    const lookbackStart = new Date(now.getTime() - CFG.postMatchRecoveryLookbackMs);
    const fourHoursAfterKickoff = new Date(now.getTime() - 4 * 60 * 60_000);
    const fixtures = await this.fixtureModel.find({
      kickoffAt: { $gte: lookbackStart, $lte: fourHoursAfterKickoff, $type: 'date' },
      'status.state': { $nin: ['POSTPONED', 'CANCELLED', 'ABANDONED'] },
      $or: [
        { 'collectionState.postMatchFixture.status': { $nin: ['QUEUED', 'PROCESSING', 'COMPLETED'] } },
        { 'collectionState.postMatchSummary.status': { $nin: ['QUEUED', 'PROCESSING', 'COMPLETED'] } },
      ],
    })
      .select('id espnEventId competitionId kickoffAt completedAt seasonId seasonYear source collectionState status')
      .sort({ kickoffAt: 1, id: 1 }).limit(500).lean().exec() as Array<Record<string, any>>;
    if (!fixtures.length) return;

    const competitionIds = [...new Set(fixtures.map((fixture) => String(fixture.competitionId ?? '')).filter(Boolean))];
    const leagues = await this.leagueModel.find({ id: { $in: competitionIds } }).select('id slug').lean().exec();
    const leagueMap = new Map<string, string>(leagues.map((row: any) => [String(row.id), String(row.slug).toLowerCase()] as [string, string]));
    const youtubeLeagues = new Set<string>(YOUTUBE_CONFIG.supportedCompetitionSlugs);

    for (const fixture of fixtures) {
      const kickoffAt = asDate(fixture.kickoffAt);
      const completedAt = asDate(fixture.completedAt);
      const leagueId = leagueMap.get(String(fixture.competitionId)) ?? this.leagueFromEndpoint(fixture.source?.endpoint);
      if (!kickoffAt || !leagueId) continue;
      const isFinal = fixture.status?.isFinal === true || fixture.status?.state === 'COMPLETED';
      const expectedCompletedAt = completedAt ?? (isFinal ? new Date(kickoffAt.getTime() + 4 * 60 * 60_000) : undefined);
      const scheduledFor = now;
      const scope = {
        operation: 'SUMMARY_REFRESH', fixtureId: String(fixture.id), espnEventId: String(fixture.espnEventId),
        competitionId: String(fixture.competitionId), leagueId, calendarDate: utcDateKey(kickoffAt),
        expectedKickoffAt: kickoffAt.toISOString(),
        expectedCompletedAt: expectedCompletedAt?.toISOString(),
        postKickoffFallback: !isFinal,
        seasonId: fixture.seasonId ? String(fixture.seasonId) : undefined,
        seasonYear: Number.isFinite(Number(fixture.seasonYear)) ? Number(fixture.seasonYear) : undefined,
      };

      const fixtureMarker = fixture.collectionState?.postMatchFixture?.status;
      if (!['QUEUED', 'PROCESSING', 'COMPLETED'].includes(String(fixtureMarker ?? ''))) {
        const fixtureQueueState = await this.queue.ensureQueued({
          lane: SportsCollectionLane.POST_MATCH_FIXTURES, provider: 'ESPN', lifecycle: 'POST_MATCH',
          scope: { ...scope, operation: 'POST_MATCH_FIXTURE_REFRESH' },
          scheduledFor, priority: 92,
          // Same key as the final-transition dispatch prevents a second request
          // when the four-hour recovery and an immediate post-match job overlap.
          jobKey: this.queue.jobKey(['POST_MATCH_FIXTURE_REFRESH', fixture.id, kickoffAt.toISOString()]),
        });
        await this.fixtureModel.updateOne({ id: fixture.id }, {
          $set: { 'collectionState.postMatchFixture': {
            status: fixtureQueueState, expectedCompletedAt,
            ...(fixtureQueueState === 'QUEUED' ? { queuedAt: now } : { completedAt: now }), recovered: true,
          } },
        }).exec();
      }

      const summaryMarker = fixture.collectionState?.postMatchSummary?.status;
      if (!['QUEUED', 'PROCESSING', 'COMPLETED'].includes(String(summaryMarker ?? ''))) {
        const summaryQueueState = await this.queue.ensureQueued({
          lane: SportsCollectionLane.POST_MATCH_SUMMARY, provider: 'ESPN', lifecycle: 'POST_MATCH',
          scope, scheduledFor, priority: 90,
          jobKey: this.queue.jobKey(['POST_MATCH_SUMMARY', fixture.id, (expectedCompletedAt ?? now).toISOString()]),
        });
        await this.fixtureModel.updateOne({ id: fixture.id }, {
          $set: { 'collectionState.postMatchSummary': {
            status: summaryQueueState, expectedCompletedAt,
            ...(summaryQueueState === 'QUEUED' ? { queuedAt: now } : { completedAt: now }), recovered: true,
          } },
        }).exec();
      }
      if (isFinal && youtubeLeagues.has(leagueId)) {
        await this.queue.enqueue({
          lane: SportsCollectionLane.POST_MATCH_YOUTUBE, provider: 'YOUTUBE', lifecycle: 'POST_MATCH',
          scope: { ...scope, operation: 'YOUTUBE_HIGHLIGHT' }, scheduledFor, priority: 50,
          jobKey: this.queue.jobKey(['POST_MATCH_YOUTUBE', fixture.id, (expectedCompletedAt ?? now).toISOString()]),
        });
      }
    }
  }

  private async scheduleLiveScoreboardWork(now: Date): Promise<void> {
    const leagueMap = await this.getLeagueSlugMap();
    if (!leagueMap.size) return;
    const earliestKickoff = new Date(now.getTime() - CFG.liveActiveWindowMs);
    const fixtures = await this.fixtureModel.find({
      competitionId: { $in: [...leagueMap.keys()] },
      kickoffAt: { $gte: earliestKickoff, $lte: now },
      'status.isFinal': { $ne: true },
      'status.state': { $in: ['LIVE', 'HALFTIME', 'EXTRA_TIME', 'PENALTIES'] },
    }).select('competitionId kickoffAt').lean().exec() as Array<Record<string, any>>;
    if (!fixtures.length) return;
    const bucket = Math.floor(now.getTime() / CFG.liveIntervalMs);
    const groups = new Map<string, { leagueId: string; competitionId: string; calendarDate: string; shard: 'A' | 'B' }>();
    for (const fixture of fixtures) {
      const kickoffAt = asDate(fixture.kickoffAt);
      if (!kickoffAt) continue;
      const leagueId = leagueMap.get(String(fixture.competitionId));
      if (!leagueId) continue;
      const calendarDate = utcDateKey(kickoffAt);
      const shard = getLiveScoreboardShard(leagueId);
      groups.set(`${fixture.competitionId}:${calendarDate}`, { leagueId, competitionId: String(fixture.competitionId), calendarDate, shard });
    }
    for (const group of groups.values()) {
      const lane = group.shard === 'A' ? SportsCollectionLane.LIVE_SCOREBOARD_A : SportsCollectionLane.LIVE_SCOREBOARD_B;
      await this.queue.enqueue({
        lane, provider: 'ESPN',
        scope: { operation: 'LIVE_SCOREBOARD_REFRESH', leagueId: group.leagueId, competitionId: group.competitionId, calendarDate: group.calendarDate, liveBucket: bucket, leagueShard: group.shard },
        scheduledFor: now, priority: 100,
        jobKey: this.queue.jobKey([lane, group.competitionId, group.calendarDate, bucket]),
      });
    }
  }

  private async scheduleYoutubeRetries(now: Date): Promise<void> {
    const rows = await this.youtubeModel.find({
      status: 'RETRY', retryCount: { $lt: YOUTUBE_CONFIG.searchWorkflow.maximumRequestsPerFixture },
      $or: [{ nextRetryAt: { $lte: now } }, { nextRetryAt: { $exists: false } }, { nextRetryAt: null }],
    }).select('fixtureId competitionId retryCount nextRetryAt').sort({ nextRetryAt: 1 }).limit(YOUTUBE_RETRY_BATCH_SIZE).lean().exec() as Array<Record<string, any>>;
    if (!rows.length) return;
    const fixtureIds = [...new Set(rows.map((row) => String(row.fixtureId)))];
    const competitionIds = [...new Set(rows.map((row) => String(row.competitionId)))];
    const [fixtures, leagues] = await Promise.all([
      this.fixtureModel.find({ id: { $in: fixtureIds } }).select('id espnEventId kickoffAt completedAt seasonId seasonYear').lean().exec(),
      this.leagueModel.find({ id: { $in: competitionIds } }).select('id slug').lean().exec(),
    ]);
    const fixtureMap = new Map(fixtures.map((row: any) => [String(row.id), row]));
    const leagueMap = new Map<string, string>(leagues.map((row: any) => [String(row.id), String(row.slug)] as [string, string]));
    for (const row of rows) {
      const fixture = fixtureMap.get(String(row.fixtureId)) as any;
      const leagueId = leagueMap.get(String(row.competitionId));
      if (!fixture || !leagueId) continue;
      await this.queue.enqueue({
        lane: SportsCollectionLane.POST_MATCH_YOUTUBE, provider: 'YOUTUBE', lifecycle: 'POST_MATCH',
        scope: {
          operation: 'YOUTUBE_HIGHLIGHT', fixtureId: String(row.fixtureId), espnEventId: String(fixture.espnEventId),
          competitionId: String(row.competitionId), leagueId,
          expectedKickoffAt: asDate(fixture.kickoffAt)?.toISOString(), expectedCompletedAt: asDate(fixture.completedAt)?.toISOString(),
          attempt: Number(row.retryCount ?? 0) + 1,
        },
        scheduledFor: asDate(row.nextRetryAt) ?? now, priority: 45,
        jobKey: this.queue.jobKey(['POST_MATCH_YOUTUBE_RETRY', row.fixtureId, Number(row.retryCount ?? 0) + 1]),
      });
    }
  }

  /** Conservative retention: never remove a fixture referenced by Odds, Bets or Settlement. */
  private async cleanupExpiredFixtures(now: Date): Promise<void> {
    const database = this.connection.db;
    if (!database) return;
    const expired = await this.fixtureModel.find({
      retentionExpiresAt: { $lte: now, $type: 'date' },
      $or: [{ 'status.isFinal': true }, { 'status.state': 'COMPLETED' }],
    }).select('id espnEventId collectionState').sort({ retentionExpiresAt: 1 }).limit(RETENTION_BATCH_SIZE).lean().exec() as Array<Record<string, any>>;
    if (!expired.length) return;

    const collectionNames = (await database.listCollections({}, { nameOnly: true }).toArray()).map((row: any) => String(row.name));
    const referenceCollections = collectionNames.filter((name) => /(odds|settlement|bet|slip|prediction)/i.test(name));
    const removable: Array<Record<string, any>> = [];
    const retained: Array<Record<string, any>> = [];
    for (const fixture of expired) {
      let referenced = false;
      for (const name of referenceCollections) {
        try {
          const hit = await database.collection(name).findOne({
            $or: [
              { fixtureId: String(fixture.id) },
              { matchId: String(fixture.id) },
              { eventId: String(fixture.espnEventId) },
              { espnEventId: String(fixture.espnEventId) },
              { 'fixture.id': String(fixture.id) },
            ],
          }, { projection: { _id: 1 } });
          if (hit) { referenced = true; break; }
        } catch (error) {
          // An unreadable financial/settlement collection is a retention hold, not permission to delete.
          this.logger.warn(`Retention held fixture ${fixture.id}; could not inspect ${name}: ${this.errorMessage(error)}`);
          referenced = true;
          break;
        }
      }
      (referenced ? retained : removable).push(fixture);
    }

    if (retained.length) {
      await this.fixtureModel.bulkWrite(retained.map((fixture) => ({
        updateOne: {
          filter: { id: fixture.id },
          update: {
            $set: {
              retentionExpiresAt: new Date(now.getTime() + RETENTION_EXTENSION_MS),
              'collectionState.retention': { status: 'HELD_FOR_FINANCIAL_REFERENCE', lastCheckedAt: now, extensionDays: 30 },
            },
          },
        },
      })), { ordered: false });
    }

    if (!removable.length) return;
    const ids = removable.map((row) => String(row.id));
    const eventIds = removable.map((row) => String(row.espnEventId));
    const markerUnsets: Record<string, ''> = {};
    for (const id of ids) markerUnsets[`appliedRevisions.${fixtureRevisionMarker(id)}`] = '';
    const markerPaths = Object.keys(markerUnsets);
    const markerCleanupFilter = {
      $or: markerPaths.map((path) => ({ [path]: { $exists: true } })),
    };
    const aggregateCollections = [
      'sports_team_performance', 'sports_head_to_head', 'sports_team_forms',
      'sports_team_home_away_records', 'sports_team_scoring_records',
      'sports_team_statistics_aggregates', 'sports_competition_scoring_totals',
    ];
    await Promise.all([
      this.fixtureModel.deleteMany({ id: { $in: ids } }).exec(),
      this.intelligenceFixtureModel.deleteMany({ fixtureId: { $in: ids } }).exec(),
      database.collection('sports_match_summaries').deleteMany({ fixtureId: { $in: ids } }),
      database.collection('sports_match_facts').deleteMany({ fixtureId: { $in: ids } }),
      database.collection('sports_youtube_highlights').deleteMany({ fixtureId: { $in: ids } }),
      ...aggregateCollections.map((name) => database.collection(name).updateMany(markerCleanupFilter, { $unset: markerUnsets })),
    ]);
    this.logger.log(`Sports retention removed ${ids.length} expired unreferenced fixtures and associated Sports-only records (ESPN events=${eventIds.length}).`);
  }

  private async getLeagueSlugMap(): Promise<Map<string, string>> {
    const rows = await this.leagueModel.find({}).select('id slug').lean().exec() as Array<{ id?: string; slug?: string }>;
    return new Map(rows.filter((row) => row.id && row.slug).map((row) => [String(row.id), String(row.slug).toLowerCase()]));
  }

  private leagueFromEndpoint(endpoint: unknown): string | undefined {
    const match = String(endpoint ?? '').match(/\/leagues\/([^/?#]+)\/(?:scoreboard|summary)/i);
    return match?.[1]?.trim().toLowerCase();
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}



