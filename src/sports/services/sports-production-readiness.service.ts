import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';

import {
  buildSportsReadinessSummary,
  calculateCoveragePercentage,
  SPORTS_CANONICAL_LANES,
  SPORTS_PRODUCTION_OPERATING_CONTRACT,
  type SportsReadinessCheck,
} from '../utils/sports-production-readiness.utils';

const COLLECTIONS = {
  leagues: 'sports_leagues',
  fixtures: 'sports_fixtures',
  summaries: 'sports_match_summaries',
  facts: 'sports_match_facts',
  teamPerformance: 'sports_team_performance',
  headToHead: 'sports_head_to_head',
  teamForms: 'sports_team_forms',
  teamHomeAway: 'sports_team_home_away_records',
  teamScoring: 'sports_team_scoring_records',
  teamStatistics: 'sports_team_statistics_aggregates',
  competitionScoring: 'sports_competition_scoring_totals',
  intelligenceFixtures: 'sports_match_intelligence_fixtures',
  laneJobs: 'sports_collection_lane_jobs',
  bootstrapStates: 'sports_canonical_bootstrap_states',
  intelligenceStates: 'sports_match_intelligence_states',
  youtube: 'sports_youtube_highlights',
  providerRateLimits: 'sports_provider_rate_limits',
} as const;

const BOOTSTRAP_STATE_KEY = 'sports-canonical-bootstrap-v1';
const INTELLIGENCE_STATE_KEY = 'sports-match-intelligence-v1';
const COMPLETED_FIXTURE_FILTER = {
  $or: [
    { 'status.isFinal': true },
    { 'status.state': 'COMPLETED' },
  ],
};

interface LaneStatusCount {
  _id: { lane: string; status: string };
  count: number;
}

interface TeamCoverageResult {
  _id?: null;
  distinctTeams?: number;
  teamsWithoutProfile?: number;
}

interface SummaryCoverageResult {
  _id?: null;
  completedFixtures?: number;
  fixturesWithSummary?: number;
  fixturesWithNormalizedSummary?: number;
}

interface StatisticCoverageResult {
  _id: string;
  aggregateDocuments: number;
  observedSamples: number;
  averageSamplesPerAggregate: number;
  averageCoveragePercentage?: number | null;
}

interface YoutubeQuotaState {
  dailyRequests?: number;
  dailyPeriod?: string;
  quotaBlockedUntil?: Date | string | null;
}

@Injectable()
export class SportsProductionReadinessService {
  private readonly logger = new Logger(SportsProductionReadinessService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
  ) {}

