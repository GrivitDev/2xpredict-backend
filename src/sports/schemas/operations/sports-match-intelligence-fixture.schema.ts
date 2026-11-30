import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type SportsMatchIntelligenceFixtureDocument = HydratedDocument<SportsMatchIntelligenceFixture>;

/**
 * Per-fixture contribution ledger. It stores only the last applied contribution
 * so corrections can subtract old values before applying the new revision.
 */
@Schema({
  timestamps: true,
  collection: 'sports_match_intelligence_fixtures',
  versionKey: false,
})
export class SportsMatchIntelligenceFixture {
  @Prop({ required: true, unique: true, trim: true })
  fixtureId!: string;

  @Prop({ required: true, type: Number, min: 1, index: true })
  sourceRevision!: number;

  @Prop({ required: true, trim: true, index: true })
  sourceHash!: string;

  @Prop({ required: true, type: Object })
  contribution!: Record<string, unknown>;

  @Prop({ required: true, type: String, enum: ['APPLIED', 'PROCESSING', 'FAILED'], default: 'APPLIED', index: true })
  status!: 'APPLIED' | 'PROCESSING' | 'FAILED';

  @Prop({ type: String, index: true })
  leaseOwner?: string;

  @Prop({ type: Date, index: true })
  leaseExpiresAt?: Date;

  @Prop({ type: String })
  lastError?: string;

  @Prop({ type: Date, index: true })
  appliedAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SportsMatchIntelligenceFixtureSchema = SchemaFactory.createForClass(
  SportsMatchIntelligenceFixture,
);
SportsMatchIntelligenceFixtureSchema.index({ status: 1, leaseExpiresAt: 1 });
SportsMatchIntelligenceFixtureSchema.index({ appliedAt: -1 });

