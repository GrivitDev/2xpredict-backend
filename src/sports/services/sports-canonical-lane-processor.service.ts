import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { EspnV2Client } from '../providers/espn-v2.client';
import { EspnV2Normalizer } from '../providers/espn-v2.normalizer';
import { YoutubeService } from '../providers/youtube.service';
import { SportsProviderQuotaExceededError, SportsProviderRateLimitService } from './sports-provider-rate-limit.service';
import { SportsMatchFactsNormalizationService } from './sports-match-facts-normalization.service';
import { SportsLeague } from '../schemas/domain/league.schema';
import { SportsFixture } from '../schemas/domain/fixture.schema';
import { SportsMatchSummary } from '../schemas/domain/match-summary.schema';
import { SportsYoutubeHighlight } from '../schemas/domain/youtube-highlight.schema';
import { SportsCollectionLaneQueueService } from './sports-collection-lane-queue.service';
import type { SportsLeagueRecord, SportsLeagueSeasonRecord } from '../interfaces/sports-core.interface';
import type { SportsFixtureRecord } from '../interfaces/sports-domain.interface';
import type { SportsCollectionLaneJobRecord } from '../interfaces/sports-collection-lane.interface';
import { SportsCollectionLane } from '../interfaces/sports-collection-lane.interface';
import { extractScoreboardEvents, asRecord } from '../utils/sports-canonical-bootstrap.utils';
import { YOUTUBE_CONFIG } from '../config/youtube.config';
import { SPORTS_COLLECTION_LANES_CONFIG as CFG } from '../config/sports-collection-lanes.config';
import { SportsMatchIntelligenceService } from './sports-match-intelligence.service';

function asDate(value: unknown): Date | undefined {
  const date = value instanceof Date ? value : new Date(String(value ?? ''));
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Runs independent database queue writes with bounded concurrency. */
async function forEachConcurrent<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  if (!items.length) return;
  let nextIndex = 0;
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency)));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      await task(items[index]);
    }
  }));
}

@Injectable()
export class SportsCanonicalLaneProcessorService {
  private readonly logger = new Logger(SportsCanonicalLaneProcessorService.name);

  constructor(
    private readonly espn: EspnV2Client,
    private readonly normalizer: EspnV2Normalizer,
    private readonly factsNormalizer: SportsMatchFactsNormalizationService,
    private readonly youtube: YoutubeService,
    private readonly providerLimits: SportsProviderRateLimitService,
    private readonly laneQueue: SportsCollectionLaneQueueService,
    private readonly matchIntelligence: SportsMatchIntelligenceService,
    @InjectModel(SportsLeague.name) private readonly leagueModel: Model<any>,
    @InjectModel(SportsFixture.name) private readonly fixtureModel: Model<any>,
    @InjectModel(SportsMatchSummary.name) private readonly summaryModel: Model<any>,
    @InjectModel(SportsYoutubeHighlight.name) private readonly youtubeModel: Model<any>,
  ) {}

  async process(job: SportsCollectionLaneJobRecord): Promise<Record<string, unknown>> {
    const operation = job.scope.operation;
    switch (operation) {
      case 'LEAGUE_CATALOGUE':
        return this.collectLeagueCatalogue(job);
      case 'LEAGUE_DETAILS':
        return this.collectLeagueDetails(job);
      case 'FIXTURE_DATE_REFRESH':
      case 'POST_MATCH_FIXTURE_REFRESH':
        return this.collectDateScoreboard(job, false);
      case 'LIVE_SCOREBOARD_REFRESH':
        return this.collectDateScoreboard(job, true);
      case 'SUMMARY_REFRESH':
        return this.collectSummary(job);
      case 'YOUTUBE_HIGHLIGHT':
        return this.collectYoutubeHighlight(job);
      default:
        throw new Error(`Unsupported canonical Sports lane operation: ${operation}`);
    }
  }

