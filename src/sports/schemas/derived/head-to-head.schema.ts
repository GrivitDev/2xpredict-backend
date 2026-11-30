import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema } from 'mongoose';

import type { SportsHeadToHeadRecord } from '../../interfaces/sports-derived-data.interface';

export type SportsHeadToHeadDocument = HydratedDocument<SportsHeadToHead>;

/** One global historical record for each canonical team pair. */
@Schema({ timestamps: true, collection: 'sports_head_to_head', versionKey: false })
export class SportsHeadToHead implements SportsHeadToHeadRecord {
  @Prop({ required: true, unique: true, trim: true })
  id!: string;

  @Prop({ required: true, trim: true, index: true })
  teamAId!: string;

  @Prop({ required: true, trim: true, index: true })
  teamBId!: string;

  /** Omitted for global pair records; older competition-scoped rows remain readable. */
  @Prop({ trim: true, index: true })
  competitionId?: string;

  /** Match entries include scores and every normalized team stat available for that meeting. */
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  matches!: SportsHeadToHeadRecord['matches'];

  @Prop({ type: MongooseSchema.Types.Mixed })
  metrics?: Record<string, unknown>;

  @Prop({ type: String, trim: true, index: true })
  sourceHash?: string;

  @Prop({ required: true, type: Date, index: true })
  computedAt!: Date;

  @Prop({ required: true, type: Number, min: 0, index: true })
  sourceRevision!: number;

  /** Fixture-level revision receipts make incremental updates idempotent. */
  @Prop({ type: Object, default: {} })
  appliedRevisions?: Record<string, { sourceRevision: number; sourceHash: string; contribution?: unknown }>;

  @Prop({ required: true, type: Number, min: 0, default: 0 })
  aggregateRevision?: number;

  createdAt!: Date;
  updatedAt!: Date;
}

export const SportsHeadToHeadSchema = SchemaFactory.createForClass(SportsHeadToHead);
SportsHeadToHeadSchema.index({ teamAId: 1, teamBId: 1, competitionId: 1 });
SportsHeadToHeadSchema.index({ teamAId: 1, teamBId: 1, computedAt: -1 });