  /**
   * Read-only, operator-triggered verification. This method deliberately does
   * not call ESPN or YouTube and does not enqueue, mutate, or retry collection jobs.
   */
  async getReport(): Promise<Record<string, unknown>> {
    const database = this.connection.db;
    if (!database) {
      throw new ServiceUnavailableException('The default MongoDB connection is not ready.');
    }

    const now = new Date();
    const collectionNames = new Set<string>(
      (await database.listCollections({}, { nameOnly: true }).toArray()).map((item: { name: string }) => String(item.name)),
    );
    const missingCollections = Object.values(COLLECTIONS).filter((name) => !collectionNames.has(name));

    const safeCount = async (collectionName: string, filter: Record<string, unknown> = {}): Promise<number> => {
      if (!collectionNames.has(collectionName)) return 0;
      return database.collection(collectionName).countDocuments(filter as any);
    };

    const [
      activeLeagues,
      fixtureCount,
      upcomingFixtures,
      completedFixtures,
      summaries,
      normalizedSummaries,
      rawSummaries,
      summariesWithLegacyNormalizedFacts,
      summariesWithNews,
      pendingPostMatchSummaries,
      completedWithoutRetention,
      teamProfiles,
      globalHeadToHeadPairs,
      competitionHeadToHeadPairs,
      teamFormAggregates,
      teamHomeAwayAggregates,
      teamScoringAggregates,
      teamStatisticsAggregates,
      competitionScoringAggregates,
      intelligenceFixtureLedger,
      youtubeHighlights,
      failedJobs,
      overdueJobs,
      staleLeases,
      laneRows,
      bootstrap,
      intelligence,
      summaryCoverageRows,
      teamCoverageRows,
      statisticCoverageRows,
      requiredIndexReport,
      youtubeQuotaState,
    ] = await Promise.all([
      safeCount(COLLECTIONS.leagues, { isActive: true }),
      safeCount(COLLECTIONS.fixtures),
      safeCount(COLLECTIONS.fixtures, {
        kickoffAt: { $gte: now },
        'status.state': { $nin: ['COMPLETED', 'CANCELLED', 'ABANDONED'] },
        'status.isFinal': { $ne: true },
      }),
      safeCount(COLLECTIONS.fixtures, COMPLETED_FIXTURE_FILTER),
      safeCount(COLLECTIONS.summaries),
      safeCount(COLLECTIONS.facts, { normalizationHash: { $exists: true, $ne: null } }),
      safeCount(COLLECTIONS.summaries, { rawPayload: { $exists: true, $ne: null } }),
      safeCount(COLLECTIONS.summaries, {
        $or: [
          { normalizedFacts: { $exists: true } },
          { normalization: { $exists: true } },
        ],
      }),
      safeCount(COLLECTIONS.summaries, { 'rawPayload.news.articles.0': { $exists: true } }),
      safeCount(COLLECTIONS.fixtures, {
        ...COMPLETED_FIXTURE_FILTER,
        'collectionState.postMatchSummary.status': { $nin: ['COMPLETED', 'UNAVAILABLE'] },
      }),
      safeCount(COLLECTIONS.fixtures, {
        $and: [
          COMPLETED_FIXTURE_FILTER,
          { $or: [
            { retentionExpiresAt: { $exists: false } },
            { retentionExpiresAt: null },
          ] },
        ],
      }),
      safeCount(COLLECTIONS.teamPerformance),
      safeCount(COLLECTIONS.headToHead, { id: /^h2h:global:/ }),
      safeCount(COLLECTIONS.headToHead, { id: /^h2h:competition:/ }),
      safeCount(COLLECTIONS.teamForms),
      safeCount(COLLECTIONS.teamHomeAway),
      safeCount(COLLECTIONS.teamScoring),
      safeCount(COLLECTIONS.teamStatistics),
      safeCount(COLLECTIONS.competitionScoring),
      safeCount(COLLECTIONS.intelligenceFixtures, { status: 'APPLIED' }),
      safeCount(COLLECTIONS.youtube),
      safeCount(COLLECTIONS.laneJobs, { status: 'FAILED' }),
      safeCount(COLLECTIONS.laneJobs, {
        status: 'PENDING',
        scheduledFor: { $lte: new Date(now.getTime() - 15 * 60_000) },
      }),
      safeCount(COLLECTIONS.laneJobs, {
        status: 'PROCESSING',
        leaseExpiresAt: { $lte: now },
      }),
      this.getLaneCounts(database, collectionNames),
      this.getBootstrapState(database, collectionNames),
      this.getIntelligenceState(database, collectionNames),
      this.getSummaryCoverage(database, collectionNames),
      this.getTeamCoverage(database, collectionNames),
      this.getStatisticCoverage(database, collectionNames),
      this.getRequiredIndexReport(database, collectionNames),
      this.getYoutubeQuotaState(database, collectionNames),
    ]);

    const summaryCoverage = summaryCoverageRows[0] ?? {
      completedFixtures: completedFixtures,
      fixturesWithSummary: 0,
      fixturesWithNormalizedSummary: 0,
    };
    const teamCoverage = teamCoverageRows[0] ?? {
      distinctTeams: 0,
      teamsWithoutProfile: 0,
    };

    const laneCounts = new Map<string, Record<string, number>>();
    for (const lane of SPORTS_CANONICAL_LANES) {
      laneCounts.set(lane, { PENDING: 0, PROCESSING: 0, COMPLETED: 0, FAILED: 0 });
    }
    for (const row of laneRows) {
      if (!laneCounts.has(row._id.lane)) continue;
      const value = laneCounts.get(row._id.lane)!;
      value[row._id.status] = Number(row.count ?? 0);
    }

    const summaryPercent = calculateCoveragePercentage(
      Number(summaryCoverage.fixturesWithNormalizedSummary ?? 0),
      Number(summaryCoverage.completedFixtures ?? completedFixtures),
    );
    const teamProfileCoverage = calculateCoveragePercentage(
      Math.max(0, Number(teamCoverage.distinctTeams ?? 0) - Number(teamCoverage.teamsWithoutProfile ?? 0)),
      Number(teamCoverage.distinctTeams ?? 0),
    );

    const checks: SportsReadinessCheck[] = [];
    const add = (check: SportsReadinessCheck): void => { checks.push(check); };

    add({
      key: 'mongodb_connection',
      label: 'MongoDB connection',
      status: 'PASS',
      severity: 'BLOCKING',
      message: 'The default MongoDB connection is available.',
      details: { readyState: this.connection.readyState },
    });

    const bootstrapReady = bootstrap?.status === 'COMPLETED'
      && bootstrap?.validation?.passed === true
      && ['READY', 'READY_WITH_CLASSIFIED_SUMMARY_GAPS'].includes(String(bootstrap?.validation?.readiness ?? ''));
    add({
      key: 'canonical_bootstrap',
      label: 'Canonical Sports bootstrap',
      status: bootstrapReady ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: bootstrapReady
        ? 'The canonical Sports bootstrap passed its persisted validation gate.'
        : 'The canonical Sports bootstrap is missing, incomplete, or has not passed validation.',
      details: {
        status: bootstrap?.status ?? 'NOT_FOUND',
        validation: bootstrap?.validation ?? null,
      },
    });

    const intelligenceReady = intelligence?.status === 'COMPLETED' && intelligence?.phase === 'COMPLETE';
    add({
      key: 'match_intelligence_rebuild',
      label: 'Team performance and head-to-head rebuild',
      status: intelligenceReady ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: intelligenceReady
        ? 'The historical team-performance and global head-to-head rebuild is complete.'
        : 'The historical match-intelligence rebuild has not completed successfully.',
      details: {
        status: intelligence?.status ?? 'NOT_STARTED',
        phase: intelligence?.phase ?? null,
        lastError: intelligence?.lastError ?? null,
        pendingFixtureUpdates: Array.isArray(intelligence?.pendingFixtureIds)
          ? intelligence.pendingFixtureIds.length
          : 0,
      },
    });

    const bootstrapMode = process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE?.toLowerCase() === 'true';
    const lanesEnabled = process.env.SPORTS_CANONICAL_LANES_ENABLED?.toLowerCase() === 'true';
    add({
      key: 'canonical_lane_activation',
      label: 'Canonical lane activation',
      status: lanesEnabled && !bootstrapMode ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: lanesEnabled && !bootstrapMode
        ? 'Canonical collection lanes are enabled and bootstrap mode is disabled.'
        : 'Set SPORTS_CANONICAL_BOOTSTRAP_MODE=false and SPORTS_CANONICAL_LANES_ENABLED=true after bootstrap validation.',
      details: { bootstrapMode, lanesEnabled },
    });

    add({
      key: 'domain_collections',
      label: 'Canonical domain collections',
      status: missingCollections.length === 0 ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: missingCollections.length === 0
        ? 'All canonical and operational Sports collections exist.'
        : 'One or more expected Sports collections are missing.',
      details: { expected: Object.values(COLLECTIONS), missing: missingCollections },
    });

    add({
      key: 'fixture_inventory',
      label: 'Fixture inventory',
      status: fixtureCount > 0 && activeLeagues > 0 ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: fixtureCount > 0 && activeLeagues > 0
        ? 'Active leagues and canonical fixtures are present.'
        : 'No usable league or fixture inventory was found.',
      details: { activeLeagues, fixtureCount, upcomingFixtures, completedFixtures },
    });

    const missingProfiles = Number(teamCoverage.teamsWithoutProfile ?? 0);
    const distinctTeams = Number(teamCoverage.distinctTeams ?? 0);
    add({
      key: 'team_profile_coverage',
      label: 'Team performance profile coverage',
      status: distinctTeams > 0 && missingProfiles === 0 ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: distinctTeams > 0 && missingProfiles === 0
        ? 'Every distinct fixture team has a reusable performance profile.'
        : 'At least one fixture team has no performance profile, or no fixture team IDs were found.',
      details: {
        distinctTeams,
        teamProfiles,
        teamsWithoutProfile: missingProfiles,
        coveragePercentage: teamProfileCoverage,
      },
    });

    add({
      key: 'raw_summary_preservation',
      label: 'Original ESPN Summary payload preservation',
      status: summaries === rawSummaries ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: summaries === rawSummaries
        ? 'Every stored Summary record retains its complete raw ESPN payload.'
        : 'At least one Summary record is missing its raw ESPN payload.',
      details: { summaries, rawSummaries, missingRawPayloads: Math.max(0, summaries - rawSummaries) },
    });

    add({
      key: 'single_normalized_facts_store',
      label: 'Single canonical normalized Summary storage',
      status: summariesWithLegacyNormalizedFacts === 0 ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: summariesWithLegacyNormalizedFacts === 0
        ? 'SportsMatchSummary stores raw ESPN payloads only; SportsMatchFacts is the sole normalized facts collection.'
        : 'Legacy normalizedFacts or normalization fields remain in SportsMatchSummary and must be removed without deleting raw payloads.',
      details: { summariesWithLegacyNormalizedFacts },
    });

    add({
      key: 'summary_news_availability',
      label: 'News embedded in Summary payloads',
      status: summariesWithNews > 0 ? 'PASS' : 'INFO',
      severity: 'INFO',
      message: summariesWithNews > 0
        ? 'News articles are present inside stored Summary payloads; no separate news endpoint is required for those articles.'
        : 'No Summary.news.articles entries were found in the currently stored Summary payloads. This is informational, not a collection failure.',
      details: { summariesWithNews },
    });

    const completedWithSummary = Number(summaryCoverage.fixturesWithNormalizedSummary ?? 0);
    const summaryGap = completedFixtures > completedWithSummary;
    add({
      key: 'completed_summary_coverage',
      label: 'Completed fixture Summary coverage',
      status: completedFixtures === 0 || completedWithSummary > 0
        ? (summaryGap ? 'WARN' : 'PASS')
        : 'FAIL',
      severity: completedFixtures > 0 && completedWithSummary === 0 ? 'BLOCKING' : 'WARNING',
      message: completedFixtures === 0
        ? 'No completed fixtures exist yet; Summary coverage will be assessed when results arrive.'
        : summaryGap
          ? 'Some completed fixtures do not yet have normalized Summary facts; inspect classified bootstrap gaps.'
          : 'Every completed fixture has normalized Summary facts.',
      details: {
        summaries,
        normalizedSummaries,
        completedFixtures,
        completedFixturesWithNormalizedSummary: completedWithSummary,
        coveragePercentage: summaryPercent,
      },
    });

    add({
      key: 'post_match_summary_dispatch',
      label: 'Completed fixture Summary dispatch',
      status: pendingPostMatchSummaries === 0 ? 'PASS' : 'WARN',
      severity: 'WARNING',
      message: pendingPostMatchSummaries === 0
        ? 'Every completed fixture has a terminal post-match Summary collection state.'
        : 'Some completed fixtures still have pending, missing, or retryable post-match Summary collection state.',
      details: { pendingPostMatchSummaries },
    });

    add({
      key: 'fixture_retention_schedule',
      label: 'Completed fixture retention schedule',
      status: completedWithoutRetention === 0 ? 'PASS' : 'WARN',
      severity: 'WARNING',
      message: completedWithoutRetention === 0
        ? 'Every completed fixture has a persisted retention expiry.'
        : 'Some completed fixtures do not have a persisted retention expiry.',
      details: { completedWithoutRetention },
    });

    add({
      key: 'head_to_head',
      label: 'Global and competition-scoped head-to-head records',
      status: completedFixtures === 0 || (globalHeadToHeadPairs > 0 && competitionHeadToHeadPairs > 0) ? 'PASS' : 'WARN',
      severity: 'WARNING',
      message: globalHeadToHeadPairs > 0 && competitionHeadToHeadPairs > 0
        ? 'Global and competition-scoped H2H projections are available where matchups have completed.'
        : 'Global or competition-scoped H2H projections are missing for the current completed fixture inventory.',
      details: { globalHeadToHeadPairs, competitionHeadToHeadPairs },
    });

    const derivedAggregateCounts = {
      teamForms: teamFormAggregates,
      teamHomeAway: teamHomeAwayAggregates,
      teamScoring: teamScoringAggregates,
      teamStatistics: teamStatisticsAggregates,
      competitionScoring: competitionScoringAggregates,
      appliedFixtureContributions: intelligenceFixtureLedger,
    };
    const aggregateCollectionsPopulated = completedFixtures === 0 || (
      teamFormAggregates > 0 && teamHomeAwayAggregates > 0 && teamScoringAggregates > 0
      && teamStatisticsAggregates > 0 && competitionScoringAggregates > 0
    );
    add({
      key: 'statistical_aggregate_population',
      label: 'Team and competition statistical aggregates',
      status: aggregateCollectionsPopulated ? 'PASS' : 'WARN',
      severity: 'WARNING',
      message: aggregateCollectionsPopulated
        ? 'Team form, home/away, scoring, statistical, and competition scoring aggregates are populated.'
        : 'One or more statistical aggregate collections are empty; verify Summary facts and the incremental intelligence baseline.',
      details: derivedAggregateCounts,
    });

    const requestedMarketStats = [
      'cornersFor', 'totalShots', 'shotsOnTarget', 'yellowCards', 'redCards',
      'foulsCommitted', 'offsides', 'saves', 'possession', 'totalPasses',
      'totalCrosses', 'tackles', 'interceptions', 'clearances', 'blockedShots',
    ];
    const statisticCoverage = Object.fromEntries(requestedMarketStats.map((key) => {
      const row = statisticCoverageRows.find((item) => item._id === key);
      return [key, row ? {
        aggregateDocuments: row.aggregateDocuments,
        observedSamples: row.observedSamples,
        averageSamplesPerAggregate: Number(row.averageSamplesPerAggregate ?? 0),
        averageCoveragePercentage: row.averageCoveragePercentage === null || row.averageCoveragePercentage === undefined
          ? null : Number(row.averageCoveragePercentage),
      } : { aggregateDocuments: 0, observedSamples: 0, averageSamplesPerAggregate: 0, averageCoveragePercentage: null }];
    }));
    const observedStatisticCount = Object.values(statisticCoverage).filter((item: any) => item.observedSamples > 0).length;
    add({
      key: 'per_statistic_market_coverage',
      label: 'Per-statistic market data coverage',
      status: observedStatisticCount > 0 ? 'INFO' : (completedFixtures === 0 ? 'INFO' : 'WARN'),
      severity: 'INFO',
      message: observedStatisticCount > 0
        ? 'Per-statistic sample coverage is available; markets should apply their own minimum sample and data-quality thresholds.'
        : 'No supported market-statistic samples were found in the statistical aggregates yet.',
      details: { observedStatistics: observedStatisticCount, requestedStatistics: requestedMarketStats.length, statistics: statisticCoverage },
    });

    const missingIndexes = requiredIndexReport.filter((item) => !item.present);
    add({
      key: 'required_indexes',
      label: 'Production database indexes',
      status: missingIndexes.length === 0 ? 'PASS' : 'FAIL',
      severity: 'BLOCKING',
      message: missingIndexes.length === 0
        ? 'All Stage 5 production indexes are present.'
        : 'Required indexes are missing. Run the non-destructive Stage 5 index migration and validate again.',
      details: { indexes: requiredIndexReport, missing: missingIndexes },
    });

    add({
      key: 'collection_queue_health',
      label: 'Collection lane queue health',
      status: failedJobs === 0 && overdueJobs === 0 && staleLeases === 0 ? 'PASS' : 'WARN',
      severity: 'WARNING',
      message: failedJobs === 0 && overdueJobs === 0 && staleLeases === 0
        ? 'No failed, overdue, or expired-lease lane jobs were found.'
        : 'The lane queue contains failures, overdue work, or expired processing leases.',
      details: { failedJobs, overdueJobs, staleLeases },
    });

    const youtubeDailyLimit = SPORTS_PRODUCTION_OPERATING_CONTRACT.youtubeDailySearchLimit;
    const quotaDateParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const quotaDatePart = (type: string): string =>
      quotaDateParts.find((part) => part.type === type)?.value ?? '';
    const todayInYoutubeQuotaZone = `${quotaDatePart('year')}-${quotaDatePart('month')}-${quotaDatePart('day')}`;
    const youtubeQuotaDayIsCurrent = youtubeQuotaState?.dailyPeriod === todayInYoutubeQuotaZone;
    const youtubeDailyUsed = youtubeQuotaDayIsCurrent ? Number(youtubeQuotaState?.dailyRequests ?? 0) : 0;
    const youtubeDailyRemaining = Math.max(0, youtubeDailyLimit - youtubeDailyUsed);
    const youtubeBlockedUntil = youtubeQuotaState?.quotaBlockedUntil
      ? new Date(youtubeQuotaState.quotaBlockedUntil)
      : null;
    const youtubeQuotaExhausted = youtubeDailyRemaining <= 0
      || Boolean(youtubeBlockedUntil && youtubeBlockedUntil.getTime() > now.getTime());

    add({
      key: 'youtube_configuration',
      label: 'YouTube highlights configuration',
      status: process.env.YOUTUBE_DATA_API_KEY?.trim() && !youtubeQuotaExhausted ? 'PASS' : 'WARN',
      severity: 'WARNING',
      message: !process.env.YOUTUBE_DATA_API_KEY?.trim()
        ? 'YOUTUBE_DATA_API_KEY is not configured. ESPN Sports collection can continue, but highlights will not be available.'
        : youtubeQuotaExhausted
          ? 'YouTube daily search quota is exhausted or temporarily blocked. The YouTube lane should wait for its quota reset.'
          : 'YouTube Data API credentials are configured and the recorded daily search allowance is available.' ,
      details: {
        configured: Boolean(process.env.YOUTUBE_DATA_API_KEY?.trim()),
        dailySearchLimit: youtubeDailyLimit,
        dailyRequestsUsed: youtubeDailyUsed,
        dailyRequestsRemaining: youtubeDailyRemaining,
        dailyPeriod: youtubeQuotaState?.dailyPeriod ?? null,
        quotaDayIsCurrent: youtubeQuotaDayIsCurrent,
        quotaBlockedUntil: youtubeBlockedUntil?.toISOString() ?? null,
        quotaRecordPresent: Boolean(youtubeQuotaState),
        currentHighlightsStored: youtubeHighlights,
      },
    });

    add({
      key: 'provider_connectivity',
      label: 'External provider connectivity',
      status: 'INFO',
      severity: 'INFO',
      message: 'Live ESPN and YouTube connectivity was not tested. This read-only report intentionally makes no external provider requests and consumes no provider quota.',
    });

    const summary = buildSportsReadinessSummary(checks);
    return {
      generatedAt: now.toISOString(),
      overall: summary.status,
      canStartNormalOperations: summary.canStartNormalOperations,
      summary,
      operatingContract: SPORTS_PRODUCTION_OPERATING_CONTRACT,
      inventory: {
        activeLeagues,
        fixtures: fixtureCount,
        upcomingFixtures,
        completedFixtures,
        summaries,
        normalizedSummaries,
        rawSummaries,
        summariesWithLegacyNormalizedFacts,
        summariesWithNews,
        pendingPostMatchSummaries,
        completedWithoutRetention,
        teamProfiles,
        distinctFixtureTeams: distinctTeams,
        teamsWithoutProfile: missingProfiles,
        globalHeadToHeadPairs,
        competitionHeadToHeadPairs,
        teamFormAggregates,
        teamHomeAwayAggregates,
        teamScoringAggregates,
        teamStatisticsAggregates,
        competitionScoringAggregates,
        appliedFixtureContributions: intelligenceFixtureLedger,
        youtubeHighlights,
        youtubeDailyRequestsUsed: youtubeDailyUsed,
        youtubeDailyRequestsRemaining: youtubeDailyRemaining,
      },
      lanes: SPORTS_CANONICAL_LANES.map((lane) => ({
        lane,
        ...(laneCounts.get(lane) ?? { PENDING: 0, PROCESSING: 0, COMPLETED: 0, FAILED: 0 }),
      })),
      rebuilds: {
        bootstrap: bootstrap ? {
          status: bootstrap.status ?? null,
          validation: bootstrap.validation ?? null,
        } : null,
        matchIntelligence: intelligence ? {
          status: intelligence.status ?? null,
          phase: intelligence.phase ?? null,
          teamsProcessed: intelligence.teamsProcessed ?? 0,
          teamsTotal: intelligence.teamsTotal ?? 0,
          headToHeadPairsProcessed: intelligence.headToHeadPairsProcessed ?? 0,
          pendingFixtureUpdates: Array.isArray(intelligence.pendingFixtureIds)
            ? intelligence.pendingFixtureIds.length
            : 0,
          lastError: intelligence.lastError ?? null,
          startedAt: intelligence.startedAt ?? null,
          completedAt: intelligence.completedAt ?? null,
        } : null,
      },
      checks,
      restrictions: {
        readOnly: true,
        externalProviderCalls: 0,
        queueJobsCreated: 0,
        collectionDocumentsModified: 0,
        databaseCollectionsDeleted: 0,
      },
    };
  }

