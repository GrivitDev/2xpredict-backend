import { Injectable } from '@nestjs/common';

import { ODDS_CONFIG } from '../../odds/config/odds.config';
import type {
  PredictionMatchContext,
  PredictionStatisticAggregate,
} from '../interfaces/prediction-match-context.interface';

export interface StatisticForecast {
  metric: string;
  totalMean?: number;
  homeMean?: number;
  awayMean?: number;
  mean?: number;
  /** Observed count variance, conservatively shrunk toward the Poisson mean. */
  variance?: number;
  homeVariance?: number;
  awayVariance?: number;
  standardDeviation?: number;
  sampleSize: number;
  homeSampleSize?: number;
  awaySampleSize?: number;
  source: string;
  dispersionMethod?: 'NEGATIVE_BINOMIAL' | 'POISSON' | 'RANGE_APPROXIMATION';
  priorOnly?: boolean;
}

type Scope = 'TOTAL' | 'HOME' | 'AWAY';
type StatisticKey = keyof typeof ODDS_CONFIG.statisticPriors;
interface MetricSpec {
  statisticKey: StatisticKey;
  scope: Scope;
  combineCards?: boolean;
}
interface StatisticEstimate {
  key: string;
  average: number;
  sampleSize: number;
  variance?: number;
  minimum?: number;
  maximum?: number;
  observed: boolean;
}

/** Maps every active Summary-backed statistical market to its normalized statistic. */
const METRICS: Readonly<Record<string, MetricSpec>> = {
  TOTAL_CORNERS_OVER_UNDER: { statisticKey: 'corners', scope: 'TOTAL' },
  TOTAL_CORNERS_ODD_EVEN: { statisticKey: 'corners', scope: 'TOTAL' },
  CORNER_MATCH_RESULT: { statisticKey: 'corners', scope: 'TOTAL' },
  HOME_TEAM_CORNERS_OVER_UNDER: { statisticKey: 'corners', scope: 'HOME' },
  AWAY_TEAM_CORNERS_OVER_UNDER: { statisticKey: 'corners', scope: 'AWAY' },
  TOTAL_SHOTS_OVER_UNDER: { statisticKey: 'shots', scope: 'TOTAL' },
  TOTAL_SHOTS_ON_TARGET_OVER_UNDER: { statisticKey: 'shotsOnTarget', scope: 'TOTAL' },
  HOME_SHOTS_ON_TARGET_OVER_UNDER: { statisticKey: 'shotsOnTarget', scope: 'HOME' },
  AWAY_SHOTS_ON_TARGET_OVER_UNDER: { statisticKey: 'shotsOnTarget', scope: 'AWAY' },
  TOTAL_CARDS_OVER_UNDER: { statisticKey: 'cards', scope: 'TOTAL', combineCards: true },
  TOTAL_YELLOW_CARDS_OVER_UNDER: { statisticKey: 'yellowCards', scope: 'TOTAL' },
  TOTAL_RED_CARDS_OVER_UNDER: { statisticKey: 'redCards', scope: 'TOTAL' },
  HOME_TEAM_CARDS_OVER_UNDER: { statisticKey: 'cards', scope: 'HOME', combineCards: true },
  AWAY_TEAM_CARDS_OVER_UNDER: { statisticKey: 'cards', scope: 'AWAY', combineCards: true },
  TOTAL_FOULS_OVER_UNDER: { statisticKey: 'fouls', scope: 'TOTAL' },
  TOTAL_OFFSIDES_OVER_UNDER: { statisticKey: 'offsides', scope: 'TOTAL' },
};

const normalize = (value: unknown): string =>
  String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const finite = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const ALIASES: Readonly<Record<StatisticKey, readonly string[]>> = {
  corners: ['corners', 'wonCorners', 'cornersWon', 'cornerKicks', 'cornerKicksWon', 'totalCorners'],
  shots: ['shots', 'totalShots', 'shotsAttempted', 'totalShotsAttempted'],
  shotsOnTarget: ['shotsOnTarget', 'totalShotsOnTarget', 'shotsOnGoal', 'onTargetAttempts', 'sot'],
  cards: ['cards', 'totalCards', 'yellowRedCards'],
  yellowCards: ['yellowCards', 'yellowCard', 'yellow'],
  redCards: ['redCards', 'redCard', 'red'],
  fouls: ['fouls', 'foulsCommitted', 'foulCommitted', 'totalFouls'],
  offsides: ['offsides', 'offside', 'totalOffsides'],
};

