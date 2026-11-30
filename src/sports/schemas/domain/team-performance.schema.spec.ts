import { SportsTeamPerformanceSchema } from './team-performance.schema';

describe('SportsTeamPerformanceSchema Stage 1 contract', () => {
  it('uses one canonical sports_team_performance document collection', () => {
    expect(SportsTeamPerformanceSchema.options.collection).toBe('sports_team_performance');
    expect(
      (SportsTeamPerformanceSchema.indexes() as Array<[Record<string, number>, { unique?: boolean }]>).some(
        ([keys, options]) => keys.teamId === 1 && options?.unique === true,
      ),
    ).toBe(true);
  });

  it('stores reusable match, form, metric and coverage sections', () => {
    for (const path of ['matches', 'form', 'metrics', 'coverage', 'teamIdentity']) {
      expect(SportsTeamPerformanceSchema.path(path)).toBeDefined();
    }
  });

  it('does not define defaults on individual metrics that would invent observations', () => {
    expect(SportsTeamPerformanceSchema.path('metrics')).toBeDefined();
    // Metrics are a sparse object. Only the aggregate builder may add a key
    // after observing the statistic in a real ESPN Summary payload.
    const metricsDefault = SportsTeamPerformanceSchema.path('metrics').options.default;
    expect(typeof metricsDefault === 'function' ? metricsDefault() : metricsDefault).toEqual({});
  });
});


