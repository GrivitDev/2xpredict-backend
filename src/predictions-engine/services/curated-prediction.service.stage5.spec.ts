import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import { CuratedPredictionSelectionSchema } from '../schemas/curated-prediction.schema';

describe('Curated prediction Stage 5 eligibility contract', () => {
  it('requires an 80% final calibrated probability and at least 70/98 evidence confidence', () => {
    expect(PREDICTION_ENGINE_CONFIG.curatedPredictions.minimumProbability).toBe(0.8);
    expect(PREDICTION_ENGINE_CONFIG.curatedPredictions.minimumEvidenceConfidence).toBe(70);
    expect(PREDICTION_ENGINE_CONFIG.curatedPredictions.minimumSelectionsPerMatch).toBe(1);
    expect(PREDICTION_ENGINE_CONFIG.curatedPredictions.maximumSelectionsPerMatch).toBe(7);
  });

  it('persists evidence confidence separately from the displayed confidence', () => {
    expect(CuratedPredictionSelectionSchema.path('evidenceConfidence')).toBeDefined();
    expect(CuratedPredictionSelectionSchema.path('confidence')).toBeDefined();
  });
});

