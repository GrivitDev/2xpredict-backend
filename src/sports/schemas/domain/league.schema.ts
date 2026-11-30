import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

import type {
  SportsLeagueRecord,
  SportsLeagueSeasonRecord,
} from '../../interfaces/sports-core.interface';
import { SportsSourceMetadataSchema } from './embedded.schema';

export type SportsLeagueDocument = HydratedDocument<SportsLeague>;

@Schema({ _id: false })
export class SportsLeagueSeason implements SportsLeagueSeasonRecord {
  @Prop({ required: true, trim: true })
  id!: string;

  @Prop({ trim: true })
  espnId?: string;

  @Prop({ required: true, type: Number, index: true })
  year!: number;

  @Prop({ trim: true })
  displayName?: string;

  @Prop({ trim: true })
  shortDisplayName?: string;

  @Prop({ type: Date })
  startDate?: Date;

  @Prop({ type: Date })
  endDate?: Date;

  @Prop({ required: true, type: Boolean, default: false })
  isCurrent!: boolean;

  @Prop({ type: Object })
  rawPayload?: Record<string, unknown>;
}

export const SportsLeagueSeasonSchema =
  SchemaFactory.createForClass(SportsLeagueSeason);

@Schema({
  timestamps: true,
  collection: 'sports_leagues',
  versionKey: false,
})
export class SportsLeague
  implements Omit<SportsLeagueRecord, 'createdAt' | 'updatedAt'>
{
  @Prop({ required: true, unique: true, trim: true })
  id!: string;

  @Prop({ required: true, unique: true, trim: true })
  espnId!: string;

  @Prop({ required: true, unique: true, trim: true, lowercase: true })
  slug!: string;

  @Prop({ required: true, trim: true, index: true })
  name!: string;

  @Prop({ trim: true })
  displayName?: string;

  @Prop({ trim: true })
  abbreviation?: string;

  @Prop({
    required: true,
    type: String,
    enum: ['LEAGUE', 'CLUB_COMPETITION', 'INTERNATIONAL'],
  })
  type!: SportsLeagueRecord['type'];

  @Prop({
    required: true,
    type: String,
    enum: [
      'NIGERIA',
      'AFRICA',
      'EUROPE',
      'SOUTH_AMERICA',
      'NORTH_AMERICA',
      'ASIA',
      'OCEANIA',
      'WORLD',
    ],
  })
  region!: SportsLeagueRecord['region'];

  @Prop({ trim: true, index: true })
  country?: string;

  @Prop({ trim: true })
  logo?: string;

  @Prop({ required: true, type: Boolean, default: true, index: true })
  isActive!: boolean;

  @Prop({ type: [SportsLeagueSeasonSchema], default: [] })
  seasons!: SportsLeagueSeasonRecord[];

  @Prop({ type: Object })
  rawPayload?: Record<string, unknown>;

  @Prop({ required: true, type: SportsSourceMetadataSchema })
  source!: SportsLeagueRecord['source'];

  createdAt?: Date;
  updatedAt?: Date;
}

export const SportsLeagueSchema = SchemaFactory.createForClass(SportsLeague);
SportsLeagueSchema.index({ isActive: 1, region: 1, type: 1, name: 1 });
SportsLeagueSchema.index({ 'seasons.year': 1, 'seasons.isCurrent': 1 });


