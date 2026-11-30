import { SportsLeagueSchema } from './league.schema';

describe('SportsLeagueSchema Stage 1 contract', () => {
  it('uses the canonical sports_leagues collection', () => {
    expect(SportsLeagueSchema.options.collection).toBe('sports_leagues');
  });

  it('uniquely identifies league IDs, ESPN IDs and slugs', () => {
    const indexes = SportsLeagueSchema.indexes() as Array<[Record<string, number>, { unique?: boolean }]>;
    for (const field of ['id', 'espnId', 'slug']) {
      expect(
        indexes.some(([keys, options]) => keys[field] === 1 && options?.unique === true),
      ).toBe(true);
    }
  });

  it('embeds season snapshots rather than defining a season collection', () => {
    expect(SportsLeagueSchema.path('seasons')).toBeDefined();
    expect(SportsLeagueSchema.options.collection).not.toBe('sports_seasons');
  });
});