@Injectable()
export class MarketStatForecastService {
  /**
   * Produces a forecast for every supported statistical market, even when no
   * historical aggregate exists. Available samples are blended progressively
   * with the same per-team priors used by Grivit; sample count remains metadata,
   * not a calculation gate.
   */
  forecast(context: PredictionMatchContext, marketKey: string): StatisticForecast | null {
    const spec = METRICS[String(marketKey ?? '').trim().toUpperCase()];
    if (!spec) return null;

    const homeRows = context.teamStatisticsAggregates.home?.statistics ?? [];
    const awayRows = context.teamStatisticsAggregates.away?.statistics ?? [];
    const prior = ODDS_CONFIG.statisticPriors[spec.statisticKey];
    const home = this.teamEstimate(homeRows, spec, prior);
    const away = this.teamEstimate(awayRows, spec, prior);

    if (spec.scope === 'HOME' || spec.scope === 'AWAY') {
      const selected = spec.scope === 'HOME' ? home : away;
      const variance = this.stabilizeVariance(
        selected.average,
        selected.variance,
        selected.sampleSize,
      );
      return {
        metric: selected.key,
        mean: selected.average,
        ...(variance !== null ? { variance } : {}),
        sampleSize: selected.sampleSize,
        ...(spec.scope === 'HOME'
          ? { homeSampleSize: selected.sampleSize }
          : { awaySampleSize: selected.sampleSize }),
        source: this.sourceDescription(spec.statisticKey, home, away, spec.scope),
        dispersionMethod: variance !== null && variance > selected.average * 1.02
          ? 'NEGATIVE_BINOMIAL'
          : 'POISSON',
        priorOnly: !selected.observed,
      };
    }

    const totalMean = home.average + away.average;
    const homeVariance = this.stabilizeVariance(home.average, home.variance, home.sampleSize);
    const awayVariance = this.stabilizeVariance(away.average, away.variance, away.sampleSize);
    const variance = homeVariance !== null && awayVariance !== null
      ? homeVariance + awayVariance
      : null;
    const sampleSize = Math.max(home.sampleSize, away.sampleSize);
    const dispersionMethod = variance !== null && variance > totalMean * 1.02
      ? 'NEGATIVE_BINOMIAL'
      : 'POISSON';

    return {
      metric: spec.statisticKey,
      homeMean: home.average,
      awayMean: away.average,
      totalMean,
      mean: totalMean,
      ...(homeVariance !== null ? { homeVariance } : {}),
      ...(awayVariance !== null ? { awayVariance } : {}),
      ...(variance !== null ? { variance } : {}),
      sampleSize,
      homeSampleSize: home.sampleSize,
      awaySampleSize: away.sampleSize,
      source: this.sourceDescription(spec.statisticKey, home, away, 'TOTAL'),
      dispersionMethod,
      priorOnly: !home.observed && !away.observed,
    };
  }

  private teamEstimate(
    rows: PredictionStatisticAggregate[],
    spec: MetricSpec,
    prior: number,
  ): StatisticEstimate {
    if (spec.combineCards) return this.cardEstimate(rows);

    const observation = this.findStatistic(rows, ALIASES[spec.statisticKey]);
    return this.blendWithPrior(
      observation,
      spec.statisticKey,
      prior,
    );
  }

