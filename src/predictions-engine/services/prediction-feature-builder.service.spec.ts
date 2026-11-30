import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import type {
  ExpectedGoalsModel,
  PredictionMatchContext,
} from '../interfaces/prediction-match-context.interface';
import { PredictionMathUtil } from '../utils/prediction-math.util';
import { PredictionFeatureBuilderService } from './prediction-feature-builder.service';

const expectedGoals: ExpectedGoalsModel = {
  home: 1.72,
  away: 1.08,
  leagueHomeAverage: 1.45,
  leagueAwayAverage: 1.15,
  homeSamples: 7,
  awaySamples: 6,
  leagueSamples: 42,
  homeFirstHalfGoalShare: 0.43,
  awayFirstHalfGoalShare: 0.46,
  observedPeriodSplit: true,
  homePeriodSplitSamples: 5,
  awayPeriodSplitSamples: 4,
  calculationMethod: 'test-model',
  independentEvidenceAvailable: true,
  evidenceLevel: 'STRONG',
  historicalHeadToHeadMatches: 3,
  homeRecentFormSamples: 5,
  awayRecentFormSamples: 5,
  standingsStrengthAvailable: true,
  evidence: ['test evidence'],
};

const context = {
  fixture: {
    eventId: 'fixture-feature-builder',
    fixtureDate: new Date('2026-12-05T15:00:00.000Z'),
    homeTeamId: 'team:home',
    awayTeamId: 'team:away',
  },
} as PredictionMatchContext;

describe('PredictionFeatureBuilderService', () => {
  const makeService = (marketOdds: any = null) => {
    const expectedGoalsService = {
      estimate: jest.fn().mockReturnValue(expectedGoals),
    };
    const marketOddsService = {
      extractMatchResultOdds: jest.fn().mockReturnValue(marketOdds),
    };
    const service = new PredictionFeatureBuilderService(
      expectedGoalsService as any,
      marketOddsService as any,
    );
    return { service, expectedGoalsService, marketOddsService };
  };

  it('calculates expected goals once and creates one shared full-time matrix', () => {
    const { service, expectedGoalsService, marketOddsService } = makeService();

    const result = service.build(context, '2XP-STAGE-4');

    expect(expectedGoalsService.estimate).toHaveBeenCalledTimes(1);
    expect(expectedGoalsService.estimate).toHaveBeenCalledWith(context);
    expect(marketOddsService.extractMatchResultOdds).toHaveBeenCalledTimes(1);
    expect(result.expectedGoals).toBe(expectedGoals);
    expect(result.modelVersion).toBe('2XP-STAGE-4');
    expect(result.scoreMatrix).toHaveLength(PREDICTION_ENGINE_CONFIG.model.maxGoals + 1);
    expect(result.scoreMatrix.every((row) =>
      row.length === PREDICTION_ENGINE_CONFIG.model.maxGoals + 1,
    )).toBe(true);
    expect(result.firstHalfMatrix).toHaveLength(PREDICTION_ENGINE_CONFIG.model.maxGoals + 1);
    expect(result.secondHalfMatrix).toHaveLength(PREDICTION_ENGINE_CONFIG.model.maxGoals + 1);
  });

  it('does not adjust the score matrix when a complete fresh provider baseline is unavailable', () => {
    const { service } = makeService(null);

    const result = service.build(context, '2XP-STAGE-4');
    const expected = PredictionMathUtil.scoreMatrix(
      expectedGoals.home,
      expectedGoals.away,
      PREDICTION_ENGINE_CONFIG.model.maxGoals,
    );

    expect(result.marketOdds).toBeNull();
    expect(result.scoreMatrix).toEqual(expected);
  });

  it('blends one normalized Grivit 1X2 baseline into the shared matrix', () => {
    const grivitBaseline = {
      home: 0.52,
      draw: 0.27,
      away: 0.21,
      decimalOdds: { home: 1.9, draw: 3.7, away: 4.7 },
      source: 'GRIVIT_MODEL',
      normalized: true,
    };
    const { service } = makeService(grivitBaseline);

    const result = service.build(context, '2XP-STAGE-4');
    const modelMatrix = PredictionMathUtil.scoreMatrix(
      expectedGoals.home,
      expectedGoals.away,
      PREDICTION_ENGINE_CONFIG.model.maxGoals,
    );
    const modelResult = PredictionMathUtil.resultProbabilities(modelMatrix);
    const weight = PREDICTION_ENGINE_CONFIG.model.oddsBlendWeight;
    const expectedResult = PredictionMathUtil.normalizeThreeWay({
      home: modelResult.home * (1 - weight) + grivitBaseline.home * weight,
      draw: modelResult.draw * (1 - weight) + grivitBaseline.draw * weight,
      away: modelResult.away * (1 - weight) + grivitBaseline.away * weight,
    });

    expect(result.marketOdds).toBe(grivitBaseline);
    const actualResult = PredictionMathUtil.resultProbabilities(result.scoreMatrix);
    expect(actualResult.home).toBeCloseTo(expectedResult.home, 5);
    expect(actualResult.draw).toBeCloseTo(expectedResult.draw, 5);
    expect(actualResult.away).toBeCloseTo(expectedResult.away, 5);
  });

  it('rejects a context with missing or duplicate team identities', () => {
    const { service } = makeService();
    const invalid = {
      ...context,
      fixture: { ...context.fixture, awayTeamId: context.fixture.homeTeamId },
    } as PredictionMatchContext;

    expect(() => service.build(invalid, '2XP-STAGE-4')).toThrow(
      /two distinct normalized team IDs/i,
    );
  });

  it('rejects invalid expected-goals output rather than generating malformed probabilities', () => {
    const expectedGoalsService = {
      estimate: jest.fn().mockReturnValue({
        ...expectedGoals,
        home: Number.NaN,
      }),
    };
    const service = new PredictionFeatureBuilderService(
      expectedGoalsService as any,
      { extractMatchResultOdds: jest.fn().mockReturnValue(null) } as any,
    );

    expect(() => service.build(context, '2XP-STAGE-4')).toThrow(
      /valid positive scoring rates/i,
    );
  });
});


