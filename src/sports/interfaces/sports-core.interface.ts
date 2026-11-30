import type {
  SportsCompetitionRegion,
  SportsCompetitionType,
  SportsFixtureTeamIdentity,
  SportsSourceMetadata,
} from './sports-domain.interface';

/**
 * Canonical league-season snapshot stored inside sports_leagues.
 * Seasons are intentionally embedded: Sports no longer needs a separate
 * season-domain collection in the target architecture.
 */
export interface SportsLeagueSeasonRecord {
  id: string;
  espnId?: string;
  year: number;
  displayName?: string;
  shortDisplayName?: string;
  startDate?: Date;
  endDate?: Date;
  isCurrent: boolean;
  rawPayload?: Record<string, unknown>;
}

/** Canonical league record for the Sports domain. */
export interface SportsLeagueRecord {
  id: string;
  espnId: string;
  slug: string;
  name: string;
  displayName?: string;
  abbreviation?: string;
  type: SportsCompetitionType;
  region: SportsCompetitionRegion;
  country?: string;
  logo?: string;
  isActive: boolean;
  seasons: SportsLeagueSeasonRecord[];
  rawPayload?: Record<string, unknown>;
  source: SportsSourceMetadata;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * One observed numeric team metric. sampleCount is the number of fixtures for
 * which ESPN actually supplied the value; a value of zero is a real observed
 * zero, while an absent metric means no observation was available.
 */
export interface SportsMetricAggregateRecord {
  sampleCount: number;
  total: number;
  average: number;
  variance?: number;
  minimum?: number;
  maximum?: number;
  lastObservedAt?: Date;
}

export interface SportsTeamPerformanceMatchRecord {
  fixtureId: string;
  kickoffAt: Date;
  result: 'W' | 'D' | 'L';
  goalsFor: number;
  goalsAgainst: number;
  homeAway: 'HOME' | 'AWAY';
}

export interface SportsTeamPerformanceRecord {
  /** Canonical team identifier found in the embedded fixture competitor. */
  teamId: string;
  /** Latest trusted team identity snapshot copied from fixture payloads. */
  teamIdentity?: SportsFixtureTeamIdentity;
  matches: {
    played: number;
    /** Completed fixtures for which both final scores were observed. */
    withScore: number;
    won: number;
    drawn: number;
    lost: number;
    goalsFor: number;
    goalsAgainst: number;
  };
  form: {
    last5: SportsTeamPerformanceMatchRecord[];
    last10: SportsTeamPerformanceMatchRecord[];
  };
  /**
   * Keys are normalized ESPN statistics, for example cornersFor,
   * cornersAgainst, foulsCommitted, yellowCards, totalShots and shotsOnTarget.
   * Only observed statistics are stored.
   */
  metrics: Record<string, SportsMetricAggregateRecord>;
  coverage: {
    fixturesPlayed: number;
    fixturesWithScore: number;
    fixturesWithSummary: number;
    fixturesWithStatistics: number;
    lastFixtureAt?: Date;
    lastSummaryAt?: Date;
  };
  /** SHA-256 of the canonical aggregate; prevents unnecessary writes. */
  sourceHash?: string;
  sourceRevision: number;
  computedAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Normalized factual output embedded in the corresponding raw Summary record. */
export interface SportsMatchSummaryNormalizedFacts {
  matchResult?: Record<string, unknown>;
  periodScores?: Array<Record<string, unknown>>;
  teamStatistics?: Array<Record<string, unknown>>;
  playerAppearances?: Array<Record<string, unknown>>;
  leaders?: Array<Record<string, unknown>>;
  summaryEvents?: Array<Record<string, unknown>>;
  sectionStatus?: Record<string, unknown>;
  diagnostics?: string[];
  [key: string]: unknown;
}

export interface SportsMatchSummaryNormalizationMetadata {
  version: string;
  sourcePayloadHash: string;
  revision: number;
  normalizedAt: Date;
  diagnostics: string[];
}