  private cardEstimate(rows: PredictionStatisticAggregate[]): StatisticEstimate {
    const explicit = this.findStatistic(rows, ['cards', 'totalCards', 'yellowRedCards']);
    if (explicit) return this.blendWithPrior(explicit, 'cards', ODDS_CONFIG.statisticPriors.cards);

    const yellow = this.findStatistic(rows, ALIASES.yellowCards);
    const red = this.findStatistic(rows, ALIASES.redCards);
    const yellowEstimate = this.blendWithPrior(
      yellow,
      'yellowCards',
      ODDS_CONFIG.statisticPriors.yellowCards,
    );
    const redEstimate = this.blendWithPrior(
      red,
      'redCards',
      ODDS_CONFIG.statisticPriors.redCards,
    );
    const sampleSize = Math.max(yellowEstimate.sampleSize, redEstimate.sampleSize);
    const variance = yellowEstimate.variance !== undefined && redEstimate.variance !== undefined
      ? yellowEstimate.variance + redEstimate.variance
      : undefined;

    return {
      key: 'cards',
      average: yellowEstimate.average + redEstimate.average,
      sampleSize,
      ...(variance !== undefined ? { variance } : {}),
      observed: yellowEstimate.observed || redEstimate.observed,
    };
  }

  private findStatistic(
    rows: PredictionStatisticAggregate[],
    aliases: readonly string[],
  ): PredictionStatisticAggregate | null {
    const wanted = new Set(aliases.map(normalize));
    const row = rows.find((item) =>
      wanted.has(normalize(item.key))
      || wanted.has(normalize(item.name))
      || wanted.has(normalize(item.category)),
    );
    if (!row || !Number.isFinite(Number(row.average)) || Number(row.average) < 0) return null;
    const sampleSize = Math.max(0, Math.floor(Number(row.sampleSize) || 0));
    return sampleSize > 0 ? { ...row, sampleSize } : null;
  }

  private blendWithPrior(
    observation: PredictionStatisticAggregate | null,
    key: string,
    prior: number,
  ): StatisticEstimate {
    if (!observation) {
      return { key, average: prior, sampleSize: 0, observed: false };
    }

    const sampleSize = Math.max(1, Math.floor(observation.sampleSize));
    const priorWeight = ODDS_CONFIG.statisticPriorMatches;
    const average = (
      Number(observation.average) * sampleSize + prior * priorWeight
    ) / (sampleSize + priorWeight);
    const variance = finite(observation.variance);
    const minimum = finite(observation.minimum);
    const maximum = finite(observation.maximum);

    return {
      key: observation.key || key,
      average: Math.max(0, average),
      sampleSize,
      ...(variance !== null && variance >= 0 ? { variance } : {}),
      ...(minimum !== null && minimum >= 0 ? { minimum } : {}),
      ...(maximum !== null && maximum >= 0 ? { maximum } : {}),
      observed: true,
    };
  }

  private stabilizeVariance(
    mean: number,
    observedVariance: number | undefined,
    sampleSize: number,
  ): number | null {
    if (
      !Number.isFinite(mean)
      || mean < 0
      || observedVariance === undefined
      || !Number.isFinite(observedVariance)
      || observedVariance < 0
      || sampleSize < 2
    ) return null;

    // Sparse empirical dispersion is strongly shrunk toward the Poisson mean.
    const reliability = sampleSize / (sampleSize + 5);
    return mean + Math.max(0, observedVariance - mean) * reliability;
  }

  private sourceDescription(
    key: StatisticKey,
    home: StatisticEstimate,
    away: StatisticEstimate,
    scope: Scope,
  ): string {
    const observed = (estimate: StatisticEstimate) =>
      estimate.observed
        ? `${estimate.sampleSize} observed match${estimate.sampleSize === 1 ? '' : 'es'}`
        : 'configured prior';

    if (scope === 'HOME') {
      return `Home-team ${key} forecast: ${observed(home)}; observed averages are regularized toward the Grivit statistic prior.`;
    }
    if (scope === 'AWAY') {
      return `Away-team ${key} forecast: ${observed(away)}; observed averages are regularized toward the Grivit statistic prior.`;
    }
    return `Combined ${key} forecast: home ${observed(home)}, away ${observed(away)}; missing or sparse inputs use configured Grivit statistic priors.`;
  }
}

