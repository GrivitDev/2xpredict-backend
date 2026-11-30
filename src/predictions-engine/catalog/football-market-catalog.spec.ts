import { PredictionMarket } from '../enums/prediction-market.enum';
import {
  FOOTBALL_MARKET_CATALOG,
  isCanonicalPredictionMarketKey,
  isPricingEnabledPredictionMarketKey,
  LEGACY_PREDICTION_MARKET_KEYS,
  validatePredictionEngineMarketCatalog,
} from './football-market-catalog';

describe('prediction engine market catalogue contract', () => {
  it('passes the canonical-versus-legacy identifier validator', () => {
    expect(() => validatePredictionEngineMarketCatalog()).not.toThrow();
  });

  it('classifies every enum value exactly once as canonical or legacy', () => {
    const enumKeys = Object.values(PredictionMarket);
    const canonical = FOOTBALL_MARKET_CATALOG.map((market) => String(market.key));
    const legacy = LEGACY_PREDICTION_MARKET_KEYS.map(String);
    const classified = [...canonical, ...legacy];
    expect(new Set(classified).size).toBe(classified.length);
    expect(new Set(classified)).toEqual(new Set(enumKeys));
  });

  it('exposes only the five approved canonical markets for new prediction pricing', () => {
    const activeKeys = FOOTBALL_MARKET_CATALOG
      .filter((market) => market.pricingEnabled !== false)
      .map((market) => String(market.key));

    expect(activeKeys).toEqual([
      'MATCH_RESULT',
      'DOUBLE_CHANCE',
      'DRAW_NO_BET',
      'GOALS_OVER_UNDER',
      'BOTH_TEAMS_TO_SCORE',
    ]);
    for (const activeKey of activeKeys) {
      expect(isCanonicalPredictionMarketKey(activeKey)).toBe(true);
      expect(isPricingEnabledPredictionMarketKey(activeKey)).toBe(true);
    }

    for (const market of FOOTBALL_MARKET_CATALOG.filter((item) => item.pricingEnabled === false)) {
      expect(isCanonicalPredictionMarketKey(String(market.key))).toBe(true);
      expect(isPricingEnabledPredictionMarketKey(String(market.key))).toBe(false);
    }

    for (const legacyKey of LEGACY_PREDICTION_MARKET_KEYS) {
      expect(isCanonicalPredictionMarketKey(legacyKey)).toBe(false);
      expect(isPricingEnabledPredictionMarketKey(legacyKey)).toBe(false);
    }
  });

  it('rejects empty and non-string identifiers safely', () => {
    expect(isCanonicalPredictionMarketKey('  ')).toBe(false);
    expect(isCanonicalPredictionMarketKey(null)).toBe(false);
    expect(isPricingEnabledPredictionMarketKey(undefined)).toBe(false);
  });
});



