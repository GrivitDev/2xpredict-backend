import { PREDICTION_ENGINE_CONFIG } from './prediction-engine.config';

describe('Prediction checkpoint Stage 13 integration', () => {
  it('keeps T-72 generation separate from the 14-day discovery window', () => {
    expect(PREDICTION_ENGINE_CONFIG.queue.predictionCheckpointHoursBeforeKickoff).toBe(72);
    expect(PREDICTION_ENGINE_CONFIG.queue.forwardWindowHours).toBe(14 * 24);
  });
});


