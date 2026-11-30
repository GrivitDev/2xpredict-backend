import {
  FOOTBALL_MARKET_CATALOG,
  LEGACY_PREDICTION_MARKET_KEYS,
  isCanonicalPredictionMarketKey,
  validatePredictionEngineMarketCatalog,
} from './football-market-catalog';
import { PredictionMarket } from '../enums/prediction-market.enum';

describe('Prediction market catalogue Stage 2', () => {
  it('keeps all 51 canonical Odds markets while enabling only the five approved Prediction markets', () => {
    expect(FOOTBALL_MARKET_CATALOG).toHaveLength(51);
    expect(new Set(FOOTBALL_MARKET_CATALOG.map((market) => market.key)).size).toBe(51);
    expect(FOOTBALL_MARKET_CATALOG.filter((market) => market.pricingEnabled !== false).map((market) => market.key))
      .toEqual([
        'MATCH_RESULT',
        'DOUBLE_CHANCE',
        'DRAW_NO_BET',
        'GOALS_OVER_UNDER',
        'BOTH_TEAMS_TO_SCORE',
      ]);
    expect(() => validatePredictionEngineMarketCatalog()).not.toThrow();
  });

  it('preserves score coordinates from the shared Odds catalogue', () => {
    const fullTime = FOOTBALL_MARKET_CATALOG.find(
      (market) => market.key === PredictionMarket.CORRECT_SCORE,
    );
    const firstHalf = FOOTBALL_MARKET_CATALOG.find(
      (market) => market.key === PredictionMarket.HALF_TIME_CORRECT_SCORE,
    );

    expect(fullTime?.selections.find((selection) => selection.key === 'SCORE_2_1'))
      .toEqual(expect.objectContaining({ homeGoals: 2, awayGoals: 1 }));
    expect(firstHalf?.selections.find((selection) => selection.key === 'SCORE_3_2'))
      .toEqual(expect.objectContaining({ homeGoals: 3, awayGoals: 2 }));
  });

  it('keeps removed persisted identifiers as legacy rather than failing catalogue validation', () => {
    expect(LEGACY_PREDICTION_MARKET_KEYS).toContain(PredictionMarket.TEAM_TO_SCORE_FIRST);
    expect(LEGACY_PREDICTION_MARKET_KEYS).toContain(PredictionMarket.PLAYER_ANYTIME_GOALSCORER);
    expect(isCanonicalPredictionMarketKey(PredictionMarket.TEAM_TO_SCORE_FIRST)).toBe(false);
  });
});

