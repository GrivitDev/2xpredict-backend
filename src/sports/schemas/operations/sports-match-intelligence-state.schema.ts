import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type SportsMatchIntelligenceStateDocument = HydratedDocument<SportsMatchIntelligenceState>;

@Schema({
  timestamps: true,
  collection: 'sports_match_intelligence_states',
  versionKey: false,
})
export class SportsMatchIntelligenceState {
  @Prop({ required: true, unique: true, trim: true })
  key!: string;

  @Prop({ required: true, type: String, enum: ['IDLE', 'RUNNING', 'COMPLETED', 'FAILED'], index: true, default: 'IDLE' })
  status!: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED';

  @Prop({ required: true, type: String, enum: ['TEAM_PERFORMANCE', 'HEAD_TO_HEAD', 'COMPLETE'], default: 'TEAM_PERFORMANCE' })
  phase!: 'TEAM_PERFORMANCE' | 'HEAD_TO_HEAD' | 'COMPLETE';

  @Prop({ type: String })
  lastTeamId?: string;

  @Prop({ type: Number, min: 0, default: 0 })
  teamsTotal!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  teamsProcessed!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  headToHeadPairsProcessed!: number;

  @Prop({ type: String })
  lastHeadToHeadTeamAId?: string;

  @Prop({ type: String })
  lastHeadToHeadTeamBId?: string;

  @Prop({ type: Date })
  startedAt?: Date;

  @Prop({ type: Date })
  completedAt?: Date;

  @Prop({ type: Date, index: true })
  heartbeatAt?: Date;

  @Prop({ type: String })
  lastError?: string;

  /** Final Summary updates deferred while the bulk historical rebuild is running. */
  @Prop({ type: [String], default: [] })
  pendingFixtureIds!: string[];

  @Prop({ type: String, index: true })
  leaseOwner?: string;

  @Prop({ type: Date, index: true })
  leaseExpiresAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SportsMatchIntelligenceStateSchema =
  SchemaFactory.createForClass(SportsMatchIntelligenceState);
SportsMatchIntelligenceStateSchema.index({ status: 1, leaseExpiresAt: 1 });


