import { createHash } from 'node:crypto';

/** Runtime policy for a Sports-backed Odds module. No provider/API settings live here. */
export const ODDS_CONFIG = {
  enabled: true,
  /** Admin/monitor readiness sample only; never limits the pricing scan. */
  predictionCoverageWindowHours: 72,
  /** Grivit creates one immutable price snapshot exactly 80 hours before kickoff. */
  pricingCheckpointHoursBeforeKickoff: 80,
  /** Bounded startup/recovery discovery horizon; this only schedules future checkpoints and never prices early. */
  pricingLookaheadHours: 14 * 24,
  /** Event-driven handoff is primary; this recovery scan only coalesces missing checkpoint jobs. */
  workerIntervalMs: 6 * 60 * 60_000,
  workerBatchSize: 100,
  workerConcurrency: 1,
  /** Maximum age of an external bookmaker reference, never a Grivit price. */
  maximumQuoteAgeHours: 72,
  futureTimestampToleranceMs: 5 * 60_000,
  /** Bounded safety cleanup; primary expiry is the Sports fixture deadline. */
  cleanupIntervalMs: 30 * 60_000,
  expiredPriceCleanupBatchSize: 500,
  seasonRetentionGraceMonths: 3,
  maximumReadBatchSize: 500,
  /** Historical sample counts are descriptive; one match is enough to use observed data. */
  minimumHistoricalSampleSize: 1,
  /** Baseline football goal priors used when team/competition samples are absent. */
  baselineHomeGoals: 1.45,
  baselineAwayGoals: 1.15,
  baselinePriorMatches: 12,
  minimumStatisticalSampleSize: 1,
  /** Historical-stat prior weight used to smooth one- and two-match samples. */
  statisticPriorMatches: 4,
  /** Event markets require a sufficiently large and representative Plays sample. */
  minimumEventTimelineSampleSize: 8,
  minimumEventTimelineCoverage: 0.65,
  /** Data quality is descriptive metadata and is not a pricing/readiness gate. */
  minimumPredictionDataQuality: 0,
  /** Grivit's bookmaker margin applied to no-vig model probabilities. */
  grivitOverroundPercent: 5,
  maximumDecimalOdds: 100_000,
  maximumModelGoals: 10,
  modelVersion: '2XP-ODDS-6.1.0',
  /** Fresh complete external consensus is a bounded reference, never the bookmaker of record. */
  providerAlignment: {
    enabled: true,
    minimumBookmakers: 1,
    baseWeight: 0.4,
    additionalBookmakerWeight: 0.05,
    maximumWeight: 0.65,
  },
  modelProbabilityFloor: 0.00001,
  modelProbabilityCeiling: 0.99999,
  /** Period split is a model assumption applied to Sports-derived expected goals. */
  firstHalfGoalShare: 0.45,
  secondHalfGoalShare: 0.55,
  /** Per-team expected statistic counts used when ESPN/history has no sample. */
  statisticPriors: {
    corners: 5.1,
    shots: 11.5,
    shotsOnTarget: 3.8,
    cards: 1.65,
    yellowCards: 1.55,
    redCards: 0.10,
    fouls: 11.2,
    offsides: 1.6,
  },
  /** Lease for a single in-flight fixture checkpoint. */
  checkpointLeaseMs: 30 * 60_000,
} as const;

export function toValidDate(value: unknown): Date | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function isOddsQuoteFresh(value: unknown, now = Date.now()): boolean {
  const timestamp = toValidDate(value)?.getTime();
  if (timestamp === undefined || timestamp === null) return false;
  const age = now - timestamp;
  return age >= -ODDS_CONFIG.futureTimestampToleranceMs &&
    age <= ODDS_CONFIG.maximumQuoteAgeHours * 3_600_000;
}







/** UTC checkpoint instant for the immutable pre-match Grivit snapshot. */
export function getGrivitCheckpointAt(kickoffAt: unknown): Date | null {
  const kickoff = toValidDate(kickoffAt);
  if (!kickoff) return null;
  return new Date(kickoff.getTime() - ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff * 60 * 60_000);
}

/** A not-yet-due checkpoint is parked in the durable queue until its target time. */
export function getGrivitCheckpointSchedule(kickoffAt: unknown, now = new Date()): Date | null {
  const checkpointAt = getGrivitCheckpointAt(kickoffAt);
  if (!checkpointAt) return null;
  return checkpointAt.getTime() > now.getTime() ? checkpointAt : now;
}



/** Stable pricing-generation fingerprint: any material pricing-policy change creates a new generation. */
export function getGrivitPricingGenerationKey(): string {
  return createHash('sha256')
    .update(JSON.stringify({
      modelVersion: ODDS_CONFIG.modelVersion,
      grivitOverroundPercent: ODDS_CONFIG.grivitOverroundPercent,
      baselineHomeGoals: ODDS_CONFIG.baselineHomeGoals,
      baselineAwayGoals: ODDS_CONFIG.baselineAwayGoals,
      baselinePriorMatches: ODDS_CONFIG.baselinePriorMatches,
      statisticPriorMatches: ODDS_CONFIG.statisticPriorMatches,
      providerAlignment: ODDS_CONFIG.providerAlignment,
      modelProbabilityFloor: ODDS_CONFIG.modelProbabilityFloor,
      modelProbabilityCeiling: ODDS_CONFIG.modelProbabilityCeiling,
    }))
    .digest('hex');
}
