import { FOOTBALL_MARKET_CATALOG } from '../catalog/football-market-catalog';
import { OddsPricingEngineService } from './odds-pricing-engine.service';

const makeReadiness = (overrides: Record<string, unknown> = {}) => ({
  fixtureId: 'fixture-1',
  competitionId: 'competition-1',
  checkedAt: new Date(),
  fixtureEligible: true,
  scoreMatrix: { ready: false },
  periodMatrix: { ready: false },
  goalOrderMarkets: { ready: false },
  teamStatistics: {},
  timeline: { ready: false },
  eventMarkets: {},
  playerMarkets: { pricingSupported: false },
  sourceComputedAt: {},
  ...overrides,
}) as any;

const makeStatAggregate = (sampleSize = 2) => ({
  fixturesWithStatistics: sampleSize,
  statistics: [
    { key: 'wonCorners', name: 'Corners', average: 5.1, sampleSize },
    { key: 'totalShots', name: 'Shots', average: 12.2, sampleSize },
    { key: 'shotsOnTarget', name: 'Shots on Target', average: 4.4, sampleSize },
    { key: 'yellowCards', name: 'Yellow Cards', average: 1.8, sampleSize },
    { key: 'redCards', name: 'Red Cards', average: 0.1, sampleSize },
    { key: 'foulsCommitted', name: 'Fouls', average: 11.5, sampleSize },
    { key: 'offsides', name: 'Offsides', average: 1.7, sampleSize },
  ],
});

const makeContext = (overrides: Record<string, unknown> = {}) => ({
  match: {
    fixture: {
      id: 'fixture-1',
      competitionId: 'competition-1',
      competitors: [
        { teamId: 'team:home', homeAway: 'HOME' },
        { teamId: 'team:away', homeAway: 'AWAY' },
      ],
    },
    homeTeam: { displayName: 'Home FC' },
    awayTeam: { displayName: 'Away FC' },
  },
  homeScoring: null,
  awayScoring: null,
  homeAwayRecord: null,
  awayAwayRecord: null,
  competitionScoring: null,
  homeStatistics: null,
  awayStatistics: null,
  homeTeamData: null,
  awayTeamData: null,
  headToHead: null,
  readiness: makeReadiness(),
  ...overrides,
} as any);

