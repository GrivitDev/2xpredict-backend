export enum SportsCollectionLane {
  LEAGUE_DISCOVERY = 'LEAGUE_DISCOVERY',
  PRE_MATCH_FIXTURES = 'PRE_MATCH_FIXTURES',
  POST_MATCH_FIXTURES = 'POST_MATCH_FIXTURES',
  PRE_MATCH_SUMMARY = 'PRE_MATCH_SUMMARY',
  POST_MATCH_SUMMARY = 'POST_MATCH_SUMMARY',
  POST_MATCH_YOUTUBE = 'POST_MATCH_YOUTUBE',
  LIVE_SCOREBOARD_A = 'LIVE_SCOREBOARD_A',
  LIVE_SCOREBOARD_B = 'LIVE_SCOREBOARD_B',
}

export type SportsCollectionLifecycle = 'PRE_MATCH' | 'POST_MATCH';
export type SportsCollectionLaneProvider = 'ESPN' | 'YOUTUBE';
export type SportsCollectionLaneStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

export interface SportsCollectionLaneScope {
  operation: string;
  leagueId?: string;
  competitionId?: string;
  seasonId?: string;
  seasonYear?: number;
  fixtureId?: string;
  espnEventId?: string;
  calendarDate?: string;
  month?: string;
  expectedKickoffAt?: string;
  expectedCompletedAt?: string;
  /** Allows the four-hour post-kickoff Summary fallback before ESPN reports final status. */
  postKickoffFallback?: boolean;
  completionBucket?: number;
  liveBucket?: number;
  leagueShard?: 'A' | 'B';
  attempt?: number;
}

export interface SportsCollectionLaneJobRecord {
  jobKey: string;
  lane: SportsCollectionLane;
  provider: SportsCollectionLaneProvider;
  lifecycle?: SportsCollectionLifecycle;
  scope: SportsCollectionLaneScope;
  priority: number;
  status: SportsCollectionLaneStatus;
  scheduledFor: Date;
  attempts: number;
  maxAttempts: number;
  startedAt?: Date;
  completedAt?: Date;
  failedAt?: Date;
  nextAttemptAt?: Date;
  ownerId?: string;
  leaseExpiresAt?: Date;
  lastError?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface SportsCollectionLaneEnqueueInput {
  lane: SportsCollectionLane;
  provider: SportsCollectionLaneProvider;
  lifecycle?: SportsCollectionLifecycle;
  scope: SportsCollectionLaneScope;
  scheduledFor: Date;
  priority?: number;
  jobKey: string;
  maxAttempts?: number;
}


