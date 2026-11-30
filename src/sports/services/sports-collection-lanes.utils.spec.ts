import {
  SPORTS_COLLECTION_LANE_NAMES,
  getFiveMinuteBucket,
  getLiveScoreboardShard,
  getUtcCalendarDate,
  isConfirmedFinalStatus,
} from './sports-collection-lanes.utils';

describe('canonical Sports collection lane contracts', () => {
  it('exposes exactly the agreed eight operational lanes', () => {
    expect(SPORTS_COLLECTION_LANE_NAMES).toHaveLength(8);
    expect(new Set(SPORTS_COLLECTION_LANE_NAMES).size).toBe(8);
    expect(SPORTS_COLLECTION_LANE_NAMES).toEqual(expect.arrayContaining([
      'LEAGUE_DISCOVERY',
      'PRE_MATCH_FIXTURES',
      'POST_MATCH_FIXTURES',
      'PRE_MATCH_SUMMARY',
      'POST_MATCH_SUMMARY',
      'POST_MATCH_YOUTUBE',
      'LIVE_SCOREBOARD_A',
      'LIVE_SCOREBOARD_B',
    ]));
  });

  it('uses UTC date keys and five-minute live buckets', () => {
    expect(getUtcCalendarDate(new Date('2026-11-27T23:59:00.000Z'))).toBe('2026-11-27');
    expect(getFiveMinuteBucket(new Date('2026-11-27T10:14:59.000Z')))
      .toBe(getFiveMinuteBucket(new Date('2026-11-27T10:10:00.000Z')));
    expect(getFiveMinuteBucket(new Date('2026-11-27T10:15:00.000Z')))
      .toBeGreaterThan(getFiveMinuteBucket(new Date('2026-11-27T10:14:59.000Z')));
  });

  it('assigns a league deterministically to one live worker shard', () => {
    expect(getLiveScoreboardShard('eng.1')).toBe(getLiveScoreboardShard('ENG.1'));
    expect(['A', 'B']).toContain(getLiveScoreboardShard('esp.1'));
    expect(() => getLiveScoreboardShard('')).toThrow();
  });

  it('recognizes only confirmed final states', () => {
    expect(isConfirmedFinalStatus({ isFinal: true })).toBe(true);
    expect(isConfirmedFinalStatus({ state: 'COMPLETED' })).toBe(true);
    expect(isConfirmedFinalStatus({ state: 'LIVE', isFinal: false })).toBe(false);
    expect(isConfirmedFinalStatus(null)).toBe(false);
  });
});


