import type { SelectionPredictionResult } from '../interfaces/market-prediction.interface';

export type PredictionEvidenceLevel = 'STRONG' | 'DEVELOPING' | 'LIMITED' | 'PRIOR_ONLY' | string;

/**
 * Deterministic final-selection ensemble. The score ranks only selections that
 * have already passed the market's calculation and exact-price eligibility gates.
 * It is a relative safety score, not an outcome probability or a guarantee.
 */
export class PredictionDecisionUtil {
  static score(
    selection: SelectionPredictionResult,
    evidenceLevel: PredictionEvidenceLevel,
    minimumCalibrationSamples: number,
  ): number {
    const probability = this.unit(selection.probability);
    const confidence = this.unit(
      Number(selection.evidenceConfidence ?? selection.confidence ?? 0) / 98,
    );
    const quality = this.unit(selection.dataQuality);
    const calibrationReliability = this.unit(selection.calibrationReliability ?? 0.5);
    const rawSamples = Number(selection.calibrationSampleSize ?? 0);
    const samples = Number.isFinite(rawSamples) ? Math.max(0, rawSamples) : 0;
    const calibrationSupport = samples >= minimumCalibrationSamples
      ? calibrationReliability * (samples / (samples + 30))
      : 0.5;

    const independentEvidence = evidenceLevel === 'STRONG'
      ? 1
      : evidenceLevel === 'DEVELOPING'
        ? 0.65
        : evidenceLevel === 'LIMITED'
          ? 0.30
          : 0;
    const rawExpectedValue = Number(selection.expectedValue);
    const providerValue = selection.priceType === 'PROVIDER' && Number.isFinite(rawExpectedValue)
      ? this.unit(rawExpectedValue / 0.5)
      : 0;

    let sourceScore = 0.38;
    if (selection.priceType === 'PROVIDER' && selection.oddsBasis === 'BOOKMAKER_ONLY') sourceScore = 1;
    else if (selection.priceType === 'PROVIDER') sourceScore = 0.82;
    else if (selection.oddsBasis === 'BOOKMAKER_PLUS_HISTORY') sourceScore = 0.68;
    else if (selection.oddsBasis === 'HISTORICAL_ONLY') sourceScore = 0.54;

    return probability * 0.42
      + confidence * 0.16
      + quality * 0.15
      + sourceScore * 0.10
      + calibrationSupport * 0.14
      + independentEvidence * 0.02
      + providerValue * 0.01;
  }

  static rank<T extends SelectionPredictionResult>(
    selections: T[],
    evidenceLevel: PredictionEvidenceLevel,
    minimumCalibrationSamples: number,
  ): T[] {
    return [...selections].sort((a, b) =>
      this.score(b, evidenceLevel, minimumCalibrationSamples)
        - this.score(a, evidenceLevel, minimumCalibrationSamples)
      || Number(b.probability ?? 0) - Number(a.probability ?? 0)
      || Number(b.dataQuality ?? 0) - Number(a.dataQuality ?? 0)
      || String(a.key).localeCompare(String(b.key)),
    );
  }

  private static unit(value: unknown): number {
    const numeric = Number(value ?? 0);
    return Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric)) : 0;
  }
}