  private async getLaneCounts(database: NonNullable<Connection['db']>, existing: Set<string>): Promise<LaneStatusCount[]> {
    if (!existing.has(COLLECTIONS.laneJobs)) return [];
    return (await database.collection(COLLECTIONS.laneJobs).aggregate([
      { $group: { _id: { lane: '$lane', status: '$status' }, count: { $sum: 1 } } },
    ]).toArray()) as LaneStatusCount[];
  }

  private async getBootstrapState(
    database: NonNullable<Connection['db']>,
    existing: Set<string>,
  ): Promise<Record<string, any> | null> {
    if (!existing.has(COLLECTIONS.bootstrapStates)) return null;
    return await database.collection(COLLECTIONS.bootstrapStates)
      .findOne({ key: BOOTSTRAP_STATE_KEY }, { projection: { _id: 0 } });
  }

  private async getIntelligenceState(
    database: NonNullable<Connection['db']>,
    existing: Set<string>,
  ): Promise<Record<string, any> | null> {
    if (!existing.has(COLLECTIONS.intelligenceStates)) return null;
    return await database.collection(COLLECTIONS.intelligenceStates)
      .findOne({ key: INTELLIGENCE_STATE_KEY }, { projection: { _id: 0 } });
  }

  private async getSummaryCoverage(
    database: NonNullable<Connection['db']>,
    existing: Set<string>,
  ): Promise<SummaryCoverageResult[]> {
    if (!existing.has(COLLECTIONS.fixtures) || !existing.has(COLLECTIONS.summaries) || !existing.has(COLLECTIONS.facts)) return [];
    return (await database.collection(COLLECTIONS.fixtures).aggregate([
      { $match: COMPLETED_FIXTURE_FILTER },
      {
        $lookup: {
          from: COLLECTIONS.summaries,
          let: { fixtureRef: '$id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$fixtureId', '$$fixtureRef'] } } },
            { $project: { _id: 0, payloadHash: 1, rawPayload: 1 } },
          ],
          as: 'summaryRows',
        },
      },
      {
        $lookup: {
          from: COLLECTIONS.facts,
          let: { fixtureRef: '$id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$fixtureId', '$$fixtureRef'] } } },
            { $project: { _id: 0, normalizationHash: 1, sourcePayloadHash: 1 } },
          ],
          as: 'factsRows',
        },
      },
      {
        $group: {
          _id: null,
          completedFixtures: { $sum: 1 },
          fixturesWithSummary: {
            $sum: { $cond: [{ $gt: [{ $size: '$summaryRows' }, 0] }, 1, 0] },
          },
          fixturesWithNormalizedSummary: {
            $sum: {
              $cond: [
                {
                  $gt: [
                    {
                      $size: {
                        $filter: {
                          input: '$factsRows',
                          as: 'factsRow',
                          cond: {
                            $and: [
                              { $ne: ['$$factsRow.normalizationHash', null] },
                              { $ne: [{ $type: '$$factsRow.normalizationHash' }, 'missing'] },
                            ],
                          },
                        },
                      },
                    },
                    0,
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]).toArray()) as SummaryCoverageResult[];
  }

  private async getTeamCoverage(
    database: NonNullable<Connection['db']>,
    existing: Set<string>,
  ): Promise<TeamCoverageResult[]> {
    if (!existing.has(COLLECTIONS.fixtures) || !existing.has(COLLECTIONS.teamPerformance)) return [];
    return (await database.collection(COLLECTIONS.fixtures).aggregate([
      { $unwind: '$competitors' },
      { $match: { 'competitors.teamId': { $type: 'string', $ne: '' } } },
      { $group: { _id: '$competitors.teamId' } },
      {
        $lookup: {
          from: COLLECTIONS.teamPerformance,
          localField: '_id',
          foreignField: 'teamId',
          as: 'profiles',
        },
      },
      {
        $group: {
          _id: null,
          distinctTeams: { $sum: 1 },
          teamsWithoutProfile: {
            $sum: { $cond: [{ $eq: [{ $size: '$profiles' }, 0] }, 1, 0] },
          },
        },
      },
    ]).toArray()) as TeamCoverageResult[];
  }

  private async getStatisticCoverage(
    database: NonNullable<Connection['db']>,
    existing: Set<string>,
  ): Promise<StatisticCoverageResult[]> {
    if (!existing.has(COLLECTIONS.teamStatistics)) return [];
    return database.collection(COLLECTIONS.teamStatistics).aggregate([
      { $project: { statisticRows: { $objectToArray: { $ifNull: ['$coverageByStatistic', {}] } } } },
      { $unwind: '$statisticRows' },
      {
        $group: {
          _id: '$statisticRows.k',
          aggregateDocuments: { $sum: 1 },
          observedSamples: { $sum: { $ifNull: ['$statisticRows.v.sampleSize', 0] } },
          averageSamplesPerAggregate: { $avg: { $ifNull: ['$statisticRows.v.sampleSize', 0] } },
          averageCoveragePercentage: { $avg: '$statisticRows.v.percentage' },
        },
      },
      { $sort: { _id: 1 } },
    ]).toArray() as Promise<StatisticCoverageResult[]>;
  }

  private async getYoutubeQuotaState(
    database: NonNullable<Connection['db']>,
    existing: Set<string>,
  ): Promise<YoutubeQuotaState | null> {
    if (!existing.has(COLLECTIONS.providerRateLimits)) return null;
    return await database.collection(COLLECTIONS.providerRateLimits).findOne(
      { provider: 'youtube', endpoint: '__provider_quota__' },
      { projection: { _id: 0, dailyRequests: 1, dailyPeriod: 1, quotaBlockedUntil: 1 } },
    ) as YoutubeQuotaState | null;
  }

  private async getRequiredIndexReport(
    database: NonNullable<Connection['db']>,
    existing: Set<string>,
  ): Promise<Array<{ collection: string; key: Record<string, 1 | -1>; unique: boolean; present: boolean; expireAfterSeconds?: number; ttlStatus?: string }>> {
    const expected: Array<{ collection: string; key: Record<string, 1 | -1>; unique: boolean; expireAfterSeconds?: number; ttlStatus?: string }> = [
      { collection: COLLECTIONS.leagues, key: { id: 1 }, unique: true },
      { collection: COLLECTIONS.fixtures, key: { id: 1 }, unique: true },
      { collection: COLLECTIONS.fixtures, key: { competitionId: 1, kickoffAt: 1 }, unique: false },
      { collection: COLLECTIONS.fixtures, key: { 'status.state': 1, kickoffAt: 1, completedAt: 1, competitionId: 1 }, unique: false },
      { collection: COLLECTIONS.fixtures, key: { 'collectionState.preMatchSummary.status': 1, kickoffAt: 1, competitionId: 1 }, unique: false },
      { collection: COLLECTIONS.fixtures, key: { 'collectionState.postMatchSummary.status': 1, completedAt: -1, competitionId: 1 }, unique: false },
      { collection: COLLECTIONS.fixtures, key: { retentionExpiresAt: 1, kickoffAt: 1 }, unique: false },
      { collection: COLLECTIONS.summaries, key: { fixtureId: 1 }, unique: true },
      { collection: COLLECTIONS.facts, key: { fixtureId: 1 }, unique: true },
      { collection: COLLECTIONS.teamPerformance, key: { teamId: 1 }, unique: true },
      { collection: COLLECTIONS.headToHead, key: { id: 1 }, unique: true },
      { collection: COLLECTIONS.teamForms, key: { teamId: 1, competitionId: 1, seasonId: 1, lastN: 1 }, unique: true },
      { collection: COLLECTIONS.teamHomeAway, key: { teamId: 1, competitionId: 1, seasonId: 1 }, unique: true },
      { collection: COLLECTIONS.teamScoring, key: { teamId: 1, competitionId: 1, seasonId: 1 }, unique: true },
      { collection: COLLECTIONS.teamStatistics, key: { teamId: 1, competitionId: 1, seasonId: 1 }, unique: true },
      { collection: COLLECTIONS.competitionScoring, key: { competitionId: 1, seasonId: 1 }, unique: true },
      { collection: COLLECTIONS.intelligenceFixtures, key: { fixtureId: 1 }, unique: true },
      { collection: COLLECTIONS.intelligenceFixtures, key: { status: 1, leaseExpiresAt: 1 }, unique: false },
      { collection: COLLECTIONS.laneJobs, key: { jobKey: 1 }, unique: true },
      {
        collection: COLLECTIONS.laneJobs,
        key: { status: 1, provider: 1, scheduledFor: 1, priority: -1, createdAt: 1 },
        unique: false,
      },
      { collection: COLLECTIONS.laneJobs, key: { status: 1, lane: 1, scheduledFor: 1, priority: -1 }, unique: false },
      { collection: COLLECTIONS.laneJobs, key: { status: 1, leaseExpiresAt: 1 }, unique: false },
      { collection: COLLECTIONS.laneJobs, key: { 'scope.fixtureId': 1, lane: 1, 'scope.operation': 1, status: 1 }, unique: false },
      { collection: COLLECTIONS.laneJobs, key: { 'scope.leagueId': 1, lane: 1, 'scope.calendarDate': 1, status: 1 }, unique: false },
      { collection: COLLECTIONS.laneJobs, key: { completedAt: 1 }, unique: false, expireAfterSeconds: 30 * 24 * 60 * 60, ttlStatus: 'COMPLETED' },
      { collection: COLLECTIONS.laneJobs, key: { failedAt: 1 }, unique: false, expireAfterSeconds: 90 * 24 * 60 * 60, ttlStatus: 'FAILED' },
      { collection: COLLECTIONS.bootstrapStates, key: { key: 1 }, unique: true },
      { collection: COLLECTIONS.intelligenceStates, key: { key: 1 }, unique: true },
      { collection: COLLECTIONS.youtube, key: { fixtureId: 1 }, unique: true },
      { collection: COLLECTIONS.providerRateLimits, key: { provider: 1, endpoint: 1 }, unique: true },
    ];

    const indexesByCollection = new Map<string, Array<Record<string, any>>>();
    for (const name of new Set(expected.map((item) => item.collection))) {
      if (!existing.has(name)) {
        indexesByCollection.set(name, []);
        continue;
      }
      try {
        indexesByCollection.set(name, await database.collection(name).listIndexes().toArray());
      } catch (error) {
        this.logger.warn(`Could not inspect indexes for ${name}: ${this.errorMessage(error)}`);
        indexesByCollection.set(name, []);
      }
    }

    return expected.map((item) => {
      const indexes = indexesByCollection.get(item.collection) ?? [];
      const present = indexes.some((index) =>
        this.sameIndexKey(index.key ?? {}, item.key)
        && (!item.unique || index.unique === true)
        && (item.expireAfterSeconds === undefined || Number(index.expireAfterSeconds) === item.expireAfterSeconds)
        && (!item.ttlStatus || index.partialFilterExpression?.status === item.ttlStatus),
      );
      return { ...item, present };
    });
  }

  private sameIndexKey(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
    const actualEntries = Object.entries(actual);
    const expectedEntries = Object.entries(expected);
    return actualEntries.length === expectedEntries.length
      && expectedEntries.every(([key, direction]) => actual[key] === direction);
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}


