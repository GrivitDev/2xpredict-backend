import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { PredictionQueueStatus } from '../enums/prediction-queue-status.enum';

@Schema({ timestamps: true, collection: 'predictions_engine_queue' })
export class PredictionQueue {
  @Prop({ required: true, unique: true, trim: true, index: true })
  eventId!: string;

  @Prop({ required: true, trim: true, lowercase: true, index: true })
  leagueId!: string;

  @Prop({ required: true, type: Date, index: true })
  fixtureDate!: Date;

  @Prop({
    required: true,
    type: String,
    enum: Object.values(PredictionQueueStatus),
    default: PredictionQueueStatus.PENDING,
    index: true,
  })
  status!: PredictionQueueStatus;

  @Prop({ type: Number, default: 0, index: true })
  priority!: number;

  @Prop({ type: Number, default: 0, min: 0 })
  attempts!: number;

  @Prop({ required: true, type: Date, default: Date.now, index: true })
  availableAt!: Date;

  @Prop({ type: Date })
  lockedAt?: Date;

  /** Token proving ownership of the currently active processing lease. */
  @Prop({ type: String, trim: true })
  lockToken?: string;

  @Prop({ type: Date })
  completedAt?: Date;

  /** Immutable scheduled market-generation checkpoint (kickoff minus 72 hours). */
  @Prop({ type: Date, index: true })
  predictionCheckpointAt?: Date;

  /** Grivit pricing checkpoint expected by this prediction job (kickoff minus 80 hours). */
  @Prop({ type: Date })
  oddsCheckpointAt?: Date;

  /** Committed Grivit checkpoint identity consumed by the prediction run. */
  @Prop({ type: String, trim: true })
  oddsCheckpointId?: string;

  /** Set once the fixture has received its immutable prediction generation. */
  @Prop({ type: Date })
  generatedAt?: Date;

  @Prop({ type: String, trim: true })
  generatedRunId?: string;

  /** Same expiry deadline as the retained Sports fixture. */
  @Prop({ type: Date })
  retentionExpiresAt?: Date;

  @Prop({ type: Date })
  summaryCollectedAt?: Date;

  @Prop({ type: Date })
  lastProcessedSummaryAt?: Date;

  /** Latest normalized Sports fixture revision observed by queue reconciliation. */
  @Prop({ type: Number, min: 0, default: 0 })
  fixtureSourceRevision?: number;

  /** Sports fixture revision consumed by the last successfully completed prediction run. */
  @Prop({ type: Number, min: 0 })
  lastProcessedFixtureSourceRevision?: number;

  /** Latest combined Sports source generation observed for this fixture. */
  @Prop({ type: String, trim: true })
  sourceRevisionFingerprint?: string;

  /** Combined Sports source generation consumed by the last completed run. */
  @Prop({ type: String, trim: true })
  lastProcessedSourceRevisionFingerprint?: string;

  /** A durable source/projection trigger requires market snapshots to be recalculated. */
  @Prop({ type: Boolean, default: false })
  forceRecalculation?: boolean;

  @Prop({ type: Date })
  oddsUpdatedAt?: Date;

  @Prop({ type: Date })
  lastProcessedOddsAt?: Date;

  @Prop({ type: String, trim: true })
  modelVersion?: string;

  @Prop({ type: String, trim: true })
  scoreSnapshot?: string;

  @Prop({ type: String, trim: true })
  lastProcessedScoreSnapshot?: string;

  @Prop({ type: String, default: 'INITIAL' })
  reason!: string;

  @Prop({ type: String })
  errorMessage?: string;

  @Prop({ type: Number, min: 0 })
  processingDurationMs?: number;

  @Prop({ type: Number, default: 0 })
  refreshCount!: number;

  /** A source/Odds update arrived while this fixture was being calculated. */
  @Prop({ type: Date, index: true })
  refreshRequestedAt?: Date;

  @Prop({ type: String, trim: true })
  refreshRequestedReason?: string;

  @Prop({ type: String, trim: true })
  sourceChangeEventId?: string;
}

export type PredictionQueueDocument = HydratedDocument<PredictionQueue>;

export const PredictionQueueSchema =
  SchemaFactory.createForClass(PredictionQueue);

/**
 * Supports the worker's due-job scan and its priority/fixture-date ordering.
 * predictionCheckpointAt remains individually indexed above for checkpoint
 * filtering, rather than interrupting the due-work compound index ordering.
 */
PredictionQueueSchema.index({
  status: 1,
  availableAt: 1,
  priority: -1,
  fixtureDate: 1,
});

PredictionQueueSchema.index({ status: 1, fixtureDate: 1 });

// Supports bounded stale-lease recovery, including legacy rows that fall back
// to the collection's timestamp-managed updatedAt field.
PredictionQueueSchema.index(
  { status: 1, lockedAt: 1, updatedAt: 1 },
  { name: 'idx_prediction_queue_stale_lease_recovery' },
);

PredictionQueueSchema.index(
  { retentionExpiresAt: 1 },
  { expireAfterSeconds: 0, name: 'ttl_prediction_queue_fixture_retention' },
);
