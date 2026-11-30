import {
  buildMatchIntelligenceContribution,
  canonicalMetricKey,
  hashIntelligenceContribution,
} from './sports-match-intelligence.utils';

const completedFixture = (overrides: Record<string, unknown> = {}) => ({
  id: 'fixture-1',
  competitionId: 'league:test',
  seasonId: 'season:2026',
  kickoffAt: new Date('2026-11-20T18:00:00.000Z'),
  updatedAt: new Date('2026-11-20T21:00:00.000Z'),
  status: { state: 'COMPLETED', isFinal: true },
  competitors: [
    { teamId: 'team:1', homeAway: 'HOME', score: 2, teamIdentity: { id: 'team:1', name: 'Home FC' } },
    { teamId: 'team:2', homeAway: 'AWAY', score: 1, teamIdentity: { id: 'team:2', name: 'Away FC' } },
  ],
  ...overrides,
});

const normalizedFacts = (overrides: Record<string, unknown> = {}) => ({
  revision: 2,
  normalizationHash: 'a'.repeat(64),
  matchResult: { homeScore: 2, awayScore: 1, isFinal: true, available: true, scoreSource: 'ESPN_SUMMARY' },
  periodScores: [],
  teamStatistics: [
    {
      teamId: 'team:1',
      espnTeamId: '101',
      side: 'HOME',
      statistics: [
        { canonicalKey: 'corners', providerKey: 'wonCorners', value: 6, unit: 'COUNT' },
        { canonicalKey: 'shots', providerKey: 'totalShots', value: 14, unit: 'COUNT' },
        { canonicalKey: 'yellowCards', providerKey: 'yellowCards', value: 2, unit: 'COUNT' },
        { canonicalKey: 'possession', providerKey: 'possessionPct', value: 57.4, unit: 'PERCENT' },
      ],
    },
    {
      teamId: 'team:2',
      espnTeamId: '202',
      side: 'AWAY',
      statistics: [
        { canonicalKey: 'corners', providerKey: 'wonCorners', value: 3, unit: 'COUNT' },
        { canonicalKey: 'shots', providerKey: 'totalShots', value: 8, unit: 'COUNT' },
        { canonicalKey: 'yellowCards', providerKey: 'yellowCards', value: 1, unit: 'COUNT' },
      ],
    },
  ],
  ...overrides,
});

const rawSummaryMetadata = {
  payloadHash: 'b'.repeat(64),
  revision: 3,
  lastCollectedAt: new Date('2026-11-20T21:00:00.000Z'),
};

describe('Sports match intelligence contribution builder', () => {
  it('builds team performance contributions from canonical SportsMatchFacts', () => {
    const contribution = buildMatchIntelligenceContribution(
      completedFixture() as any,
      normalizedFacts() as any,
      rawSummaryMetadata,
    );

    expect(contribution).not.toBeNull();
    expect(contribution?.teamContributions).toHaveLength(2);
    const home = contribution!.teamContributions.find((row) => row.teamId === 'team:1')!;
    const away = contribution!.teamContributions.find((row) => row.teamId === 'team:2')!;

    expect(home).toMatchObject({
      side: 'HOME', hasScore: true, hasSummary: true, hasStatistics: true,
      goalsFor: 2, goalsAgainst: 1, result: 'W',
    });
    expect(home.ownStatistics.cornersFor).toMatchObject({ key: 'cornersFor', providerKey: 'wonCorners', value: 6 });
    expect(home.ownStatistics.totalShots).toMatchObject({ value: 14 });
    expect(home.againstStatistics.cornersAgainst).toMatchObject({ value: 3 });
    expect(home.againstStatistics.totalShotsAgainst).toMatchObject({ value: 8 });
    expect(away.result).toBe('L');
    expect(contribution?.sourceRevision).toBeGreaterThanOrEqual(3);
    expect(contribution?.sourceHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('keeps numeric statistics when a completed fixture has no usable score', () => {
    const fixture = completedFixture({
      competitors: [
        { teamId: 'team:1', homeAway: 'HOME', score: null },
        { teamId: 'team:2', homeAway: 'AWAY', score: null },
      ],
    });
    const facts = normalizedFacts({
      matchResult: { homeScore: null, awayScore: null, isFinal: true, available: false, scoreSource: 'UNAVAILABLE' },
      teamStatistics: [
        { teamId: 'team:1', espnTeamId: '101', side: 'HOME', statistics: [
          { canonicalKey: 'corners', providerKey: 'wonCorners', value: 4, unit: 'COUNT' },
        ] },
      ],
    });
    const contribution = buildMatchIntelligenceContribution(fixture as any, facts as any, rawSummaryMetadata);

    expect(contribution?.hasScore).toBe(false);
    expect(contribution?.headToHead).toBeUndefined();
    expect(contribution?.teamContributions[0].ownStatistics.cornersFor).toMatchObject({ value: 4 });
    expect(contribution?.teamContributions[0].result).toBeUndefined();
  });

  it('does not create contributions for non-final fixtures', () => {
    const fixture = completedFixture({ status: { state: 'LIVE', isFinal: false } });
    expect(buildMatchIntelligenceContribution(fixture as any, normalizedFacts() as any, rawSummaryMetadata)).toBeNull();
  });

  it('retains numeric provider-only statistics using stable safe keys', () => {
    expect(canonicalMetricKey({ canonicalKey: null, providerKey: 'Total Tackles Won', value: 12, unit: 'COUNT' } as any))
      .toBe('totalTacklesWon');
    expect(canonicalMetricKey({ canonicalKey: 'fouls', providerKey: 'foulsCommitted', value: null, unit: 'COUNT' } as any))
      .toBeUndefined();
  });

  it('builds deterministic team-pair H2H records and retains Summary statistics', () => {
    const contribution = buildMatchIntelligenceContribution(
      completedFixture() as any,
      normalizedFacts() as any,
      rawSummaryMetadata,
    );
    expect(contribution?.headToHead).toMatchObject({
      teamAId: 'team:1',
      teamBId: 'team:2',
      homeTeamId: 'team:1',
      awayTeamId: 'team:2',
      teamAScore: 2,
      teamBScore: 1,
      teamAResult: 'W',
    });
    expect(contribution?.headToHead?.teamStatistics).toHaveLength(2);
    expect(contribution?.headToHead?.teamStatistics[0].statistics)
      .toContainEqual({ key: 'cornersFor', providerKey: 'wonCorners', value: 6 });
  });

  it('changes the source hash when Summary or normalized facts are revised', () => {
    const original = buildMatchIntelligenceContribution(
      completedFixture() as any,
      normalizedFacts() as any,
      rawSummaryMetadata,
    )!;
    const revised = buildMatchIntelligenceContribution(
      completedFixture() as any,
      normalizedFacts({ normalizationHash: 'c'.repeat(64), revision: 3 }) as any,
      { ...rawSummaryMetadata, payloadHash: 'd'.repeat(64), revision: 4 },
    )!;
    expect(revised.sourceHash).not.toBe(original.sourceHash);
    expect(hashIntelligenceContribution({ a: 1, b: 2 })).toBe(hashIntelligenceContribution({ b: 2, a: 1 }));
  });
});

