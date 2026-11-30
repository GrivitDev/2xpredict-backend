import {
  buildSportsReadinessSummary,
  calculateCoveragePercentage,
  formatReadinessPercentage,
  SPORTS_CANONICAL_LANES,
  SPORTS_PRODUCTION_OPERATING_CONTRACT,
} from './sports-production-readiness.utils';

describe('Sports production readiness utilities', () => {
  it('defines exactly the eight canonical Sports collection lanes', () => {
    expect(SPORTS_CANONICAL_LANES).toHaveLength(8);
    expect(new Set(SPORTS_CANONICAL_LANES).size).toBe(8);
  });

  it('preserves the agreed collection lifecycle contract', () => {
    expect(SPORTS_PRODUCTION_OPERATING_CONTRACT).toMatchObject({
      preMatchLeadHours: 96,
      postMatchDelayHours: 0,
      liveScoreboardIntervalMinutes: 5,
      liveActiveWindowHours: 8,
      liveFixtureStates: ['LIVE', 'HALFTIME', 'EXTRA_TIME', 'PENALTIES'],
      dispatcherIntervalMinutes: 1,
      leagueDiscoveryIntervalDays: 7,
      monthlyInventoryIntervalDays: 7,
      postMatchRecoveryIntervalMinutes: 10,
      postMatchRecoveryLookbackHours: 48,
      fixtureRetentionGraceMonths: 3,
      defaultFixtureRetentionMonths: 18,
      completedQueueJobRetentionDays: 30,
      failedQueueJobRetentionDays: 90,
      youtubeDailySearchLimit: 90,
      normalEspnWorkers: 15,
      normalWorkersPerNonLiveLane: 3,
      liveWorkersPerLane: 1,
      youtubeWorkers: 1,
      normalPredictionRecalculation: false,
      externalTeamCatalogueCollection: false,
    });
  });

  it('blocks operation when a blocking check fails', () => {
    const result = buildSportsReadinessSummary([
      { key: 'database', label: 'MongoDB', status: 'PASS', severity: 'BLOCKING', message: 'Connected' },
      { key: 'bootstrap', label: 'Bootstrap', status: 'FAIL', severity: 'BLOCKING', message: 'Incomplete' },
    ]);

    expect(result).toMatchObject({
      status: 'BLOCKED',
      canStartNormalOperations: false,
      blockingFailures: 1,
      passed: 1,
    });
  });

  it('reports DEGRADED when only warning checks remain', () => {
    const result = buildSportsReadinessSummary([
      { key: 'database', label: 'MongoDB', status: 'PASS', severity: 'BLOCKING', message: 'Connected' },
      { key: 'youtube', label: 'YouTube', status: 'WARN', severity: 'WARNING', message: 'Key missing' },
    ]);

    expect(result).toMatchObject({
      status: 'DEGRADED',
      canStartNormalOperations: true,
      warnings: 1,
    });
  });

  it('reports READY only when all blocking and warning checks pass', () => {
    const result = buildSportsReadinessSummary([
      { key: 'database', label: 'MongoDB', status: 'PASS', severity: 'BLOCKING', message: 'Connected' },
      { key: 'youtube', label: 'YouTube', status: 'PASS', severity: 'WARNING', message: 'Configured' },
    ]);

    expect(result.status).toBe('READY');
    expect(result.canStartNormalOperations).toBe(true);
  });

  it('does not invent coverage where the denominator is zero', () => {
    expect(calculateCoveragePercentage(0, 0)).toBeNull();
    expect(calculateCoveragePercentage(8, 10)).toBe(80);
    expect(calculateCoveragePercentage(12, 10)).toBe(100);
    expect(formatReadinessPercentage(null)).toBe('N/A');
    expect(formatReadinessPercentage(80)).toBe('80.00%');
  });
});


