import { PredictionDataService } from './prediction-data.service';

const kickoffAt = new Date('2026-12-08T16:00:00.000Z');
const completedAt = (daysBefore: number) =>
  new Date(kickoffAt.getTime() - daysBefore * 24 * 60 * 60_000);

const completedFixture = (
  id: string,
  homeTeamId: string,
  awayTeamId: string,
  homeScore: number,
  awayScore: number,
  daysBefore: number,
) => ({
  id,
  competitionId: 'competition-1',
  seasonId: 'season-2026',
  seasonYear: 2026,
  kickoffAt: completedAt(daysBefore),
  updatedAt: completedAt(daysBefore),
  status: { state: 'COMPLETED', isFinal: true },
  competitors: [
    { teamId: homeTeamId, homeAway: 'HOME', score: homeScore },
    { teamId: awayTeamId, homeAway: 'AWAY', score: awayScore },
  ],
  periodScores: [
    { teamId: homeTeamId, period: 1, score: Math.min(1, homeScore) },
    { teamId: homeTeamId, period: 2, score: Math.max(0, homeScore - 1) },
    { teamId: awayTeamId, period: 1, score: Math.min(1, awayScore) },
    { teamId: awayTeamId, period: 2, score: Math.max(0, awayScore - 1) },
  ],
  source: {
    provider: 'ESPN',
    endpoint: '/scoreboard',
    providerId: id,
    collectedAt: completedAt(daysBefore),
  },
});

