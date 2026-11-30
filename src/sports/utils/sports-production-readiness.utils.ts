export type SportsReadinessCheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'INFO';
export type SportsReadinessSeverity = 'BLOCKING' | 'WARNING' | 'INFO';
export type SportsProductionReadinessStatus = 'READY' | 'DEGRADED' | 'BLOCKED';

export interface SportsReadinessCheck {
  key: string;
  label: string;
  status: SportsReadinessCheckStatus;
  severity: SportsReadinessSeverity;
  message: string;
  details?: Record<string, unknown>;
}

export interface SportsReadinessSummary {
  status: SportsProductionReadinessStatus;
  canStartNormalOperations: boolean;
  blockingFailures: number;
  warnings: number;
  passed: number;
  informational: number;
}

export const SPORTS_CANONICAL_LANES = [
  'LEAGUE_DISCOVERY',
  'PRE_MATCH_FIXTURES',
  'POST_MATCH_FIXTURES',
  'PRE_MATCH_SUMMARY',
  'POST_MATCH_SUMMARY',
  'POST_MATCH_YOUTUBE',
  'LIVE_SCOREBOARD_A',
  'LIVE_SCOREBOARD_B',
] as const;

export const SPORTS_PRODUCTION_OPERATING_CONTRACT = {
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
} as const;

export function buildSportsReadinessSummary(
  checks: SportsReadinessCheck[],
): SportsReadinessSummary {
  const blockingFailures = checks.filter(
    (check) => check.severity === 'BLOCKING' && check.status === 'FAIL',
  ).length;
  const warnings = checks.filter(
    (check) => check.severity === 'WARNING' && check.status !== 'PASS',
  ).length;
  const passed = checks.filter((check) => check.status === 'PASS').length;
  const informational = checks.filter((check) => check.status === 'INFO').length;

  const status: SportsProductionReadinessStatus = blockingFailures > 0
    ? 'BLOCKED'
    : warnings > 0
      ? 'DEGRADED'
      : 'READY';

  return {
    status,
    canStartNormalOperations: blockingFailures === 0,
    blockingFailures,
    warnings,
    passed,
    informational,
  };
}

export function calculateCoveragePercentage(
  numerator: number,
  denominator: number,
): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null;
  }
  return Math.max(0, Math.min(100, (numerator / denominator) * 100));
}

export function formatReadinessPercentage(value: number | null): string {
  return value === null ? 'N/A' : `${value.toFixed(2)}%`;
}


