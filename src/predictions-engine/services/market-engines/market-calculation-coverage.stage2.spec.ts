import { FOOTBALL_MARKET_CATALOG } from '../../catalog/football-market-catalog';
import { PredictionSource } from '../../enums/prediction-source.enum';
import { PredictionStatus } from '../../enums/prediction-status.enum';
import { MarketPredictionCalculationService } from '../market-prediction-calculation.service';
import { MarketStatForecastService } from '../market-stat-forecast.service';
import { ResultMarketEngine } from './result-market.engine';
import { GoalsMarketEngine } from './goals-market.engine';
import { PeriodMarketEngine } from './period-market.engine';
import { HandicapMarketEngine } from './handicap-market.engine';
import { StatisticsMarketEngine } from './statistics-market.engine';

describe('Prediction market calculation Stage 2 coverage', () => {
  it('calculates selections for all 51 canonical markets using the registered market engines', () => {
    const confidence = {
      calculate: jest.fn().mockReturnValue({
        confidence: 68,
        evidenceConfidence: 54,
        dataQuality: 0.62,
        signals: {},
        notes: [],
        evidenceLevel: 'DEVELOPING',
      }),
    };
    const odds = {
      extractSelectionPrice: jest.fn().mockReturnValue({
        decimalOdds: 2.15,
        predictionReady: true,
        fairOdds: 2.05,
        source: PredictionSource.ESTIMATED_ODDS,
        priceType: 'ESTIMATED',
        updatedAt: new Date('2026-11-30T12:00:00.000Z'),
        oddsBasis: 'HISTORICAL_ONLY',
        oddsCalculationMethod: 'GRIVIT_MODEL',
        provider: null,
        bookmaker: 'Grivit',
      }),
    };
    const calibration = {
      adjustProbability: jest.fn((_market: string, probability: number) => ({
        probability,
        reliabilityScore: 0,
        adjusted: false,
        sampleSize: 0,
      })),
    };

    const engine = new MarketPredictionCalculationService(
      confidence as any,
      odds as any,
      calibration as any,
      new ResultMarketEngine(),
      new GoalsMarketEngine(),
      new PeriodMarketEngine(),
      new HandicapMarketEngine(),
      new StatisticsMarketEngine(new MarketStatForecastService()),
      {} as any,
      {} as any,
      {} as any,
    );

    const fixtureDate = new Date('2026-12-03T16:00:00.000Z');
    const context: any = {
      fixture: {
        eventId: 'fixture-all-markets-stage2',
        leagueId: 'league-1',
        fixtureDate,
        live: false,
        homeTeamId: 'team-home',
        awayTeamId: 'team-away',
      },
      homeTeam: { id: 'team-home', name: 'Home FC' },
      awayTeam: { id: 'team-away', name: 'Away FC' },
      storedOdds: [],
      teamStatisticsAggregates: {
        home: {
          statistics: [
            { key: 'wonCorners', name: 'Corners', average: 5.8, sampleSize: 2 },
            { key: 'totalShots', name: 'Shots', average: 12.4, sampleSize: 2 },
            { key: 'shotsOnTarget', name: 'Shots on Target', average: 4.2, sampleSize: 2 },
            { key: 'yellowCards', name: 'Yellow Cards', average: 1.7, sampleSize: 2 },
            { key: 'redCards', name: 'Red Cards', average: 0.1, sampleSize: 2 },
            { key: 'foulsCommitted', name: 'Fouls', average: 10.8, sampleSize: 2 },
            { key: 'offsides', name: 'Offsides', average: 1.4, sampleSize: 2 },
          ],
        },
        away: {
          statistics: [
            { key: 'wonCorners', name: 'Corners', average: 4.3, sampleSize: 2 },
            { key: 'totalShots', name: 'Shots', average: 10.9, sampleSize: 2 },
            { key: 'shotsOnTarget', name: 'Shots on Target', average: 3.5, sampleSize: 2 },
            { key: 'yellowCards', name: 'Yellow Cards', average: 1.9, sampleSize: 2 },
            { key: 'redCards', name: 'Red Cards', average: 0.1, sampleSize: 2 },
            { key: 'foulsCommitted', name: 'Fouls', average: 11.2, sampleSize: 2 },
            { key: 'offsides', name: 'Offsides', average: 1.6, sampleSize: 2 },
          ],
        },
      },
      sportsDataAgeHours: 2,
      summaryAvailable: true,
      hasOdds: true,
      hasHeadToHead: true,
      hasLastFive: true,
      hasStandings: false,
      hasPlayerAppearanceEvidence: false,
      historicalFixtures: [],
      leagueFixtures: [],
      homeAwayRecords: {},
      scoringRecords: {},
      currentMatchStatistics: [],
      currentTimeline: [],
    };

    const expectedGoals: any = {
      home: 1.62,
      away: 1.13,
      leagueHomeAverage: 1.45,
      leagueAwayAverage: 1.15,
      homeSamples: 2,
      awaySamples: 2,
      leagueSamples: 24,
      homeFirstHalfGoalShare: 0.45,
      awayFirstHalfGoalShare: 0.45,
      observedPeriodSplit: false,
      homePeriodSplitSamples: 2,
      awayPeriodSplitSamples: 1,
      calculationMethod: 'Sparse-history regularized Poisson model',
      independentEvidenceAvailable: true,
      evidenceLevel: 'DEVELOPING',
      historicalHeadToHeadMatches: 1,
      homeRecentFormSamples: 2,
      awayRecentFormSamples: 2,
      standingsStrengthAvailable: false,
      evidence: ['Two available historical matches were used.'],
    };

    const matrix = (homeMean: number, awayMean: number, max = 8): number[][] => {
      const pmf = (mean: number, goals: number) => {
        let factorial = 1;
        for (let i = 2; i <= goals; i += 1) factorial *= i;
        return Math.exp(-mean) * mean ** goals / factorial;
      };
      const home = Array.from({ length: max + 1 }, (_, goals) => pmf(homeMean, goals));
      const away = Array.from({ length: max + 1 }, (_, goals) => pmf(awayMean, goals));
      const values = home.map((h) => away.map((a) => h * a));
      const total = values.flat().reduce((sum, value) => sum + value, 0);
      return values.map((row) => row.map((value) => value / total));
    };

    const input: any = {
      context,
      expectedGoals,
      scoreMatrix: matrix(expectedGoals.home, expectedGoals.away),
      firstHalfMatrix: matrix(expectedGoals.home * 0.45, expectedGoals.away * 0.45),
      secondHalfMatrix: matrix(expectedGoals.home * 0.55, expectedGoals.away * 0.55),
      marketOdds: null,
      modelVersion: '2XP-STAGE2',
    };

    const calculations = engine.calculateAll(input);
    expect(FOOTBALL_MARKET_CATALOG).toHaveLength(51);
    expect(calculations).toHaveLength(51);

    const missing = calculations
      .filter((market) => market.status !== PredictionStatus.CALCULATED)
      .map((market) => `${String(market.marketKey)}:${market.unavailableReason ?? market.status}`);
    expect(missing).toEqual([]);

    for (const market of calculations) {
      expect(market.selections.length).toBeGreaterThan(0);
      expect(market.selections.every((selection) =>
        selection.status === PredictionStatus.CALCULATED
        && Number.isFinite(Number(selection.probability))
        && Number(selection.probability) >= 0
        && Number(selection.probability) <= 1
        && selection.oddsPredictionReady === true,
      )).toBe(true);
    }
    expect(odds.extractSelectionPrice).toHaveBeenCalled();

    const priorOnlyCalculations = engine.calculateAll({
      ...input,
      context: {
        ...context,
        teamStatisticsAggregates: { home: null, away: null },
      },
    } as any);
    expect(priorOnlyCalculations).toHaveLength(51);
    expect(priorOnlyCalculations.every((market) =>
      market.status === PredictionStatus.CALCULATED
      && market.selections.length > 0
      && market.selections.every((selection) =>
        selection.status === PredictionStatus.CALCULATED
        && Number.isFinite(Number(selection.probability))
        && Number(selection.probability) >= 0
        && Number(selection.probability) <= 1,
      ),
    )).toBe(true);
  });
});

