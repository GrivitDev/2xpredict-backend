import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { PredictionRunStatus } from '../enums/prediction-run-status.enum';

@Schema({ timestamps: true, collection: 'predictions_engine_runs' })
export class PredictionRun {
  @Prop({ required: true, trim: true, index: true })
  runId!: string;

  @Prop({ required: true, trim: true, index: true })
  eventId!: string;

  @Prop({ required: true, trim: true, lowercase: true, index: true })
  leagueId!: string;

  @Prop({ required: true, type: Date, index: true })
  fixtureDate!: Date;

  /** Exact retention deadline copied from the canonical Sports fixture. */
  @Prop({ type: Date })
  retentionExpiresAt?: Date | null;

  @Prop({
    required: true,
    type: String,
    enum: Object.values(PredictionRunStatus),
    index: true,
  })
  status!: PredictionRunStatus;

  @Prop({ required: true, trim: true })
  modelVersion!: string;

  /** Exact Sports fixture revision used by this prediction run. */
  @Prop({ type: Number, min: 0, default: 0 })
  fixtureSourceRevision!: number;

  @Prop({ type: String, trim: true })
  sourceRevisionFingerprint?: string;

  /** The run must begin no earlier than kickoff minus 72 hours. */
  @Prop({ type: Date, index: true })
  predictionCheckpointAt?: Date;

  /** Immutable Grivit T-80 ledger reference consumed by the run. */
  @Prop({ type: String, trim: true })
  oddsCheckpointId?: string;

  @Prop({ type: Date })
  oddsCheckpointAt?: Date;

  @Prop({ type: Date })
  generatedAt?: Date;

  @Prop({ required: true, type: Date, index: true })
  startedAt!: Date;

  @Prop({ type: Date, index: true })
  completedAt?: Date;

  @Prop({ type: Number, min: 0 })
  durationMs?: number;

  @Prop({ type: Number, default: 0 })
  totalMarkets!: number;

  @Prop({ type: Number, default: 0 })
  calculatedMarkets!: number;

  @Prop({ type: Number, default: 0 })
  partialMarkets!: number;

  @Prop({ type: Number, default: 0 })
  unavailableMarkets!: number;

  @Prop({ type: Number, default: 0 })
  failedMarkets!: number;

  @Prop({ type: Number, default: 0 })
  totalSelections!: number;

  @Prop({ type: Number, default: 0 })
  calculatedSelections!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  persistedMarketDocuments!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  preservedMarketDocuments!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  persistenceBatches!: number;

  @Prop({ type: Number, min: 0, max: 98 })
  generalConfidence?: number;

  @Prop({ type: Number, min: 0 })
  expectedHomeGoals?: number;

  @Prop({ type: Number, min: 0 })
  expectedAwayGoals?: number;

  @Prop({ type: Number, min: 0, max: 1 })
  oddsCoverage?: number;

  @Prop({ type: Number, min: 0, max: 1 })
  dataQuality?: number;

  @Prop({ type: [String], default: [] })
  diagnostics!: string[];

  @Prop({ type: String })
  errorMessage?: string;
}
export type PredictionRunDocument = HydratedDocument<PredictionRun>;
export const PredictionRunSchema = SchemaFactory.createForClass(PredictionRun);
PredictionRunSchema.index({ eventId: 1, startedAt: -1 });
PredictionRunSchema.index({ status: 1, startedAt: -1 });
PredictionRunSchema.index({ leagueId: 1, fixtureDate: 1 });





PredictionRunSchema.index(
  { retentionExpiresAt: 1 },
  { expireAfterSeconds: 0, name: 'ttl_prediction_run_retention' },
);


