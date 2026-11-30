import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema } from 'mongoose';

import type { SportsTeamStatisticsAggregateRecord } from '../../interfaces/sports-derived-data.interface';

export type SportsTeamStatisticsAggregateDocument =
  HydratedDocument<SportsTeamStatisticsAggregate>;

@Schema({
  timestamps: true,
  collection: 'sports_team_statistics_aggregates',
  versionKey: false,
})
export class SportsTeamStatisticsAggregate implements SportsTeamStatisticsAggregateRecord {
  @Prop({ required: true, unique: true, trim: true })
  id!: string;

  @Prop({ required: true, trim: true, index: true })
  teamId!: string;

  @Prop({ required: true, trim: true, index: true })
  competitionId!: string;

  @Prop({ required: true, trim: true, index: true })
  seasonId!: string;

  @Prop({ required: true, type: Number, min: 0, default: 0 })
  fixturesWithStatistics!: number;

  @Prop({ required: true, type: Number, min: 0, default: 0 })
  fixturesPlayed!: number;

  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  statistics!: SportsTeamStatisticsAggregateRecord['statistics'];

  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  homeStatistics!: SportsTeamStatisticsAggregateRecord['statistics'];

  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  awayStatistics!: SportsTeamStatisticsAggregateRecord['statistics'];

  /** Per-statistic observed sample coverage; missing values are never zero-filled. */
  @Prop({ type: Object, default: {} })
  coverageByStatistic!: Record<string, { sampleSize: number; fixturesPlayed: number; percentage: number | null }>;

  /** Internal per-fixture samples keep statistical moments exact after corrections. */
  @Prop({ type: Object, default: {} })
  statisticSamples?: Record<string, Record<string, { value: number; providerKey: string; unit?: string }>>;

  @Prop({ type: Object, default: {} })
  homeStatisticSamples?: Record<string, Record<string, { value: number; providerKey: string; unit?: string }>>;

  @Prop({ type: Object, default: {} })
  awayStatisticSamples?: Record<string, Record<string, { value: number; providerKey: string; unit?: string }>>;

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

export const SportsTeamStatisticsAggregateSchema = SchemaFactory.createForClass(
  SportsTeamStatisticsAggregate,
);
SportsTeamStatisticsAggregateSchema.index(
  { teamId: 1, competitionId: 1, seasonId: 1 },
  { unique: true },
);


