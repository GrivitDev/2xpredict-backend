import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

import { SportsCollectionLane } from '../../interfaces/sports-collection-lane.interface';
import type {
  SportsCollectionLaneJobRecord,
  SportsCollectionLaneProvider,
  SportsCollectionLaneScope,
  SportsCollectionLifecycle,
} from '../../interfaces/sports-collection-lane.interface';

export type SportsCollectionLaneJobDocument = HydratedDocument<SportsCollectionLaneJob>;

@Schema({ _id: false })
export class SportsCollectionLaneScopeEmbedded implements SportsCollectionLaneScope {
  @Prop({ required: true, trim: true }) operation!: string;
  @Prop({ trim: true, lowercase: true, index: true }) leagueId?: string;
  @Prop({ trim: true, index: true }) competitionId?: string;
  @Prop({ trim: true }) seasonId?: string;
  @Prop({ type: Number }) seasonYear?: number;
  @Prop({ trim: true, index: true }) fixtureId?: string;
  @Prop({ trim: true }) espnEventId?: string;
  @Prop({ trim: true, index: true }) calendarDate?: string;
  @Prop({ trim: true }) month?: string;
  @Prop({ trim: true }) expectedKickoffAt?: string;
  @Prop({ trim: true }) expectedCompletedAt?: string;
  @Prop({ type: Boolean }) postKickoffFallback?: boolean;
  @Prop({ type: Number }) completionBucket?: number;
  @Prop({ type: Number }) liveBucket?: number;
  @Prop({ type: String, enum: ['A', 'B'] }) leagueShard?: 'A' | 'B';
  @Prop({ type: Number, min: 1 }) attempt?: number;
}
export const SportsCollectionLaneScopeSchema = SchemaFactory.createForClass(SportsCollectionLaneScopeEmbedded);

@Schema({
  timestamps: true,
  collection: 'sports_collection_lane_jobs',
  versionKey: false,
})
export class SportsCollectionLaneJob implements Omit<SportsCollectionLaneJobRecord, 'scope' | 'createdAt' | 'updatedAt'> {
  @Prop({ required: true, unique: true, trim: true }) jobKey!: string;
  @Prop({ required: true, type: String, enum: Object.values(SportsCollectionLane), index: true })
  lane!: SportsCollectionLane;
  @Prop({ required: true, type: String, enum: ['ESPN', 'YOUTUBE'], index: true })
  provider!: SportsCollectionLaneProvider;
  @Prop({ type: String, enum: ['PRE_MATCH', 'POST_MATCH'], index: true })
  lifecycle?: SportsCollectionLifecycle;
  @Prop({ required: true, type: SportsCollectionLaneScopeSchema })
  scope!: SportsCollectionLaneScope;
  @Prop({ required: true, type: Number, min: 1, default: 50, index: true })
  priority!: number;
  @Prop({ required: true, type: String, enum: ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'], default: 'PENDING', index: true })
  status!: SportsCollectionLaneJobRecord['status'];
  @Prop({ required: true, type: Date, index: true }) scheduledFor!: Date;
  @Prop({ required: true, type: Number, min: 0, default: 0 }) attempts!: number;
  @Prop({ required: true, type: Number, min: 1, default: 12 }) maxAttempts!: number;
  @Prop({ type: Date, index: true }) startedAt?: Date;
  @Prop({ type: Date }) completedAt?: Date;
  @Prop({ type: Date }) failedAt?: Date;
  @Prop({ type: Date, index: true }) nextAttemptAt?: Date;
  @Prop({ type: String, trim: true, index: true }) ownerId?: string;
  @Prop({ type: Date, index: true }) leaseExpiresAt?: Date;
  @Prop({ type: String }) lastError?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export const SportsCollectionLaneJobSchema = SchemaFactory.createForClass(SportsCollectionLaneJob);
SportsCollectionLaneJobSchema.index({ status: 1, provider: 1, scheduledFor: 1, priority: -1, createdAt: 1 });
SportsCollectionLaneJobSchema.index({ status: 1, lane: 1, scheduledFor: 1, priority: -1 });
SportsCollectionLaneJobSchema.index({ status: 1, leaseExpiresAt: 1 });
SportsCollectionLaneJobSchema.index({ 'scope.fixtureId': 1, lane: 1, 'scope.operation': 1, status: 1 });
SportsCollectionLaneJobSchema.index({ 'scope.leagueId': 1, lane: 1, 'scope.calendarDate': 1, status: 1 });
// Operational job history is bounded. Pending/processing jobs never expire.
SportsCollectionLaneJobSchema.index({ completedAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60, partialFilterExpression: { status: 'COMPLETED', completedAt: { $type: 'date' } }, name: 'lane_jobs_completed_ttl_30d' });
SportsCollectionLaneJobSchema.index({ failedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60, partialFilterExpression: { status: 'FAILED', failedAt: { $type: 'date' } }, name: 'lane_jobs_failed_ttl_90d' });