  private async collectLeagueCatalogue(job: SportsCollectionLaneJobRecord): Promise<Record<string, unknown>> {
    const catalogue = await this.espn.getLeagueCatalogue();
    const items = Array.isArray(catalogue.items) ? catalogue.items : [];
    const ids = new Set<string>();
    for (const item of items) {
      const row = asRecord(item);
      const reference = asText(row?.$ref) ?? asText(row?.href) ?? asText(row?.ref);
      const fromReference = reference?.match(/\/leagues\/([^/?#]+)/i)?.[1];
      const direct = asText(row?.slug) ?? asText(row?.id);
      const id = (fromReference ?? direct)?.trim().toLowerCase();
      if (id) ids.add(id);
    }

    const weekKey = String(job.scope.attempt ?? Math.floor(Date.now() / (7 * 24 * 60 * 60_000)));
    let queuedDetails = 0;
    const discoveredLeagueIds = [...ids].sort();
    await forEachConcurrent(discoveredLeagueIds, 8, async (leagueId) => {
      const created = await this.laneQueue.enqueue({
        lane: SportsCollectionLane.LEAGUE_DISCOVERY,
        provider: 'ESPN',
        scope: { operation: 'LEAGUE_DETAILS', leagueId, attempt: Number(weekKey) },
        scheduledFor: new Date(),
        priority: 95,
        jobKey: this.laneQueue.jobKey(['LEAGUE_DETAILS', leagueId, weekKey]),
      });
      if (created) queuedDetails += 1;
    });
    return { catalogueItems: items.length, discoveredLeagueIds: ids.size, detailJobsCreated: queuedDetails };
  }

  private async collectLeagueDetails(job: SportsCollectionLaneJobRecord): Promise<Record<string, unknown>> {
    const leagueId = String(job.scope.leagueId ?? '').trim().toLowerCase();
    if (!leagueId) throw new Error('LEAGUE_DETAILS job is missing leagueId.');

    // The recurring collector needs only league details. The one-time
    // canonical bootstrap already inventories historical seasons; fetching
    // the complete season catalogue again for every weekly league refresh
    // duplicates provider traffic. ESPN league details expands its current
    // season reference, which is enough to refresh the active season snapshot.
    const raw = await this.espn.getLeagueDetails(leagueId);
    const normalized = this.normalizer.normalizeCompetition(raw, leagueId, new Date());
    const existing = await this.leagueModel.findOne({ id: normalized.id }).lean().exec() as SportsLeagueRecord | null;
    const seasons = new Map<string, SportsLeagueSeasonRecord>();
    for (const oldSeason of existing?.seasons ?? []) {
      if (oldSeason?.id) seasons.set(String(oldSeason.id), { ...oldSeason, isCurrent: false });
    }

    const source = asRecord(raw) ?? {};
    const embeddedCurrent = asRecord(source.season) ?? asRecord(source.currentSeason);
    const seasonRows = embeddedCurrent ? [embeddedCurrent] : [];

    for (const item of seasonRows) {
      const row = asRecord(item);
      if (!row) continue;
      const seasonYear = this.normalizer.readSeasonYear(row);
      const season = this.normalizer.normalizeSeason(
        row,
        normalized.id,
        Boolean(row.isCurrent) || Boolean(normalized.currentSeasonYear && seasonYear === normalized.currentSeasonYear),
        new Date(),
      );
      seasons.set(season.id, {
        id: season.id,
        espnId: season.espnId,
        year: season.year,
        displayName: season.displayName,
        shortDisplayName: season.shortDisplayName,
        startDate: season.startDate,
        endDate: season.endDate,
        isCurrent: season.isCurrent,
        rawPayload: season.rawPayload,
      });
    }

    const now = new Date();
    const allSeasons = [...seasons.values()].sort((a, b) => a.year - b.year);
    const isActive = allSeasons.some((season) => {
      const endDate = asDate(season.endDate);
      return Boolean(endDate && endDate.getTime() > now.getTime());
    });
    const league: SportsLeagueRecord = {
      id: normalized.id,
      espnId: normalized.espnId,
      slug: normalized.slug,
      name: normalized.name,
      displayName: normalized.displayName,
      abbreviation: normalized.abbreviation,
      type: normalized.type,
      region: normalized.region,
      country: normalized.country,
      logo: normalized.logo,
      isActive,
      seasons: allSeasons,
      rawPayload: normalized.rawPayload,
      source: normalized.source,
    };
    await this.leagueModel.updateOne(
      { id: league.id },
      { $set: league, $setOnInsert: { createdAt: new Date() } },
      { upsert: true, runValidators: true },
    ).exec();

    return {
      leagueId: league.slug,
      seasonCount: league.seasons.length,
      activeSeasonCount: league.seasons.filter((season) => { const endDate = asDate(season.endDate); return Boolean(endDate && endDate.getTime() > now.getTime()); }).length,
      isActive,
    };
  }


  private async collectDateScoreboard(job: SportsCollectionLaneJobRecord, live: boolean): Promise<Record<string, unknown>> {
    const leagueId = this.require(job.scope.leagueId, 'leagueId');
    const competitionId = this.require(job.scope.competitionId, 'competitionId');
    const calendarDate = this.require(job.scope.calendarDate, 'calendarDate');
    const response = live
      ? await this.espn.getDateScopedLiveScoreboard(leagueId, calendarDate)
      : await this.espn.getDailyScoreboard(leagueId, calendarDate);
    const result = await this.persistScoreboardEvents(response, leagueId, competitionId, calendarDate, live ? 'LIVE_SCOREBOARD' : 'DATE_SCOREBOARD');
    if (job.scope.operation === 'POST_MATCH_FIXTURE_REFRESH' && job.scope.fixtureId) {
      await this.fixtureModel.updateOne(
        { id: String(job.scope.fixtureId) },
        { $set: { 'collectionState.postMatchFixture': {
          status: 'COMPLETED', completedAt: new Date(), calendarDate,
          expectedCompletedAt: job.scope.expectedCompletedAt,
        } } },
      ).exec();
    }
    return result;
  }

  private async persistScoreboardEvents(
    response: Record<string, unknown>,
    leagueId: string,
    competitionId: string,
    calendarDate: string | undefined,
    sourceKind: string,
  ): Promise<Record<string, unknown>> {
    const league = await this.leagueModel.findOne({ id: competitionId }).lean().exec() as SportsLeagueRecord | null;
    const events = extractScoreboardEvents(response);
    const normalized: SportsFixtureRecord[] = [];
    const failures: string[] = [];
    for (const event of events) {
      try {
        const eventRecord = event as Record<string, unknown>;
        const seasonYear = this.readSeasonYear(eventRecord);
        const season = (league?.seasons ?? []).find((item) => Number(item.year) === seasonYear)
          ?? (league?.seasons ?? []).find((item) => item.isCurrent);
        const fixture = this.normalizer.normalizeFixture(eventRecord, {
          leagueId,
          competitionId,
          seasonId: season?.id,
          seasonYear: season?.year,
          collectedAt: new Date(),
        });
        normalized.push(fixture);
      } catch (error) {
        failures.push(`${String(event.id ?? 'unknown')}: ${this.errorMessage(error)}`);
      }
    }
    const saved = await this.saveCanonicalFixtures(normalized);
    if (failures.length) this.logger.warn(`${sourceKind} normalized ${normalized.length}/${events.length} events for ${leagueId}; failures=${failures.length}.`);
    return { leagueId, calendarDate: calendarDate ?? null, received: events.length, normalized: normalized.length, saved, failures: failures.slice(0, 20) };
  }

  /** Writes fixture snapshots, derives completion timestamps, and dispatches post-match work once. */
  private async saveCanonicalFixtures(items: SportsFixtureRecord[]): Promise<number> {
    if (!items.length) return 0;
    const ids = [...new Set(items.map((item) => item.id).filter(Boolean))];
    const competitionIds = [...new Set(items.map((item) => String(item.competitionId)).filter(Boolean))];
    const [previousRows, leagues] = await Promise.all([
      this.fixtureModel.find({ id: { $in: ids } })
        .select('id status completedAt kickoffAt competitors periodScores rawPayload source collectionState retentionExpiresAt retentionDurationMonths')
        .lean().exec() as Promise<Array<Record<string, any>>>,
      this.leagueModel.find({ id: { $in: competitionIds } }).select('id slug seasons isActive').lean().exec() as Promise<Array<Record<string, any>>>,
    ]);
    const previousById = new Map(previousRows.map((row) => [String(row.id), row]));
    const leagueById = new Map(leagues.map((row) => [String(row.id), row]));
    const now = new Date();
    const postMatchDispatch: Array<{ fixture: SportsFixtureRecord; leagueSlug: string; completedAt: Date }> = [];

    const operations = items.map((incoming) => {
      const previous = previousById.get(String(incoming.id));
      const previousFinal = previous?.status?.isFinal === true || previous?.status?.state === 'COMPLETED';
      const incomingFinal = incoming.status?.isFinal === true || incoming.status?.state === 'COMPLETED';
      const incomingKickoff = asDate(incoming.kickoffAt) ?? now;
      const previousKickoff = asDate(previous?.kickoffAt);
      const kickoffChanged = Boolean(previousKickoff && previousKickoff.getTime() !== incomingKickoff.getTime());
      let safeIncoming: SportsFixtureRecord = incoming;

      if (previousFinal && !incomingFinal) {
        safeIncoming = {
          ...incoming,
          status: previous.status as SportsFixtureRecord['status'],
          completedAt: asDate(previous.completedAt) ?? asDate(incoming.completedAt) ?? now,
          periodScores: (previous.periodScores?.length ? previous.periodScores : incoming.periodScores) as SportsFixtureRecord['periodScores'],
          rawPayload: (previous.rawPayload ?? incoming.rawPayload) as Record<string, unknown>,
          source: (previous.source ?? incoming.source) as SportsFixtureRecord['source'],
          competitors: incoming.competitors.map((competitor) => {
            const prior = (previous.competitors ?? []).find((item: Record<string, any>) => String(item.teamId) === String(competitor.teamId));
            if (!prior || prior.score === undefined || prior.score === null) return competitor;
            return { ...competitor, score: prior.score, ...(typeof prior.winner === 'boolean' ? { winner: prior.winner } : {}) };
          }) as SportsFixtureRecord['competitors'],
        };
      } else if (incomingFinal) {
        safeIncoming = { ...incoming, completedAt: asDate(previous?.completedAt) ?? asDate(incoming.completedAt) ?? now };
      }

      const league = leagueById.get(String(safeIncoming.competitionId));
      const season = (league?.seasons ?? []).find((item: any) => String(item.id) === String(safeIncoming.seasonId))
        ?? (league?.seasons ?? []).find((item: any) => Number(item.year) === Number(safeIncoming.seasonYear));
      const seasonEnd = asDate(season?.endDate);
      const retentionGraceMonths = CFG.fixtureRetentionGraceMonths;
      const retentionDurationMonths = seasonEnd
        ? Math.max(1, Math.ceil((seasonEnd.getTime() - incomingKickoff.getTime()) / (30.4375 * 24 * 60 * 60_000)) + retentionGraceMonths)
        : CFG.defaultFixtureRetentionMonths;
      const retentionExpiry = seasonEnd
        ? new Date(Date.UTC(seasonEnd.getUTCFullYear(), seasonEnd.getUTCMonth() + retentionGraceMonths, seasonEnd.getUTCDate(), 23, 59, 59, 999))
        : new Date(Date.UTC(incomingKickoff.getUTCFullYear(), incomingKickoff.getUTCMonth() + retentionDurationMonths, incomingKickoff.getUTCDate(), 23, 59, 59, 999));
      const oldCollectionState = (previous?.collectionState ?? {}) as Record<string, any>;
      const collectionState = { ...oldCollectionState };
      if (kickoffChanged || !previous) {
        collectionState.preMatchSummary = { status: 'PENDING', expectedKickoffAt: incomingKickoff, resetAt: now };
      }
      const leagueSlug = String(league?.slug ?? this.leagueFromFixture(safeIncoming) ?? '').trim().toLowerCase();
      if (incomingFinal && !previousFinal) {
        collectionState.postMatchSummary = { status: 'PENDING', expectedCompletedAt: safeIncoming.completedAt ?? now, detectedAt: now };
        collectionState.postMatchFixture = { status: 'PENDING', expectedCompletedAt: safeIncoming.completedAt ?? now, detectedAt: now };
        collectionState.preMatchSummary = { status: 'CANCELLED', reason: 'FIXTURE_COMPLETED', updatedAt: now };
      }

      const fields = {
        ...safeIncoming,
        completedAt: incomingFinal ? (asDate(safeIncoming.completedAt) ?? now) : safeIncoming.completedAt,
        retentionExpiresAt: previous?.retentionExpiresAt && new Date(previous.retentionExpiresAt).getTime() > retentionExpiry.getTime()
          ? previous.retentionExpiresAt
          : retentionExpiry,
        retentionDurationMonths,
        collectionState,
      } as Record<string, unknown>;
      delete fields.createdAt;
      delete fields.updatedAt;

      if (incomingFinal && !previousFinal && leagueSlug) {
        postMatchDispatch.push({
          fixture: { ...safeIncoming, completedAt: asDate(safeIncoming.completedAt) ?? now },
          leagueSlug,
          completedAt: asDate(safeIncoming.completedAt) ?? now,
        });
      }

      return {
        updateOne: {
          filter: { id: safeIncoming.id },
          update: { $set: fields, $setOnInsert: { createdAt: safeIncoming.createdAt ?? now } },
          upsert: true,
        },
      };
    });

    const result = await this.fixtureModel.bulkWrite(operations, { ordered: false });

    // Enqueue post-match fixture and Summary refreshes only on the final-state
    // transition. The scheduler's narrow recovery scan owns missed dispatches.
    const supportedYoutube = new Set<string>(YOUTUBE_CONFIG.supportedCompetitionSlugs);
    for (const item of postMatchDispatch) {
      if (!item.leagueSlug) continue;
      const fixture = item.fixture;
      const kickoffAt = asDate(fixture.kickoffAt) ?? now;
      const dueAt = new Date(item.completedAt.getTime() + CFG.postMatchDelayMs);
      const scope = {
        operation: 'SUMMARY_REFRESH',
        fixtureId: String(fixture.id),
        espnEventId: String(fixture.espnEventId),
        competitionId: String(fixture.competitionId),
        leagueId: item.leagueSlug,
        calendarDate: kickoffAt.toISOString().slice(0, 10),
        expectedKickoffAt: kickoffAt.toISOString(),
        expectedCompletedAt: item.completedAt.toISOString(),
        seasonId: fixture.seasonId ? String(fixture.seasonId) : undefined,
        seasonYear: fixture.seasonYear,
      };
      const fixtureQueueState = await this.laneQueue.ensureQueued({
        lane: SportsCollectionLane.POST_MATCH_FIXTURES,
        provider: 'ESPN',
        lifecycle: 'POST_MATCH',
        scope: { ...scope, operation: 'POST_MATCH_FIXTURE_REFRESH' },
        scheduledFor: dueAt,
        priority: 92,
        jobKey: this.laneQueue.jobKey(['POST_MATCH_FIXTURE_REFRESH', fixture.id, kickoffAt.toISOString()]),
      });
      const summaryQueueState = await this.laneQueue.ensureQueued({
        lane: SportsCollectionLane.POST_MATCH_SUMMARY,
        provider: 'ESPN',
        lifecycle: 'POST_MATCH',
        scope,
        scheduledFor: dueAt,
        priority: 90,
        jobKey: this.laneQueue.jobKey(['POST_MATCH_SUMMARY', fixture.id, item.completedAt.toISOString()]),
      });
      if (supportedYoutube.has(item.leagueSlug.toLowerCase())) {
        await this.laneQueue.enqueue({
          lane: SportsCollectionLane.POST_MATCH_YOUTUBE,
          provider: 'YOUTUBE',
          lifecycle: 'POST_MATCH',
          scope: { ...scope, operation: 'YOUTUBE_HIGHLIGHT' },
          scheduledFor: dueAt,
          priority: 50,
          jobKey: this.laneQueue.jobKey(['POST_MATCH_YOUTUBE', fixture.id, item.completedAt.toISOString()]),
        });
      }
      await this.fixtureModel.updateOne({ id: fixture.id }, {
        $set: {
          'collectionState.postMatchSummary': {
            status: summaryQueueState, expectedCompletedAt: item.completedAt,
            ...(summaryQueueState === 'QUEUED' ? { queuedAt: now } : { completedAt: now }),
          },
          'collectionState.postMatchFixture': {
            status: fixtureQueueState, expectedCompletedAt: item.completedAt,
            ...(fixtureQueueState === 'QUEUED' ? { queuedAt: now } : { completedAt: now }),
          },
        },
      }).exec();
    }

    return Number(result.upsertedCount ?? 0) + Number(result.modifiedCount ?? 0);
  }

  /** Persists the complete raw Summary separately from its canonical normalized facts. */
  private async collectSummary(job: SportsCollectionLaneJobRecord): Promise<Record<string, unknown>> {
    const fixtureId = this.require(job.scope.fixtureId, 'fixtureId');
    const fixture = await this.fixtureModel.findOne({ id: fixtureId }).lean().exec() as SportsFixtureRecord | null;
    if (!fixture) throw new Error(`Canonical fixture ${fixtureId} was not found.`);

    const actualKickoff = asDate(fixture.kickoffAt);
    const expectedKickoff = asDate(job.scope.expectedKickoffAt);
    if (expectedKickoff && actualKickoff && expectedKickoff.getTime() !== actualKickoff.getTime()) {
      return { fixtureId, skipped: 'STALE_KICKOFF_GENERATION' };
    }
    if (job.lifecycle === 'PRE_MATCH' && actualKickoff && actualKickoff.getTime() <= Date.now()) {
      return { fixtureId, skipped: 'PRE_MATCH_WINDOW_CLOSED' };
    }
    if (job.lifecycle === 'POST_MATCH') {
      const final = fixture.status?.isFinal === true || fixture.status?.state === 'COMPLETED';
      if (!final && job.scope.postKickoffFallback !== true) {
        return { fixtureId, skipped: 'MATCH_NOT_CONFIRMED_FINAL' };
      }
      const actualCompleted = asDate(fixture.completedAt);
      const expectedCompleted = asDate(job.scope.expectedCompletedAt);
      if (expectedCompleted && actualCompleted && expectedCompleted.getTime() !== actualCompleted.getTime()) {
        return { fixtureId, skipped: 'STALE_COMPLETION_GENERATION' };
      }
    }
    const league = await this.leagueModel.findOne({ id: fixture.competitionId }).lean().exec() as SportsLeagueRecord | null;
    const leagueSlug = asText(job.scope.leagueId) ?? asText(league?.slug) ?? this.leagueFromFixture(fixture);
    if (!leagueSlug) throw new Error(`No ESPN league slug is available for fixture ${fixtureId}.`);

    const rawPayload = await this.espn.getMatchSummary(leagueSlug, fixture.espnEventId);
    if (!rawPayload || Object.keys(rawPayload).length === 0) throw new Error(`ESPN returned an empty Summary payload for fixture ${fixtureId}.`);
    const serialized = JSON.stringify(rawPayload);
    if (serialized.length * 2 > 15 * 1024 * 1024) throw new Error(`ESPN Summary for ${fixtureId} exceeds the 15 MB persistence safety limit.`);
    const payloadHash = createHash('sha256').update(serialized).digest('hex');
    const now = new Date();
    const existing = await this.summaryModel.findOne({ fixtureId }).select('payloadHash revision firstCollectedAt').lean().exec() as Record<string, any> | null;
    const changed = existing?.payloadHash !== payloadHash;
    const revision = existing ? Math.max(1, Number(existing.revision ?? 1) + (changed ? 1 : 0)) : 1;
    const endpoint = `/leagues/${leagueSlug}/summary?event=${fixture.espnEventId}`;
    const sourcePayload = rawPayload as Record<string, unknown>;

    await this.summaryModel.updateOne(
      { fixtureId },
      {
        $set: {
          espnEventId: fixture.espnEventId,
          competitionId: fixture.competitionId,
          seasonId: fixture.seasonId,
          seasonYear: fixture.seasonYear,
          provider: 'ESPN',
          endpoint,
          rawPayload: sourcePayload,
          payloadHash,
          revision,
          payloadSizeBytes: Buffer.byteLength(serialized, 'utf8'),
          lastCollectedAt: now,
        },
        $setOnInsert: { fixtureId, firstCollectedAt: now },
      },
      { upsert: true, runValidators: true },
    ).exec();

    const normalized = this.factsNormalizer.normalize({
      fixtureId,
      espnEventId: fixture.espnEventId,
      competitionId: fixture.competitionId,
      seasonId: fixture.seasonId,
      seasonYear: fixture.seasonYear,
      endpoint,
      sourcePayloadHash: payloadHash,
      sourceRevision: revision,
      sourceCollectedAt: now,
      rawPayload: sourcePayload,
      fixture,
    });
    const normalizationResult = await this.factsNormalizer.persistNormalized(normalized);
    const finalFixture = fixture.status?.isFinal === true || fixture.status?.state === 'COMPLETED';
    const matchIntelligence = finalFixture
      ? await this.matchIntelligence.rebuildForFixture(fixtureId)
      : { skipped: 'PRE_MATCH_SUMMARY_DOES_NOT_UPDATE_TEAM_HISTORY' };
    const collectionPath = finalFixture || job.lifecycle === 'POST_MATCH'
      ? 'collectionState.postMatchSummary'
      : 'collectionState.preMatchSummary';
    await this.fixtureModel.updateOne(
      { id: fixtureId },
      { $set: { [collectionPath]: {
        status: 'COMPLETED', completedAt: now, summaryRevision: revision,
        payloadHash, normalizationRevision: normalizationResult.revision,
      } } },
    ).exec();

    return {
      fixtureId,
      revision,
      changed,
      payloadHash,
      normalizedSections: Object.keys(normalized.sectionStatus ?? {}),
      matchIntelligence,
    };
  }

  private async collectYoutubeHighlight(job: SportsCollectionLaneJobRecord): Promise<Record<string, unknown>> {
    const fixtureId = this.require(job.scope.fixtureId, 'fixtureId');
    if (!this.youtube.isEnabled()) throw new Error('YouTube highlight collection is disabled because YOUTUBE_DATA_API_KEY is not configured.');
    const remaining = await this.providerLimits.getRemainingDailyRequests('youtube');
    if (remaining !== null && remaining <= 0) throw new SportsProviderQuotaExceededError('youtube', 'daily');

    const fixture = await this.fixtureModel.findOne({ id: fixtureId }).lean().exec() as SportsFixtureRecord | null;
    if (!fixture) throw new Error(`Canonical fixture ${fixtureId} was not found for YouTube search.`);
    if (!(fixture.status?.isFinal || fixture.status?.state === 'COMPLETED')) throw new Error(`Fixture ${fixtureId} is not confirmed complete; refusing pre-match YouTube search.`);
    const actualCompleted = asDate(fixture.completedAt);
    const expectedCompleted = asDate(job.scope.expectedCompletedAt);
    if (expectedCompleted && actualCompleted && expectedCompleted.getTime() !== actualCompleted.getTime()) {
      return { fixtureId, skipped: 'STALE_COMPLETION_GENERATION' };
    }
    const league = await this.leagueModel.findOne({ id: fixture.competitionId }).lean().exec() as SportsLeagueRecord | null;
    const home = fixture.competitors.find((item) => item.homeAway === 'HOME');
    const away = fixture.competitors.find((item) => item.homeAway === 'AWAY');
    const homeName = asText(home?.teamIdentity?.displayName) ?? asText(home?.teamIdentity?.name) ?? asText(home?.teamIdentity?.shortName);
    const awayName = asText(away?.teamIdentity?.displayName) ?? asText(away?.teamIdentity?.name) ?? asText(away?.teamIdentity?.shortName);
    if (!homeName || !awayName) throw new Error(`Fixture ${fixtureId} is missing embedded home/away team names; no team catalogue fallback is permitted.`);

    const existing = await this.youtubeModel.findOne({ fixtureId }).lean().exec() as Record<string, any> | null;
    if (existing?.status === 'FOUND' && existing.videoId) return { fixtureId, outcome: 'ALREADY_FOUND' };

    const result = await this.youtube.findHighlightWithDiagnostics(
      homeName,
      awayName,
      new Date(fixture.kickoffAt),
      undefined,
      league?.displayName ?? league?.name,
    );
    const video = result.video;
    const retryCount = Math.max(0, Number(existing?.retryCount ?? 0)) + 1;
    const maximumAttempts = YOUTUBE_CONFIG.searchWorkflow.maximumRequestsPerFixture;
    const found = Boolean(video?.videoId);
    const nextRetryAt = !found && retryCount < maximumAttempts
      ? new Date(Date.now() + 24 * 60 * 60_000)
      : undefined;

    await this.youtubeModel.updateOne(
      { fixtureId },
      {
        $set: {
          competitionId: fixture.competitionId,
          homeTeam: homeName,
          awayTeam: awayName,
          status: found ? 'FOUND' : (nextRetryAt ? 'RETRY' : 'FAILED'),
          retryCount,
          searchedAt: new Date(),
          nextRetryAt: nextRetryAt ?? null,
          ...(found ? {
            videoId: video!.videoId,
            videoUrl: video!.videoUrl,
            title: video!.title,
            channelId: video!.channelId,
            channelTitle: video!.channelTitle,
            publishedAt: video!.publishedAt ? new Date(video!.publishedAt) : undefined,
            thumbnailUrl: video!.thumbnailUrl,
            error: null,
          } : {
            error: nextRetryAt
              ? `No qualifying YouTube highlight found; retry ${retryCount + 1} of ${maximumAttempts} is scheduled.`
              : `No qualifying YouTube highlight found after ${maximumAttempts} searches.`,
          }),
          lastSearchDiagnostics: result.diagnostics,
        },
        $setOnInsert: { fixtureId },
      },
      { upsert: true, runValidators: true },
    ).exec();

    // The full diagnostics remain available. A compact attempt history is capped
    // to four records so quota-paused retry state cannot grow without bound.
    await this.youtubeModel.updateOne(
      { fixtureId },
      { $push: { searchDiagnostics: { $each: [result.diagnostics], $slice: -maximumAttempts } } },
    ).exec();
    return { fixtureId, outcome: found ? 'FOUND' : (nextRetryAt ? 'RETRY_SCHEDULED' : 'NOT_FOUND'), retryCount };
  }

  private readSeasonYear(event: Record<string, unknown>): number | undefined {
    const competition = Array.isArray(event.competitions) ? asRecord(event.competitions[0]) : asRecord(event.competition);
    const season = asRecord(event.season) ?? asRecord(competition?.season);
    const value = Number(season?.year ?? season?.seasonYear);
    return Number.isFinite(value) && value > 1800 && value < 3000 ? value : undefined;
  }

  private leagueFromFixture(fixture: SportsFixtureRecord): string | undefined {
    const match = String(fixture.source?.endpoint ?? '').match(/\/leagues\/([^/?#]+)\/(?:scoreboard|summary)/i);
    return match?.[1]?.toLowerCase();
  }

  private require(value: unknown, label: string): string {
    const text = String(value ?? '').trim();
    if (!text) throw new Error(`Sports lane job is missing ${label}.`);
    return text;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}




