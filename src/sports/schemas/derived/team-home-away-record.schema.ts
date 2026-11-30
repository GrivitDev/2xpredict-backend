import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

import type { SportsTeamHomeAwayRecord } from '../../interfaces/sports-derived-data.interface';

@Schema({ _id: false })
export class SportsTeamHomeAwaySplitEmbedded {
  @Prop({ required: true, type: Number, min: 0 })
  played!: number;

  @Prop({ required: true, type: Number, min: 0 })
  won!: number;

  @Prop({ required: true, type: Number, min: 0 })
  drawn!: number;

  @Prop({ required: true, type: Number, min: 0 })
  lost!: number;

  @Prop({ required: true, type: Number, min: 0 })
  goalsFor!: number;

  @Prop({ required: true, type: Number, min: 0 })
  goalsAgainst!: number;
}
export const SportsTeamHomeAwaySplitSchema = SchemaFactory.createForClass(SportsTeamHomeAwaySplitEmbedded);

export type SportsTeamHomeAwayRecordDocument = HydratedDocument<SportsTeamHomeAwayRecordModel>;

@Schema({ timestamps: true, collection: 'sports_team_home_away_records', versionKey: false })
export class SportsTeamHomeAwayRecordModel implements SportsTeamHomeAwayRecord {
  @Prop({ required: true, unique: true, trim: true })
  id!: string;

  @Prop({ required: true, trim: true, index: true })
  teamId!: string;

  @Prop({ required: true, trim: true, index: true })
  competitionId!: string;

  @Prop({ required: true, trim: true, index: true })
  seasonId!: string;

  @Prop({ required: true, type: SportsTeamHomeAwaySplitSchema })
  home!: SportsTeamHomeAwayRecord['home'];

  @Prop({ required: true, type: SportsTeamHomeAwaySplitSchema })
  away!: SportsTeamHomeAwayRecord['away'];

  @Prop({ type: Object }) last5Home?: SportsTeamHomeAwayRecord['last5Home'];
  @Prop({ type: Object }) last10Home?: SportsTeamHomeAwayRecord['last10Home'];
  @Prop({ type: Object }) last5Away?: SportsTeamHomeAwayRecord['last5Away'];
  @Prop({ type: Object }) last10Away?: SportsTeamHomeAwayRecord['last10Away'];

  @Prop({ type: [Object], default: [] })
  recentHomeMatches?: Array<Record<string, unknown>>;

  @Prop({ type: [Object], default: [] })
  recentAwayMatches?: Array<Record<string, unknown>>;

  @Prop({ type: Object, default: {} })
  metrics?: Record<string, unknown>;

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

export const SportsTeamHomeAwayRecordSchema = SchemaFactory.createForClass(SportsTeamHomeAwayRecordModel);
SportsTeamHomeAwayRecordSchema.index({ teamId: 1, competitionId: 1, seasonId: 1 }, { unique: true });



