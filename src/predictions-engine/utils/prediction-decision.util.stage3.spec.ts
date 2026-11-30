import { PredictionDecisionUtil } from './prediction-decision.util';
import type { SelectionPredictionResult } from '../interfaces/market-prediction.interface';

const selection = (overrides: Partial<SelectionPredictionResult> = {}) => ({
  key: 'HOME_WIN', probability: 0.62, confidence: 75, evidenceConfidence: 75,
  dataQuality: 0.7, priceType: 'PROVIDER', oddsBasis: 'BOOKMAKER_ONLY',
  expectedValue: 0.08, calibrationReliability: 0.8, calibrationSampleSize: 60,
  ...overrides,
}) as SelectionPredictionResult;

describe('PredictionDecisionUtil', () => {
  it('returns a bounded deterministic safety score', () => {
    const candidate = selection();
    const first = PredictionDecisionUtil.score(candidate, 'STRONG', 30);
    const second = PredictionDecisionUtil.score(candidate, 'STRONG', 30);
    expect(first).toBe(second);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(1);
  });

  it('uses neutral calibration support when the settled sample is insufficient', () => {
    const candidate = selection({ calibrationReliability: 0, calibrationSampleSize: 2 });
    const neutral = PredictionDecisionUtil.score(candidate, 'STRONG', 30);
    const explicitNeutral = PredictionDecisionUtil.score(
      selection({ calibrationReliability: 0.5, calibrationSampleSize: 2 }), 'STRONG', 30,
    );
    expect(neutral).toBe(explicitNeutral);
  });

  it('ranks provider-backed, stronger evidence ahead of weaker candidates when other inputs match', () => {
    const strong = selection({ key: 'STRONG', probability: 0.6, dataQuality: 0.8 });
    const weak = selection({ key: 'WEAK', probability: 0.6, dataQuality: 0.4, priceType: 'ESTIMATED', oddsBasis: 'PRIOR_ONLY' });
    expect(PredictionDecisionUtil.rank([weak, strong], 'STRONG', 30)[0].key).toBe('STRONG');
  });

  it('does not allow non-finite inputs to poison the score', () => {
    const candidate = selection({ probability: Number.NaN, confidence: Number.NaN, dataQuality: Number.NaN });
    expect(Number.isFinite(PredictionDecisionUtil.score(candidate, 'PRIOR_ONLY', 30))).toBe(true);
  });
});
