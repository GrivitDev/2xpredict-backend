import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

import type { SportsCompetitionScoringTotalsRecord } from '../../interfaces/sports-derived-data.interface';

export type SportsCompetitionScoringTotalsDocument = HydratedDocument<SportsCompetitionScoringTotals>;

@Schema({ timestamps: true, collection: 'sports_competition_scoring_totals', versionKey: false })
export class SportsCompetitionScoringTotals implements SportsCompetitionScoringTotalsRecord {
  @Prop({ required: true, unique: true, trim: true })
  id!: string;

  @Prop({ required: true, trim: true, index: true })
  competitionId!: string;

  @Prop({ required: true, trim: true, index: true })
  seasonId!: string;

  @Prop({ required: true, type: Number, min: 0 })
  fixturesPlayed!: number;

  @Prop({ required: true, type: Number, min: 0 })
  totalGoals!: number;

  @Prop({ required: true, type: Number, min: 0 })
  homeGoals!: number;

  @Prop({ required: true, type: Number, min: 0 })
  awayGoals!: number;

  @Prop({ required: true, type: Number, min: 0 })
  averageGoalsPerFixture!: number;

  @Prop({ required: true, type: Date, index: true })
  computedAt!: Date;

  @Prop({ required: true, type: Number, min: 0, index: true })
  sourceRevision!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  bothTeamsScoredCount?: number;

  @Prop({ type: Number, min: 0, default: 0 })
  over15Count?: number;

  @Prop({ type: Number, min: 0, default: 0 })
  over25Count?: number;

  @Prop({ type: Number, min: 0, default: 0 })
  over35Count?: number;

  @Prop({ type: Number, min: 0, default: 0 })
  under25Count?: number;

  @Prop({ type: Number, min: 0, default: 0 })
  cleanSheetCount?: number;

  @Prop({ type: Object, default: {} })
  eventMetrics?: Record<string, unknown>;

  @Prop({ type: Object, default: {} })
  eventMetricSamples?: Record<string, Record<string, { value: number; providerKey: string; unit?: string }>>;

  @Prop({ type: Object, default: {} })
  metrics?: Record<string, unknown>;

  /** Fixture-level revision receipts make incremental updates idempotent. */
  @Prop({ type: Object, default: {} })
  appliedRevisions?: Record<string, { sourceRevision: number; sourceHash: string; contribution?: unknown }>;

  @Prop({ required: true, type: Number, min: 0, default: 0 })
  aggregateRevision?: number;

  createdAt!: Date;
  updatedAt!: Date;
}

export const SportsCompetitionScoringTotalsSchema = SchemaFactory.createForClass(SportsCompetitionScoringTotals);
SportsCompetitionScoringTotalsSchema.index({ competitionId: 1, seasonId: 1 }, { unique: true });