describe('OddsPricingEngineService best-effort pricing', () => {
  const engine = new OddsPricingEngineService();

  it('prices every configured market from priors even when all readiness matrices are false', () => {
    const prices = engine.calculate(makeContext());
    const marketIds = new Set(prices.map((price) => price.marketId));

    expect(marketIds.size).toBe(51);
    for (const market of FOOTBALL_MARKET_CATALOG) {
      expect(marketIds.has(market.id)).toBe(true);
    }
    expect(prices.every((price) => price.predictionReady)).toBe(true);
    expect(prices.every((price) => Number.isFinite(price.fairOdds) && price.fairOdds > 1)).toBe(true);
    expect(prices.every((price) => price.oddsBasis === 'PRIOR_ONLY' || price.oddsBasis === 'HISTORICAL_ONLY')).toBe(true);
  });

  it('uses two historical matches without applying a minimum-sample or data-quality gate', () => {
    const aggregate = makeStatAggregate(2);
    const prices = engine.calculate(makeContext({
      homeScoring: { fixturesPlayed: 2, averageGoalsFor: 1.8, averageGoalsAgainst: 1.1 },
      awayScoring: { fixturesPlayed: 2, averageGoalsFor: 1.3, averageGoalsAgainst: 1.5 },
      homeStatistics: aggregate,
      awayStatistics: aggregate,
    }));

    const twoSampleMarkets = prices.filter((price) => [
      'TOTAL_CORNERS_OVER_UNDER',
      'TOTAL_SHOTS_OVER_UNDER',
      'TOTAL_SHOTS_ON_TARGET_OVER_UNDER',
      'TOTAL_CARDS_OVER_UNDER',
    ].includes(price.marketId));

    expect(prices.some((price) => price.marketId === 'MATCH_RESULT' && price.sampleSize === 2)).toBe(true);
    expect(twoSampleMarkets.length).toBeGreaterThan(0);
    expect(twoSampleMarkets.every((price) => price.sampleSize === 2 && price.predictionReady)).toBe(true);
  });

  it('uses statistic priors for markets whose team-stat aggregates are missing', () => {
    const prices = engine.calculate(makeContext());
    const statisticalMarketIds = new Set(prices
      .filter((price) => FOOTBALL_MARKET_CATALOG.find((market) => market.id === price.marketId)?.family === 'STATISTICS')
      .map((price) => price.marketId));

    expect(statisticalMarketIds.size).toBe(16);
    expect(prices.filter((price) => statisticalMarketIds.has(price.marketId)).every((price) => price.sampleSize === 0 && price.oddsBasis === 'PRIOR_ONLY')).toBe(true);
  });


  it('recognizes the canonical Sports aggregate key cornersFor', () => {
    const homeStatistics = {
      fixturesWithStatistics: 2,
      statistics: [{ key: 'cornersFor', name: 'wonCorners', average: 7, sampleSize: 2 }],
    };
    const awayStatistics = {
      fixturesWithStatistics: 2,
      statistics: [{ key: 'cornersFor', name: 'wonCorners', average: 4, sampleSize: 2 }],
    };
    const prices = engine.calculate(makeContext({ homeStatistics, awayStatistics }));
    const cornerPrice = prices.find((price) =>
      price.marketId === 'TOTAL_CORNERS_OVER_UNDER' && price.selectionKey === 'OVER_9_5',
    );

    expect(cornerPrice).toBeDefined();
    expect(cornerPrice?.sampleSize).toBe(2);
    expect(cornerPrice?.oddsBasis).toBe('HISTORICAL_ONLY');
  });

  it('falls back to completed fixture scores when team form projections are absent', () => {
    const completedFixtures = (teamId: string, opponentId: string, score: number, against: number) =>
      Array.from({ length: 2 }, (_, index) => ({
        id: `${teamId}-fixture-${index}`,
        competitionId: 'competition-1',
        kickoffAt: new Date(Date.UTC(2026, 10, 20 - index)),
        completedAt: new Date(Date.UTC(2026, 10, 20 - index)),
        status: { state: 'COMPLETED', isFinal: true },
        competitors: [
          { teamId, homeAway: 'HOME', score },
          { teamId: opponentId, homeAway: 'AWAY', score: against },
        ],
        periodScores: [
          { teamId, period: 1, score: Math.min(score, 1) },
          { teamId, period: 2, score: Math.max(0, score - 1) },
        ],
      }));

    const prices = engine.calculate(makeContext({
      homeTeamData: { form: [], recentFixtures: completedFixtures('team:home', 'opponent-1', 2, 1) },
      awayTeamData: { form: [], recentFixtures: completedFixtures('team:away', 'opponent-2', 1, 2) },
    }));
    const matchResult = prices.find((price) => price.marketId === 'MATCH_RESULT');

    expect(matchResult).toBeDefined();
    expect(matchResult?.sampleSize).toBe(2);
    expect(matchResult?.oddsBasis).toBe('HISTORICAL_ONLY');
  });

  it('keeps statistic coverage independent when one statistic is missing', () => {
    const aggregate = {
      fixturesWithStatistics: 2,
      statistics: [{ key: 'totalShots', name: 'totalShots', average: 13, sampleSize: 2 }],
    };
    const prices = engine.calculate(makeContext({
      homeStatistics: aggregate,
      awayStatistics: aggregate,
    }));
    const shotMarket = prices.find((price) => price.marketId === 'TOTAL_SHOTS_OVER_UNDER');
    const cornerMarket = prices.find((price) => price.marketId === 'TOTAL_CORNERS_OVER_UNDER');

    expect(shotMarket?.oddsBasis).toBe('HISTORICAL_ONLY');
    expect(shotMarket?.sampleSize).toBe(2);
    expect(cornerMarket?.oddsBasis).toBe('PRIOR_ONLY');
    expect(cornerMarket?.sampleSize).toBe(0);
  });

  it('prices every selection in all 51 canonical markets exactly once', () => {
    const prices = engine.calculate(makeContext());
    const coverage = engine.getCalculationCoverage(prices);
    const uniqueKeys = new Set(prices.map((price) =>
      `${price.marketId}:${price.selectionKey}:${price.line ?? '-'}`,
    ));

    expect(coverage).toMatchObject({
      expectedMarkets: 51,
      fullyPricedMarkets: 51,
      partiallyPricedMarkets: 0,
      unpricedMarkets: 0,
      pricedSelections: coverage.expectedSelections,
      missingSelections: 0,
      duplicatePriceRows: 0,
      unexpectedPriceRows: 0,
      complete: true,
    });
    expect(coverage.expectedSelections).toBe(392);
    expect(prices).toHaveLength(392);
    expect(uniqueKeys.size).toBe(prices.length);
    expect(prices.every((price) =>
      Number.isFinite(price.fairProbability)
      && price.fairProbability > 0
      && price.fairProbability < 1
      && Number.isFinite(price.fairOdds)
      && price.fairOdds > 1
      && Number.isFinite(price.dataQuality)
      && price.dataQuality >= 0
      && price.dataQuality <= 1
      && Number.isFinite(price.sampleSize)
      && price.sampleSize >= 0,
    )).toBe(true);
  });

  it('reports missing selections without blocking or changing valid prices', () => {
    const prices = engine.calculate(makeContext());
    const partial = prices.filter((price) => price.marketId !== 'HALF_TIME_FULL_TIME');
    const coverage = engine.getCalculationCoverage(partial);
    const halfTimeFullTime = coverage.markets.find((market) => market.marketId === 'HALF_TIME_FULL_TIME');

    expect(coverage.complete).toBe(false);
    expect(coverage.fullyPricedMarkets).toBe(50);
    expect(coverage.unpricedMarkets).toBe(1);
    expect(halfTimeFullTime).toMatchObject({
      expectedSelections: 9,
      pricedSelections: 0,
      complete: false,
    });
    expect(halfTimeFullTime?.missingSelections).toHaveLength(9);
    expect(partial).toHaveLength(prices.length - 9);
  });

  it('keeps mutually exclusive score and period outcomes internally consistent', () => {
    const prices = engine.calculate(makeContext());
    const probabilityTotal = (marketId: string) => prices
      .filter((price) => price.marketId === marketId)
      .reduce((sum, price) => sum + price.fairProbability, 0);

    for (const marketId of [
      'MATCH_RESULT',
      'HALF_TIME_RESULT',
      'SECOND_HALF_RESULT',
      'HALF_TIME_FULL_TIME',
      'CORRECT_SCORE',
      'HALF_TIME_CORRECT_SCORE',
      'EXACT_TOTAL_GOALS',
      'TOTAL_GOALS_RANGE',
      'WINNING_MARGIN',
      'MOST_GOALS_HALF',
      'TOTAL_CORNERS_ODD_EVEN',
      'CORNER_MATCH_RESULT',
    ]) {
      expect(probabilityTotal(marketId)).toBeCloseTo(1, 4);
    }
  });

  it('produces complementary over and under prices for every configured line', () => {
    const prices = engine.calculate(makeContext());
    const overUnderMarkets = FOOTBALL_MARKET_CATALOG.filter(
      (market) => market.selectionMode === 'OVER_UNDER',
    );

    for (const market of overUnderMarkets) {
      for (const line of market.lines ?? []) {
        const slug = String(line).replace('-', 'MINUS_').replace('.', '_');
        const over = prices.find((price) =>
          price.marketId === market.id && price.selectionKey === `OVER_${slug}` && price.line === line,
        );
        const under = prices.find((price) =>
          price.marketId === market.id && price.selectionKey === `UNDER_${slug}` && price.line === line,
        );

        expect(over).toBeDefined();
        expect(under).toBeDefined();
        expect((over?.fairProbability ?? 0) + (under?.fairProbability ?? 0)).toBeCloseTo(1, 4);
      }
    }
  });

  it('records sparse historical evidence per statistical market without cross-market blocking', () => {
    const homeStatistics = {
      fixturesWithStatistics: 2,
      statistics: [
        { key: 'wonCorners', name: 'Corners', average: 6.5, sampleSize: 2 },
        { key: 'totalShots', name: 'Shots', average: 13, sampleSize: 2 },
      ],
    };
    const awayStatistics = {
      fixturesWithStatistics: 1,
      statistics: [
        { key: 'wonCorners', name: 'Corners', average: 4.5, sampleSize: 1 },
      ],
    };
    const prices = engine.calculate(makeContext({ homeStatistics, awayStatistics }));
    const coverage = engine.getCalculationCoverage(prices);

    expect(coverage.complete).toBe(true);
    expect(prices.find((price) => price.marketId === 'TOTAL_CORNERS_OVER_UNDER')?.sampleSize).toBe(2);
    expect(prices.find((price) => price.marketId === 'TOTAL_CORNERS_OVER_UNDER')?.oddsBasis).toBe('HISTORICAL_ONLY');
    expect(prices.find((price) => price.marketId === 'TOTAL_SHOTS_OVER_UNDER')?.sampleSize).toBe(2);
    expect(prices.find((price) => price.marketId === 'TOTAL_SHOTS_OVER_UNDER')?.oddsBasis).toBe('HISTORICAL_ONLY');
    expect(prices.find((price) => price.marketId === 'TOTAL_SHOTS_ON_TARGET_OVER_UNDER')?.sampleSize).toBe(0);
    expect(prices.find((price) => price.marketId === 'TOTAL_SHOTS_ON_TARGET_OVER_UNDER')?.oddsBasis).toBe('PRIOR_ONLY');
  });

  it('keeps invalid or ineligible fixtures out of pricing', () => {
    const noAwayTeam = makeContext({
      match: {
        fixture: {
          id: 'fixture-invalid',
          competitionId: 'competition-1',
          competitors: [{ teamId: 'team:home', homeAway: 'HOME' }],
        },
      },
    });
    expect(engine.calculate(noAwayTeam)).toHaveLength(0);
    expect(engine.calculate(makeContext({ readiness: { fixtureEligible: false } }))).toHaveLength(0);
  });
});

