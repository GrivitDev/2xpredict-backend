import { alignFairProbability } from './odds-provider-alignment.util';

const settings = {
  enabled: true,
  minimumBookmakers: 1,
  baseWeight: 0.4,
  additionalBookmakerWeight: 0.05,
  maximumWeight: 0.65,
  probabilityFloor: 0.00001,
  probabilityCeiling: 0.99999,
};

describe('Grivit provider price alignment', () => {
  it('blends the model probability with one fresh bookmaker consensus', () => {
    const result = alignFairProbability(0.4, 0.6, 1, settings);

    expect(result).toEqual({
      fairProbability: 0.48,
      weight: 0.4,
      aligned: true,
      bookmakerCount: 1,
    });
  });

  it('increases provider influence as independent bookmaker references increase', () => {
    const one = alignFairProbability(0.4, 0.6, 1, settings);
    const three = alignFairProbability(0.4, 0.6, 3, settings);

    expect(three.weight).toBe(0.5);
    expect(three.fairProbability).toBeGreaterThan(one.fairProbability);
  });

  it('caps provider influence at the configured maximum', () => {
    const result = alignFairProbability(0.4, 0.6, 20, settings);

    expect(result.weight).toBe(0.65);
    expect(result.fairProbability).toBeCloseTo(0.53);
  });

  it('uses the model price when a complete external consensus is unavailable', () => {
    const result = alignFairProbability(0.4, null, 0, settings);

    expect(result.fairProbability).toBe(0.4);
    expect(result.weight).toBe(0);
    expect(result.aligned).toBe(false);
  });

  it('does not use provider prices when alignment is disabled', () => {
    const result = alignFairProbability(0.4, 0.7, 5, {
      ...settings,
      enabled: false,
    });

    expect(result.fairProbability).toBe(0.4);
    expect(result.weight).toBe(0);
  });
});
