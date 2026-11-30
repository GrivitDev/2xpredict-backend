const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(maximum, Math.max(minimum, value));

export interface ProviderAlignmentSettings {
  enabled: boolean;
  minimumBookmakers: number;
  baseWeight: number;
  additionalBookmakerWeight: number;
  maximumWeight: number;
  probabilityFloor?: number;
  probabilityCeiling?: number;
}

export interface ProviderAlignmentResult {
  fairProbability: number;
  weight: number;
  aligned: boolean;
  bookmakerCount: number;
}

/**
 * Moves Grivit's model probability towards the fresh, vig-removed bookmaker
 * consensus. Model probability remains the anchor; the provider contribution
 * increases with the number of independent bookmaker references.
 */
export function alignFairProbability(
  modelFairProbability: number,
  providerFairProbability: number | null | undefined,
  bookmakerCount: number,
  settings: ProviderAlignmentSettings,
): ProviderAlignmentResult {
  const floor = Math.max(0.000001, Math.min(0.49, settings.probabilityFloor ?? 0.00001));
  const ceiling = Math.max(0.51, Math.min(0.999999, settings.probabilityCeiling ?? 0.99999));
  const modelProbability = clamp(
    Number.isFinite(modelFairProbability) ? modelFairProbability : 0.5,
    floor,
    ceiling,
  );

  const count = Number.isFinite(bookmakerCount)
    ? Math.max(0, Math.floor(bookmakerCount))
    : 0;
  const providerProbability = Number(providerFairProbability);

  if (
    !settings.enabled ||
    count < Math.max(1, settings.minimumBookmakers) ||
    !Number.isFinite(providerProbability) ||
    providerProbability <= 0 ||
    providerProbability >= 1
  ) {
    return {
      fairProbability: modelProbability,
      weight: 0,
      aligned: false,
      bookmakerCount: count,
    };
  }

  const minimumWeight = clamp(settings.baseWeight, 0, 1);
  const additionalWeight = Math.max(0, settings.additionalBookmakerWeight);
  const maximumWeight = clamp(settings.maximumWeight, minimumWeight, 1);
  const weight = clamp(
    minimumWeight +
      Math.max(0, count - Math.max(1, settings.minimumBookmakers)) *
        additionalWeight,
    0,
    maximumWeight,
  );

  const fairProbability = clamp(
    modelProbability * (1 - weight) + providerProbability * weight,
    floor,
    ceiling,
  );

  return {
    fairProbability,
    weight,
    aligned: weight > 0,
    bookmakerCount: count,
  };
}
