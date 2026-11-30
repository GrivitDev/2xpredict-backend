import { getGrivitPricingGenerationKey, ODDS_CONFIG } from './odds.config';

describe('Grivit provider-alignment policy', () => {
  it('uses fresh complete provider consensus as a bounded influence on the internal model', () => {
    expect(ODDS_CONFIG.providerAlignment).toEqual({
      enabled: true,
      minimumBookmakers: 1,
      baseWeight: 0.4,
      additionalBookmakerWeight: 0.05,
      maximumWeight: 0.65,
    });
    expect(ODDS_CONFIG.grivitOverroundPercent).toBe(5);
  });

  it('versions and fingerprints the provider-aligned pricing generation', () => {
    expect(ODDS_CONFIG.modelVersion).toBe('2XP-ODDS-6.1.0');
    expect(getGrivitPricingGenerationKey()).toMatch(/^[a-f0-9]{64}$/);
  });
});