describe('PredictionDataService shared score-model feature context', () => {
  it('loads score, period and Summary-derived statistical inputs while excluding invalid or post-kickoff history', async () => {
    const fixture: any = {
      id: 'fixture-target',
      espnEventId: 'fixture-target',
      competitionId: 'competition-1',
      seasonId: 'season-2026',
      seasonYear: 2026,
      kickoffAt,
      updatedAt: new Date('2026-12-08T08:00:00.000Z'),
      createdAt: new Date('2026-12-08T07:00:00.000Z'),
      status: { state: 'SCHEDULED', isFinal: false },
      competitors: [
        { teamId: 'team:home', homeAway: 'HOME', score: null, statistics: [] },
        { teamId: 'team:away', homeAway: 'AWAY', score: null, statistics: [] },
      ],
      periodScores: [],
      neutralSite: false,
      source: {
        provider: 'ESPN',
        endpoint: '/scoreboard',
        providerId: 'fixture-target',
        collectedAt: new Date('2026-12-08T08:00:00.000Z'),
        providerUpdatedAt: new Date('2026-12-08T08:00:00.000Z'),
      },
    };

    const validHomeHistory = completedFixture(
      'fixture-home-history', 'team:home', 'team:opponent-1', 2, 0, 7,
    );
    const validAwayHistory = completedFixture(
      'fixture-away-history', 'team:opponent-2', 'team:away', 1, 2, 9,
    );
    const futureFixture = {
      ...completedFixture('fixture-future', 'team:home', 'team:away', 4, 1, -1),
      kickoffAt: new Date(kickoffAt.getTime() + 60 * 60_000),
    };
    const incompleteFixture = {
      ...completedFixture('fixture-incomplete', 'team:home', 'team:away', 0, 0, 5),
      competitors: [
        { teamId: 'team:home', homeAway: 'HOME', score: 0 },
        { teamId: 'team:away', homeAway: 'AWAY', score: null },
      ],
    };
    const leagueFixture = completedFixture(
      'fixture-league-history', 'team:other-1', 'team:other-2', 3, 2, 12,
    );

    const homeData = {
      team: { id: 'team:home', displayName: 'Home FC', logo: 'home.png' },
      recentFixtures: [validHomeHistory, futureFixture, incompleteFixture],
      form: [],
    };
    const awayData = {
      team: { id: 'team:away', displayName: 'Away FC', logo: 'away.png' },
      recentFixtures: [validAwayHistory],
      form: [],
    };

    const sportsRead: any = {
      getFixture: jest.fn().mockResolvedValue(fixture),
      getTeamData: jest.fn()
        .mockResolvedValueOnce(homeData)
        .mockResolvedValueOnce(awayData),
      getTeamHomeAwayRecord: jest.fn().mockResolvedValue({
        teamId: 'team-id',
        computedAt: new Date(),
        home: { played: 5, goalsFor: 9, goalsAgainst: 4 },
        away: { played: 4, goalsFor: 5, goalsAgainst: 6 },
      }),
      getTeamScoringRecord: jest.fn().mockResolvedValue({
        fixturesPlayed: 8,
        averageGoalsFor: 1.5,
        averageGoalsAgainst: 1.1,
        computedAt: new Date(),
      }),
      getCompetitionScoringTotals: jest.fn().mockResolvedValue({
        fixturesPlayed: 35,
        homeGoals: 51,
        awayGoals: 39,
        computedAt: new Date(),
      }),
      getStandings: jest.fn().mockResolvedValue([]),
      getHeadToHead: jest.fn().mockResolvedValue({
        matches: [{
          fixtureId: 'fixture-h2h',
          kickoffAt: completedAt(80),
          homeTeamId: 'team:home',
          awayTeamId: 'team:away',
          homeScore: 1,
          awayScore: 1,
        }],
      }),
      getFixtures: jest.fn().mockResolvedValue({
        items: [leagueFixture, futureFixture, incompleteFixture],
        nextCursor: null,
      }),
      getCompetition: jest.fn().mockResolvedValue({
        id: 'competition-1', name: 'Test League', region: 'EUROPE',
      }),
      getTeamStatisticsAggregate: jest.fn()
        .mockResolvedValueOnce({
          teamId: 'team:home',
          calculatedAt: new Date('2026-12-08T07:00:00.000Z'),
          statistics: [{ key: 'wonCorners', name: 'Corners', average: 5.4, sampleSize: 2 }],
        })
        .mockResolvedValueOnce({
          teamId: 'team:away',
          calculatedAt: new Date('2026-12-08T07:00:00.000Z'),
          statistics: [{ key: 'wonCorners', name: 'Corners', average: 4.2, sampleSize: 2 }],
        }),
      getMatchFactsForFixtures: jest.fn().mockResolvedValue([
        {
          fixtureId: 'fixture-home-history',
          periodScores: [
            { teamId: 'team:home', period: 1, score: 2 },
            { teamId: 'team:home', period: 2, score: 0 },
          ],
        },
      ]),
    };

    const oddsService: any = {
      getFixturePrices: jest.fn().mockResolvedValue([
        { marketId: 'MATCH_RESULT', selectionKey: 'HOME_WIN', decimalOdds: 2.10, predictionReady: true, priceType: 'ESTIMATED', bookmaker: 'Grivit', pricingSource: 'GRIVIT_MODEL', oddsBasis: 'HISTORICAL_ONLY', oddsCalculationMethod: 'SPORTS_SCORE_MATRIX_POISSON', updatedAt: new Date('2026-12-08T07:30:00.000Z'), isFresh: true },
        { marketId: 'MATCH_RESULT', selectionKey: 'DRAW', decimalOdds: 3.25, predictionReady: true, priceType: 'ESTIMATED', bookmaker: 'Grivit', pricingSource: 'GRIVIT_MODEL', oddsBasis: 'HISTORICAL_ONLY', oddsCalculationMethod: 'SPORTS_SCORE_MATRIX_POISSON', updatedAt: new Date('2026-12-08T07:30:00.000Z'), isFresh: true },
        { marketId: 'MATCH_RESULT', selectionKey: 'AWAY_WIN', decimalOdds: 3.70, predictionReady: true, priceType: 'ESTIMATED', bookmaker: 'Grivit', pricingSource: 'GRIVIT_MODEL', oddsBasis: 'HISTORICAL_ONLY', oddsCalculationMethod: 'SPORTS_SCORE_MATRIX_POISSON', updatedAt: new Date('2026-12-08T07:30:00.000Z'), isFresh: true },
      ]),
    };
    const sportsRevisions: any = {
      getCurrentRevision: jest.fn().mockResolvedValue(3),
      getCurrentRevisions: jest.fn(async (_entity: string, ids: string[]) =>
        new Map(ids.map((id) => [id, 3])),
      ),
    };

    const service = new PredictionDataService(
      sportsRead,
      oddsService,
      sportsRevisions,
    );

    const context = await service.loadForPrediction(fixture.id);

    expect(context.fixture.eventId).toBe('fixture-target');
    expect(context.homeTeam.name).toBe('Home FC');
    expect(context.awayTeam.name).toBe('Away FC');
    expect(context.summaryAvailable).toBe(true);
    expect(context.historicalFixtures.map((row) => row.eventId)).toEqual(
      expect.arrayContaining([
        'fixture-home-history',
        'fixture-away-history',
        'fixture-league-history',
        'fixture-h2h',
      ]),
    );
    expect(context.historicalFixtures.some((row) =>
      row.eventId === 'fixture-future' || row.eventId === 'fixture-incomplete',
    )).toBe(false);
    expect(context.historicalFixtures.every((row) =>
      row.fixtureDate.getTime() < kickoffAt.getTime()
      && Number.isFinite(row.homeScore)
      && Number.isFinite(row.awayScore)
      && Boolean(row.homeTeamId)
      && Boolean(row.awayTeamId),
    )).toBe(true);
    expect(context.historicalFixtures.find((row) => row.eventId === 'fixture-home-history')?.periodScores)
      .toEqual(expect.arrayContaining([
        { teamId: 'team:home', period: 1, score: 2 },
        { teamId: 'team:home', period: 2, score: 0 },
      ]));

    expect(context.teamStatisticsAggregates.home?.statistics[0]).toMatchObject({
      key: 'wonCorners', average: 5.4, sampleSize: 2,
    });
    expect(context.teamStatisticsAggregates.away?.statistics[0]).toMatchObject({
      key: 'wonCorners', average: 4.2, sampleSize: 2,
    });
    expect(context.currentMatchStatistics).toEqual([]);
    expect(context.currentTimeline).toEqual([]);
    expect(context.hasPlayerAppearanceEvidence).toBe(false);
    expect(sportsRead.getTeamStatisticsAggregate).toHaveBeenNthCalledWith(
      1, 'team:home', 'competition-1', 'season-2026', 'HOME',
    );
    expect(sportsRead.getTeamStatisticsAggregate).toHaveBeenNthCalledWith(
      2, 'team:away', 'competition-1', 'season-2026', 'AWAY',
    );
    expect(context.hasOdds).toBe(true);
    expect(context.storedOdds).toHaveLength(3);
    expect(context.storedOdds?.[0]).toMatchObject({
      priceType: 'ESTIMATED', bookmaker: 'Grivit', pricingSource: 'GRIVIT_MODEL',
      oddsBasis: 'HISTORICAL_ONLY', predictionReady: true, isFresh: true,
    });
    expect(sportsRead.getTeamData).toHaveBeenNthCalledWith(
      1, 'team:home', 40, 'competition-1', 'season-2026',
    );
    expect(sportsRead.getTeamData).toHaveBeenNthCalledWith(
      2, 'team:away', 40, 'competition-1', 'season-2026',
    );
    expect(sportsRead.getFixtures).toHaveBeenCalledTimes(1);
    expect(sportsRead.getMatchFactsForFixtures).toHaveBeenCalledTimes(1);
    expect(oddsService.getFixturePrices).toHaveBeenCalledWith('fixture-target');
    expect(context.fixtureSourceRevision).toBe(3);
    expect(context.sourceRevisionFingerprint).toHaveLength(64);
  });

  it('fails closed when the fixture is not safely pre-match', async () => {
    const fixture: any = {
      id: 'fixture-started',
      competitionId: 'competition-1',
      kickoffAt: new Date(Date.now() - 60_000),
      status: { state: 'LIVE', isFinal: false },
      competitors: [
        { teamId: 'team:home', homeAway: 'HOME' },
        { teamId: 'team:away', homeAway: 'AWAY' },
      ],
    };
    const sportsRead: any = {
      getFixture: jest.fn().mockResolvedValue(fixture),
    };
    const service = new PredictionDataService(
      sportsRead,
      {} as any,
      {} as any,
    );

    await expect(service.loadForPrediction(fixture.id)).rejects.toThrow(
      /frozen at kickoff/i,
    );
  });
});


