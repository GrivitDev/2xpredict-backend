import { SPORTS_DATA_COLLECTION_CONFIG } from './sports-data-collection.config';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Cadence and provider-capacity settings for the canonical eight-lane Sports
 * collector. Queue inspection runs once per minute; this is not an ESPN poll
 * interval. Individual provider calls are made only for due work.
 */
export const SPORTS_COLLECTION_LANES_CONFIG = {
  enabledEnvironmentVariable: 'SPORTS_CANONICAL_LANES_ENABLED',
  bootstrapStateKey: 'sports-canonical-bootstrap-v1',
  dispatcherIntervalMs: MINUTE,
  /** ESPN daily scoreboard look-ahead for known fixtures. */
  fixtureDiscoveryLeadMs: 7 * DAY,
  /** Summary refresh window before kickoff. */
  preMatchLeadMs: 96 * HOUR,
  postMatchDelayMs: 0,
  leagueDiscoveryIntervalMs: 7 * DAY,
  liveIntervalMs: 5 * MINUTE,
  liveActiveWindowMs: 8 * HOUR,
  preMatchRecoveryIntervalMs: 5 * MINUTE,
  postMatchRecoveryIntervalMs: 10 * MINUTE,
  postMatchRecoveryLookbackMs: 48 * HOUR,
  retentionCleanupIntervalMs: DAY,
  fixtureRetentionGraceMonths: 3,
  defaultFixtureRetentionMonths: 18,
  leaseMs: 10 * MINUTE,
  retryBaseMs: MINUTE,
  retryMaximumMs: 6 * HOUR,
  normalWorkerConcurrency: SPORTS_DATA_COLLECTION_CONFIG.ESPN.rateLimit.normalConcurrency,
  liveWorkerConcurrencyPerLane: 1,
  youtubeWorkerConcurrency: 1,
  maximumAttempts: 12,
  /** Existing provider limiter reserves separate live capacity. */
  youtubeDailyLimit: SPORTS_DATA_COLLECTION_CONFIG.YOUTUBE.dailyRequestLimit,
} as const;

export const SPORTS_COLLECTION_LANE_TIME = { MINUTE, HOUR, DAY } as const;



