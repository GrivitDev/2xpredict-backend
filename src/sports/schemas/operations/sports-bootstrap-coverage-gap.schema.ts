import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type SportsBootstrapCoverageGapDocument =
  HydratedDocument<SportsBootstrapCoverageGap>;

/** Explicitly classifies historical fixtures for which ESPN Summary is absent. */
@Schema({
  timestamps: true,
  collection: 'sports_bootstrap_coverage_gaps',
  versionKey: false,
})
export class SportsBootstrapCoverageGap {
  @Prop({ required: true, unique: true, trim: true })
  fixtureId!: string;

  @Prop({ required: true, trim: true, index: true })
  espnEventId!: string;

  @Prop({ required: true, trim: true, index: true })
  competitionId!: string;

  @Prop({
    required: true,
    type: String,
    enum: ['RETRYABLE', 'UNAVAILABLE', 'RESOLVED'],
    index: true,
  })
  status!: 'RETRYABLE' | 'UNAVAILABLE' | 'RESOLVED';

  @Prop({ required: true, trim: true })
  reason!: string;

  @Prop({ required: true, type: Number, min: 1 })
  attempts!: number;

  @Prop({ required: true, type: Date })
  lastAttemptAt!: Date;

  @Prop({ type: Date })
  resolvedAt?: Date;

  @Prop({ type: Date })
  lastSuccessfulAt?: Date;

  createdAt!: Date;
  updatedAt!: Date;
}

export const SportsBootstrapCoverageGapSchema =
  SchemaFactory.createForClass(SportsBootstrapCoverageGap);

SportsBootstrapCoverageGapSchema.index({ status: 1, lastAttemptAt: 1 });
SportsBootstrapCoverageGapSchema.index({ competitionId: 1, status: 1 });


