import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

import type {
  SportsTeamPerformanceRecord,
} from '../../interfaces/sports-core.interface';
import type { SportsFixtureTeamIdentity } from '../../interfaces/sports-domain.interface';

export type SportsTeamPerformanceDocument =
  HydratedDocument<SportsTeamPerformance>;

/**
 * One reusable aggregate profile per team. Individual metric keys are stored
 * only when observed and carry their own sampleCount; no missing metric is
 * converted into a fabricated zero.
 */
@Schema({
  timestamps: true,
  collection: 'sports_team_performance',
  versionKey: false,
})
export class SportsTeamPerformance
  implements Omit<SportsTeamPerformanceRecord, 'createdAt' | 'updatedAt'>
{
  @Prop({ required: true, unique: true, trim: true, index: true })
  teamId!: string;

  @Prop({ type: Object })
  teamIdentity?: SportsFixtureTeamIdentity;

  @Prop({
    required: true,
    type: Object,
    default: () => ({
      played: 0,
      withScore: 0,
      won: 0,
      drawn: 0,
      lost: 0,
      goalsFor: 0,
      goalsAgainst: 0,
    }),
  })
  matches!: SportsTeamPerformanceRecord['matches'];

  @Prop({
    required: true,
    type: Object,
    default: () => ({ last5: [], last10: [] }),
  })
  form!: SportsTeamPerformanceRecord['form'];

  @Prop({ type: Object, default: {} })
  metrics!: SportsTeamPerformanceRecord['metrics'];

  /** Bounded rolling result buffer used to keep form updates incremental. */
  @Prop({ type: [Object], default: [] })
  recentResults?: Array<Record<string, unknown>>;

  /** Per-fixture statistic samples make variance/min/max correction-safe. */
  @Prop({ type: Object, default: {} })
  metricSamples?: Record<string, Record<string, number>>;

  @Prop({
    required: true,
    type: Object,
    default: () => ({
      fixturesPlayed: 0,
      fixturesWithScore: 0,
      fixturesWithSummary: 0,
      fixturesWithStatistics: 0,
    }),
  })
  coverage!: SportsTeamPerformanceRecord['coverage'];

  @Prop({ type: String, trim: true, index: true })
  sourceHash?: string;

  @Prop({ required: true, type: Number, min: 0, default: 0 })
  sourceRevision!: number;

  @Prop({ required: true, type: Date, index: true })
  computedAt!: Date;

  /** Fixture-level revision receipts make incremental updates idempotent. */
  @Prop({ type: Object, default: {} })
  appliedRevisions?: Record<string, { sourceRevision: number; sourceHash: string; contribution?: unknown }>;

  @Prop({ required: true, type: Number, min: 0, default: 0 })
  aggregateRevision?: number;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SportsTeamPerformanceSchema =
  SchemaFactory.createForClass(SportsTeamPerformance);
SportsTeamPerformanceSchema.index({ computedAt: -1 });
SportsTeamPerformanceSchema.index({ 'teamIdentity.country': 1, teamId: 1 });


