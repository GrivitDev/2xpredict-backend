import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type SportsCanonicalBootstrapStatus =
  | 'RUNNING'
  | 'COMPLETED'
  | 'PARTIAL'
  | 'FAILED';

export type SportsCanonicalBootstrapPhase =
  | 'LEAGUE_DISCOVERY'
  | 'LEAGUE_DETAILS'
  | 'FIXTURE_INVENTORY'
  | 'SUMMARY_BACKFILL'
  | 'TEAM_BASELINE'
  | 'VALIDATION';

export type SportsCanonicalBootstrapStateDocument =
  HydratedDocument<SportsCanonicalBootstrapState>;

@Schema({
  timestamps: true,
  collection: 'sports_canonical_bootstrap_states',
  versionKey: false,
})
export class SportsCanonicalBootstrapState {
  @Prop({ required: true, unique: true, trim: true })
  key!: string;

  @Prop({ required: true, trim: true, index: true })
  runId!: string;

  @Prop({
    required: true,
    type: String,
    enum: ['RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED'],
    index: true,
  })
  status!: SportsCanonicalBootstrapStatus;

  @Prop({
    required: true,
    type: String,
    enum: [
      'LEAGUE_DISCOVERY',
      'LEAGUE_DETAILS',
      'FIXTURE_INVENTORY',
      'SUMMARY_BACKFILL',
      'TEAM_BASELINE',
      'VALIDATION',
    ],
    index: true,
  })
  phase!: SportsCanonicalBootstrapPhase;

  @Prop({ type: [String], default: [] })
  discoveredLeagueIds!: string[];

  @Prop({ type: Number, min: 0, default: 0 })
  leagueCursor!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  fixtureWorkCursor!: number;

  @Prop({ type: Date })
  summaryCursorKickoffAt?: Date;

  @Prop({ type: String })
  summaryCursorFixtureId?: string;

  @Prop({ type: Number, min: 0, default: 0 })
  leagueCount!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  fixtureCount!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  fixtureMonthsCompleted!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  summaryFixturesProcessed!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  summaryAvailable!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  summaryUnavailable!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  failureCount!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  teamProfileCount!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  headToHeadPairCount!: number;

  @Prop({ type: Object, default: {} })
  validation!: Record<string, unknown>;

  /** Recent operational diagnostics only; detailed unresolved Summary gaps have their own collection. */
  @Prop({ type: [Object], default: [] })
  recentFailures!: Array<Record<string, unknown>>;

  @Prop({ type: String })
  leaseOwner?: string;

  @Prop({ type: Date, index: true })
  leaseExpiresAt?: Date;

  @Prop({ type: Date })
  heartbeatAt?: Date;

  @Prop({ type: Date })
  startedAt?: Date;

  @Prop({ type: Date })
  completedAt?: Date;

  @Prop({ type: String })
  lastError?: string;

  createdAt!: Date;
  updatedAt!: Date;
}

export const SportsCanonicalBootstrapStateSchema =
  SchemaFactory.createForClass(SportsCanonicalBootstrapState);

SportsCanonicalBootstrapStateSchema.index({ status: 1, leaseExpiresAt: 1 });


