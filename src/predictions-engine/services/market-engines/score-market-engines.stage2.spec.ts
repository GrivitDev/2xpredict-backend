import { FOOTBALL_MARKET_CATALOG } from '../../catalog/football-market-catalog';
import { PredictionMarket } from '../../enums/prediction-market.enum';
import { GoalsMarketEngine } from './goals-market.engine';
import { PeriodMarketEngine } from './period-market.engine';

const matrixWith = (homeGoals: number, awayGoals: number, size = 9): number[][] => {
  const matrix = Array.from({ length: size }, () => Array(size).fill(0));
  matrix[homeGoals][awayGoals] = 1;
  return matrix;
};

describe('Score market engines Stage 2', () => {
  it('calculates exact-score and aggregate any-other full-time outcomes', () => {
    const market = FOOTBALL_MARKET_CATALOG.find(
      (definition) => definition.key === PredictionMarket.CORRECT_SCORE,
    )!;
    const result = new GoalsMarketEngine().calculate(
      market,
      market.selections as any,
      {
        context: { fixture: { eventId: 'score-fixture' } },
        scoreMatrix: matrixWith(6, 0),
        expectedGoals: {
          home: 1.8,
          away: 0.9,
          homeSamples: 2,
          awaySamples: 2,
          leagueSamples: 10,
          evidence: [],
        },
      } as any,
    );

    expect(result.selections.find((item) => item.selection.key === 'SCORE_6_0')).toBeUndefined();
    expect(result.selections.find((item) => item.selection.key === 'ANY_OTHER_HOME')?.probability).toBe(1);
    expect(result.selections.find((item) => item.selection.key === 'ANY_OTHER_DRAW')?.probability).toBe(0);
    expect(result.selections.find((item) => item.selection.key === 'ANY_OTHER_AWAY')?.probability).toBe(0);
  });

  it('calculates exact first-half scores and any-other period outcomes', () => {
    const market = FOOTBALL_MARKET_CATALOG.find(
      (definition) => definition.key === PredictionMarket.HALF_TIME_CORRECT_SCORE,
    )!;
    const result = new PeriodMarketEngine().calculate(
      market,
      market.selections as any,
      {
        context: { fixture: { eventId: 'half-time-score-fixture' } },
        firstHalfMatrix: matrixWith(4, 0),
        secondHalfMatrix: matrixWith(0, 0),
        expectedGoals: {
          home: 1.8,
          away: 0.9,
          homeSamples: 2,
          awaySamples: 2,
          leagueSamples: 10,
          observedPeriodSplit: false,
          homePeriodSplitSamples: 0,
          awayPeriodSplitSamples: 0,
          evidence: [],
        },
      } as any,
    );

    expect(result.selections.find((item) => item.selection.key === 'SCORE_3_0')?.probability).toBe(0);
    expect(result.selections.find((item) => item.selection.key === 'ANY_OTHER_HOME')?.probability).toBe(1);
    expect(result.selections.find((item) => item.selection.key === 'ANY_OTHER_DRAW')?.probability).toBe(0);
    expect(result.selections.find((item) => item.selection.key === 'ANY_OTHER_AWAY')?.probability).toBe(0);
  });
});

