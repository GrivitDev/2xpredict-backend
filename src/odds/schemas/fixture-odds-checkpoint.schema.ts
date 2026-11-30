import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type FixtureOddsCheckpointDocument = HydratedDocument<FixtureOddsCheckpoint>;

/**
 * One immutable Grivit pricing checkpoint per Sports fixture. The header is
 * committed only after all quote rows have been persisted successfully.
 * Consumers must ignore quote rows until this record is COMPLETE.
 */
@Schema({ timestamps: true, collection: 'sports_fixture_odds_checkpoints', versionKey: false })
export class FixtureOddsCheckpoint {
  @Prop({ required: true, trim: true })
  eventId!: string;

  @Prop({ required: true, trim: true, index: true })
  checkpointId!: string;

  @Prop({ required: true, type: Date, index: true })
  expectedKickoffAt!: Date;

  @Prop({ required: true, type: Date, index: true })
  checkpointAt!: Date;

  @Prop({ required: true, type: String, enum: ['PENDING', 'PRICING', 'COMPLETE', 'FAILED'], default: 'PENDING', index: true })
  status!: 'PENDING' | 'PRICING' | 'COMPLETE' | 'FAILED';

  @Prop({ type: String, trim: true })
  ownerId?: string;

  @Prop({ type: Date, index: true })
  leaseExpiresAt?: Date;

  @Prop({ type: Number, min: 0, default: 0 })
  attempts!: number;

  @Prop({ type: Number, min: 0, default: 0 })
  selectionCount!: number;

  @Prop({ type: Number, min: 0 })
  fixtureSourceRevision?: number;

  @Prop({ type: String, trim: true })
  sourceDataHash?: string;

  @Prop({ type: String, trim: true })
  calculationVersion?: string;

  @Prop({ type: Date })
  startedAt?: Date;

  @Prop({ type: Date })
  completedAt?: Date;

  @Prop({ type: Date })
  failedAt?: Date;

  @Prop({ type: String })
  failureReason?: string;

  @Prop({ type: Date })
  expiresAt?: Date;

  createdAt!: Date;
  updatedAt!: Date;
}

export const FixtureOddsCheckpointSchema = SchemaFactory.createForClass(FixtureOddsCheckpoint);
FixtureOddsCheckpointSchema.index({ eventId: 1 }, { unique: true, name: 'uniq_fixture_odds_checkpoint_event' });
FixtureOddsCheckpointSchema.index({ status: 1, leaseExpiresAt: 1 }, { name: 'fixture_odds_checkpoint_lease' });
FixtureOddsCheckpointSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'ttl_fixture_odds_checkpoint_expiry' });


