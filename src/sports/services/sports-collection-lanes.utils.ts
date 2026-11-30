import { SportsCollectionLane } from '../interfaces/sports-collection-lane.interface';

export const SPORTS_COLLECTION_LANE_NAMES = Object.values(SportsCollectionLane);

export function getUtcCalendarDate(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error('A valid date is required to derive a UTC calendar date.');
  }
  return value.toISOString().slice(0, 10);
}

export function getFiveMinuteBucket(value: Date): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error('A valid date is required to derive a live scoreboard bucket.');
  }
  return Math.floor(value.getTime() / (5 * 60_000));
}

export function getLiveScoreboardShard(leagueId: string): 'A' | 'B' {
  const normalized = String(leagueId ?? '').trim().toLowerCase();
  if (!normalized) throw new Error('A league ID is required to select a live scoreboard shard.');
  let hash = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    hash = (hash * 31 + normalized.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 2 === 0 ? 'A' : 'B';
}

export function isConfirmedFinalStatus(status: unknown): boolean {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return false;
  const value = status as Record<string, unknown>;
  return value.isFinal === true || value.state === 'COMPLETED';
}


