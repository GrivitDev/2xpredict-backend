import { Injectable } from '@nestjs/common';
import { FOOTBALL_MARKET_CATALOG, expandCanonicalSelections } from '../catalog/football-market-catalog';
import type { CanonicalMarketDefinition, CanonicalExpandedSelection } from '../catalog/football-market-catalog';
import { ODDS_CONFIG } from '../config/odds.config';
import type {
  SportsMatchReadModel,
} from '../../sports/interfaces/sports-read.interface';
import type {
  SportsTeamHomeAwayRecord,
  SportsTeamScoringRecord,
  SportsCompetitionScoringTotalsRecord,
  SportsTeamStatisticsAggregateRecord,
  SportsHeadToHeadRecord,
} from '../../sports/interfaces/sports-derived-data.interface';
import type { SportsTeamReadModel } from '../../sports/interfaces/sports-read.interface';
import type { SportsFixtureReadiness } from '../../sports/interfaces/sports-readiness.interface';

export interface OddsPricingContext {
  match: SportsMatchReadModel;
  homeScoring: SportsTeamScoringRecord | null;
  awayScoring: SportsTeamScoringRecord | null;
  homeAwayRecord: SportsTeamHomeAwayRecord | null;
  awayAwayRecord: SportsTeamHomeAwayRecord | null;
  competitionScoring: SportsCompetitionScoringTotalsRecord | null;
  homeStatistics: SportsTeamStatisticsAggregateRecord | null;
  awayStatistics: SportsTeamStatisticsAggregateRecord | null;
  homeTeamData: SportsTeamReadModel | null;
  awayTeamData: SportsTeamReadModel | null;
  headToHead: SportsHeadToHeadRecord | null;
  readiness: SportsFixtureReadiness;
}

export interface OddsMarketSelectionCoverage {
  marketId: string;
  expectedSelections: number;
  pricedSelections: number;
  missingSelections: string[];
  complete: boolean;
}

export interface OddsPricingCoverageSummary {
  expectedMarkets: number;
  fullyPricedMarkets: number;
  partiallyPricedMarkets: number;
  unpricedMarkets: number;
  expectedSelections: number;
  pricedSelections: number;
  missingSelections: number;
  duplicatePriceRows: number;
  unexpectedPriceRows: number;
  complete: boolean;
  markets: OddsMarketSelectionCoverage[];
}

export interface ModelSelectionPrice {
  marketId: string;
  selectionKey: string;
  line?: number;
  fairProbability: number;
  fairOdds: number;
  dataQuality: number;
  sampleSize: number;
  calculationMethod: string;
  predictionReady: boolean;
  oddsBasis: 'HISTORICAL_ONLY' | 'PRIOR_ONLY';
}

interface ScoreMatrix {
  values: number[][];
  homeMean: number;
  awayMean: number;
}

interface CountModelInputs {
  total: number;
  home: number;
  away: number;
  sampleSize: number;
  dataQuality: number;
}

interface StatisticEstimate {
  average: number;
  sampleSize: number;
}

const round = (value: number, places = 6): number => {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const normalizeKey = (value: unknown): string => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

@Injectable()
export class OddsPricingEngineService {
  constructor() {
    this.assertCanonicalMarketCoverage();
  }

  /** Fail fast if a production catalogue market has no calculation path. */
  private assertCanonicalMarketCoverage(): void {
    const unsupported: string[] = [];

    for (const market of FOOTBALL_MARKET_CATALOG) {
      if (market.pricingEnabled !== true) {
        unsupported.push(`${market.id} (disabled)`);
        continue;
      }
      if (market.family === 'STATISTICS') {
        if (market.model !== 'COUNT_MODEL' || !market.statisticKey) unsupported.push(market.id);
        continue;
      }
      if (market.model !== 'SCORE_MATRIX' && market.model !== 'PERIOD_MATRIX') {
        unsupported.push(market.id);
      }
    }

    if (FOOTBALL_MARKET_CATALOG.length !== 51) {
      unsupported.push(`catalogue-size:${FOOTBALL_MARKET_CATALOG.length}`);
    }
    if (unsupported.length) {
      throw new Error(`Canonical Odds markets have no supported pricing implementation: ${unsupported.join(', ')}`);
    }
  }

  calculate(context: OddsPricingContext): ModelSelectionPrice[] {
    if (!context.readiness?.fixtureEligible) return [];
    const fixture = context.match.fixture;
    const home = fixture.competitors.find((item) => item.homeAway === 'HOME');
    const away = fixture.competitors.find((item) => item.homeAway === 'AWAY');
    if (!home || !away) return [];

    const goals = this.buildGoalModel(context);
    const prices = new Map<string, ModelSelectionPrice>();
    if (goals) this.priceScoreMarkets(context, goals, prices);
    this.priceStatMarkets(context, prices);
    return [...prices.values()];
  }

  /**
   * Reports selection-level pricing coverage against the canonical catalogue.
   * This deliberately does not block pricing: downstream monitoring can see
   * exactly which selections were produced without suppressing valid prices.
   */
  getCalculationCoverage(
    prices: readonly ModelSelectionPrice[],
  ): OddsPricingCoverageSummary {
    const priceKeys = prices.map((price) => this.priceKey(price));
    const uniquePriceKeys = new Set(priceKeys);
    const duplicatePriceRows = Math.max(0, priceKeys.length - uniquePriceKeys.size);
    const expectedPriceKeys = new Set(
      FOOTBALL_MARKET_CATALOG.flatMap((market) =>
        expandCanonicalSelections(market).map((selection) => this.priceKey({
          marketId: market.id,
          selectionKey: selection.key,
          ...(selection.line !== undefined ? { line: selection.line } : {}),
        })),
      ),
    );

    let expectedSelections = 0;
    let pricedSelections = 0;
    let fullyPricedMarkets = 0;
    let partiallyPricedMarkets = 0;
    let unpricedMarkets = 0;

    const markets: OddsMarketSelectionCoverage[] = FOOTBALL_MARKET_CATALOG.map((market) => {
      const selections = expandCanonicalSelections(market);
      const missingSelections = selections
        .filter((selection) => !uniquePriceKeys.has(this.priceKey({
          marketId: market.id,
          selectionKey: selection.key,
          ...(selection.line !== undefined ? { line: selection.line } : {}),
        })))
        .map((selection) => selection.key);
      const pricedForMarket = selections.length - missingSelections.length;

      expectedSelections += selections.length;
      pricedSelections += pricedForMarket;

      if (pricedForMarket === selections.length) fullyPricedMarkets += 1;
      else if (pricedForMarket > 0) partiallyPricedMarkets += 1;
      else unpricedMarkets += 1;

      return {
        marketId: market.id,
        expectedSelections: selections.length,
        pricedSelections: pricedForMarket,
        missingSelections,
        complete: missingSelections.length === 0,
      };
    });

    const missingSelections = expectedSelections - pricedSelections;
    const unexpectedPriceRows = [...uniquePriceKeys]
      .filter((key) => !expectedPriceKeys.has(key)).length;
    return {
      expectedMarkets: FOOTBALL_MARKET_CATALOG.length,
      fullyPricedMarkets,
      partiallyPricedMarkets,
      unpricedMarkets,
      expectedSelections,
      pricedSelections,
      missingSelections,
      duplicatePriceRows,
      unexpectedPriceRows,
      complete: missingSelections === 0 && duplicatePriceRows === 0 && unexpectedPriceRows === 0,
      markets,
    };
  }

  private priceKey(price: Pick<ModelSelectionPrice, 'marketId' | 'selectionKey' | 'line'>): string {
    return `${price.marketId}:${price.selectionKey}:${price.line ?? '-'}`;
  }

  private buildGoalModel(context: OddsPricingContext): {
    full: ScoreMatrix;
    first: ScoreMatrix;
    second: ScoreMatrix;
    quality: number;
    sampleSize: number;
    observedPeriodSplit: boolean;
    oddsBasis: 'HISTORICAL_ONLY' | 'PRIOR_ONLY';
  } | null {
    const homeTeamId = context.match.fixture.competitors.find((item) => item.homeAway === 'HOME')?.teamId || 'HOME';
    const awayTeamId = context.match.fixture.competitors.find((item) => item.homeAway === 'AWAY')?.teamId || 'AWAY';

    const homeHomeSplit = context.homeAwayRecord?.home;
    const awayAwaySplit = context.awayAwayRecord?.away;
    const competitionSamples = Math.max(0, Number(context.competitionScoring?.fixturesPlayed ?? 0));
    const competitionHomeGoals = context.competitionScoring?.homeGoals;
    const competitionAwayGoals = context.competitionScoring?.awayGoals;
    const competitionTotalGoals = context.competitionScoring?.totalGoals;
    const competitionTotalRate = competitionSamples > 0
      ? (typeof competitionTotalGoals === 'number' && Number.isFinite(competitionTotalGoals) && competitionTotalGoals >= 0
          ? competitionTotalGoals / competitionSamples
          : typeof context.competitionScoring?.averageGoalsPerFixture === 'number'
            && Number.isFinite(context.competitionScoring.averageGoalsPerFixture)
            && context.competitionScoring.averageGoalsPerFixture >= 0
            ? context.competitionScoring.averageGoalsPerFixture
            : undefined)
      : undefined;
    const competitionHomeRate = competitionSamples > 0
      && typeof competitionHomeGoals === 'number'
      && Number.isFinite(competitionHomeGoals)
      && competitionHomeGoals >= 0
      ? competitionHomeGoals / competitionSamples
      : competitionTotalRate !== undefined ? competitionTotalRate * 0.52 : undefined;
    const competitionAwayRate = competitionSamples > 0
      && typeof competitionAwayGoals === 'number'
      && Number.isFinite(competitionAwayGoals)
      && competitionAwayGoals >= 0
      ? competitionAwayGoals / competitionSamples
      : competitionTotalRate !== undefined ? competitionTotalRate * 0.48 : undefined;

    // Each source is regularized toward a football prior instead of being
    // discarded until an arbitrary minimum sample has accumulated. Venue
    // records are preferred when present; season records fill their gaps.
    const homeAttack = this.progressiveGoalRate(
      homeHomeSplit?.played ?? 0,
      homeHomeSplit?.goalsFor,
      context.homeScoring?.averageGoalsFor,
      context.homeScoring?.fixturesPlayed ?? 0,
      ODDS_CONFIG.baselineHomeGoals,
    );
    const awayDefence = this.progressiveGoalRate(
      awayAwaySplit?.played ?? 0,
      awayAwaySplit?.goalsAgainst,
      context.awayScoring?.averageGoalsAgainst,
      context.awayScoring?.fixturesPlayed ?? 0,
      ODDS_CONFIG.baselineHomeGoals,
    );
    const awayAttack = this.progressiveGoalRate(
      awayAwaySplit?.played ?? 0,
      awayAwaySplit?.goalsFor,
      context.awayScoring?.averageGoalsFor,
      context.awayScoring?.fixturesPlayed ?? 0,
      ODDS_CONFIG.baselineAwayGoals,
    );
    const homeDefence = this.progressiveGoalRate(
      homeHomeSplit?.played ?? 0,
      homeHomeSplit?.goalsAgainst,
      context.homeScoring?.averageGoalsAgainst,
      context.homeScoring?.fixturesPlayed ?? 0,
      ODDS_CONFIG.baselineAwayGoals,
    );
    const compHome = this.progressiveCompetitionRate(
      competitionHomeRate,
      competitionSamples,
      ODDS_CONFIG.baselineHomeGoals,
    );
    const compAway = this.progressiveCompetitionRate(
      competitionAwayRate,
      competitionSamples,
      ODDS_CONFIG.baselineAwayGoals,
    );

    const baseHomeMean = this.weightedMean([
      { value: homeAttack, weight: 0.45 },
      { value: awayDefence, weight: 0.35 },
      { value: compHome, weight: 0.20 },
    ]) ?? ODDS_CONFIG.baselineHomeGoals;
    const baseAwayMean = this.weightedMean([
      { value: awayAttack, weight: 0.45 },
      { value: homeDefence, weight: 0.35 },
      { value: compAway, weight: 0.20 },
    ]) ?? ODDS_CONFIG.baselineAwayGoals;

    const homeRecent = this.recentGoalRates(context.homeTeamData, homeTeamId, context.match.fixture.competitionId);
    const awayRecent = this.recentGoalRates(context.awayTeamData, awayTeamId, context.match.fixture.competitionId);
    const recentHomeWeight = homeRecent ? Math.min(0.15, homeRecent.sampleSize / 5 * 0.15) : 0;
    const recentAwayWeight = awayRecent ? Math.min(0.15, awayRecent.sampleSize / 5 * 0.15) : 0;
    const homeMean = baseHomeMean * (1 - recentHomeWeight - recentAwayWeight)
      + (homeRecent?.goalsFor ?? baseHomeMean) * recentHomeWeight
      + (awayRecent?.goalsAgainst ?? baseHomeMean) * recentAwayWeight;
    const awayMean = baseAwayMean * (1 - recentAwayWeight - recentHomeWeight)
      + (awayRecent?.goalsFor ?? baseAwayMean) * recentAwayWeight
      + (homeRecent?.goalsAgainst ?? baseAwayMean) * recentHomeWeight;

    const h2h = context.headToHead?.matches ?? [];
    const recentH2h = h2h
      .filter((item) => {
        const containsBothTeams =
          (item.homeTeamId === homeTeamId && item.awayTeamId === awayTeamId)
          || (item.homeTeamId === awayTeamId && item.awayTeamId === homeTeamId);
        return containsBothTeams
          && Number.isFinite(Number(item.homeScore)) && Number(item.homeScore) >= 0
          && Number.isFinite(Number(item.awayScore)) && Number(item.awayScore) >= 0;
      })
      .slice(0, 8);
    let adjustedHome = homeMean;
    let adjustedAway = awayMean;
    if (recentH2h.length > 0) {
      const weights = recentH2h.map((item, index) => {
        const supplied = Number(item.recencyWeight);
        return Number.isFinite(supplied) && supplied > 0 ? supplied : 1 / (index + 1);
      });
      const totalWeight = weights.reduce((sum, value) => sum + value, 0);
      if (totalWeight > 0) {
        const h2hHome = recentH2h.reduce((sum, item, index) =>
          sum + (item.homeTeamId === homeTeamId ? Number(item.homeScore) : Number(item.awayScore)) * weights[index], 0) / totalWeight;
        const h2hAway = recentH2h.reduce((sum, item, index) =>
          sum + (item.homeTeamId === homeTeamId ? Number(item.awayScore) : Number(item.homeScore)) * weights[index], 0) / totalWeight;
        const h2hWeight = recentH2h.length >= 3 ? 0.10 : recentH2h.length === 2 ? 0.06 : 0.03;
        adjustedHome = homeMean * (1 - h2hWeight) + h2hHome * h2hWeight;
        adjustedAway = awayMean * (1 - h2hWeight) + h2hAway * h2hWeight;
      }
    }

    const homeSamples = Math.max(
      context.homeScoring?.fixturesPlayed ?? 0,
      context.homeAwayRecord?.home.played ?? 0,
      homeRecent?.sampleSize ?? 0,
    );
    const awaySamples = Math.max(
      context.awayScoring?.fixturesPlayed ?? 0,
      context.awayAwayRecord?.away.played ?? 0,
      awayRecent?.sampleSize ?? 0,
    );
    const sampleSize = Math.max(homeSamples, awaySamples, recentH2h.length);
    const hasObservedEvidence = homeSamples > 0 || awaySamples > 0
      || competitionSamples > 0 || recentH2h.length > 0;

    // Quality remains an honest evidence measure. It is deliberately not a
    // gate for the mandatory Match Result baseline price.
    const homeTeamCoverage = Math.min(1, homeSamples / 10);
    const awayTeamCoverage = Math.min(1, awaySamples / 10);
    const teamCoverage = (homeTeamCoverage + awayTeamCoverage) / 2;
    const balancedTeamCoverage = Math.min(1, sampleSize / 10);
    const venueCoverage = (
      Number((context.homeAwayRecord?.home?.played ?? 0) > 0)
      + Number((context.awayAwayRecord?.away?.played ?? 0) > 0)
    ) / 2;
    const competitionCoverage = Math.min(1, competitionSamples / 10);
    const h2hCoverage = Math.min(1, recentH2h.length / 3);
    const recentCoverage = Math.max(homeRecent ? 0.5 : 0, awayRecent ? 0.5 : 0)
      + (homeRecent && awayRecent ? 0.5 : 0);
    const quality = clamp(
      0.05 + 0.20 * teamCoverage + 0.10 * balancedTeamCoverage
        + 0.15 * venueCoverage + 0.20 * competitionCoverage
        + 0.10 * h2hCoverage + 0.10 * recentCoverage,
      0.05,
      0.96,
    );

    const observedHomeShare = this.periodShare(context.homeTeamData, homeTeamId, 'FIRST_HALF');
    const observedAwayShare = this.periodShare(context.awayTeamData, awayTeamId, 'FIRST_HALF');
    const observedPeriodSplit = observedHomeShare !== null && observedAwayShare !== null;
    const firstHomeShare = observedHomeShare ?? ODDS_CONFIG.firstHalfGoalShare;
    const firstAwayShare = observedAwayShare ?? ODDS_CONFIG.firstHalfGoalShare;
    const firstHomeMean = adjustedHome * clamp(firstHomeShare, 0.32, 0.60);
    const firstAwayMean = adjustedAway * clamp(firstAwayShare, 0.32, 0.60);
    const secondHomeMean = Math.max(0.05, adjustedHome - firstHomeMean);
    const secondAwayMean = Math.max(0.05, adjustedAway - firstAwayMean);

    return {
      full: this.scoreMatrix(adjustedHome, adjustedAway),
      first: this.scoreMatrix(firstHomeMean, firstAwayMean),
      second: this.scoreMatrix(secondHomeMean, secondAwayMean),
      quality,
      sampleSize,
      observedPeriodSplit,
      oddsBasis: hasObservedEvidence ? 'HISTORICAL_ONLY' : 'PRIOR_ONLY',
    };
  }

  private progressiveGoalRate(
    venuePlayed: number,
    venueTotal: number | undefined,
    seasonAverage: number | undefined,
    seasonSamples: number,
    prior: number,
  ): number {
    const safeVenuePlayed = Math.max(0, Number(venuePlayed) || 0);
    const safeSeasonSamples = Math.max(0, Number(seasonSamples) || 0);
    const venueRate = safeVenuePlayed > 0
      && typeof venueTotal === 'number'
      && Number.isFinite(venueTotal)
      && venueTotal >= 0
      ? venueTotal / safeVenuePlayed
      : undefined;
    const safeSeasonAverage = safeSeasonSamples > 0
      && typeof seasonAverage === 'number'
      && Number.isFinite(seasonAverage)
      && seasonAverage >= 0
      ? seasonAverage
      : undefined;

    let observedRate = safeSeasonAverage ?? venueRate ?? prior;
    let observedSamples = safeSeasonSamples || safeVenuePlayed;
    if (venueRate !== undefined && safeSeasonAverage !== undefined) {
      const venueWeight = Math.min(0.75, safeVenuePlayed / (safeVenuePlayed + 3));
      observedRate = safeSeasonAverage * (1 - venueWeight) + venueRate * venueWeight;
      observedSamples = Math.max(safeSeasonSamples, safeVenuePlayed);
    }
    if (observedSamples <= 0) return prior;

    const priorSamples = ODDS_CONFIG.baselinePriorMatches;
    return clamp(
      (observedRate * observedSamples + prior * priorSamples) / (observedSamples + priorSamples),
      0.10,
      5.0,
    );
  }

  private progressiveCompetitionRate(
    observedRate: number | undefined,
    sampleSize: number,
    prior: number,
  ): number {
    if (!Number.isFinite(Number(observedRate)) || sampleSize <= 0) return prior;
    const priorSamples = ODDS_CONFIG.baselinePriorMatches * 1.5;
    return clamp(
      (Number(observedRate) * sampleSize + prior * priorSamples) / (sampleSize + priorSamples),
      0.10,
      5.0,
    );
  }

  private recentGoalRates(
    teamData: SportsTeamReadModel | null,
    teamId: string,
    competitionId: string,
  ): { goalsFor: number; goalsAgainst: number; sampleSize: number } | null {
    if (!teamData) return null;

    const observations = new Map<string, {
      fixtureId: string;
      kickoffAt: Date;
      competitionId?: string;
      goalsFor: number;
      goalsAgainst: number;
    }>();

    const addObservation = (
      fixtureIdValue: unknown,
      kickoffValue: unknown,
      competitionValue: unknown,
      goalsForValue: unknown,
      goalsAgainstValue: unknown,
    ): void => {
      const fixtureId = String(fixtureIdValue ?? '').trim();
      const kickoffAt = kickoffValue instanceof Date ? kickoffValue : new Date(String(kickoffValue ?? ''));
      const goalsFor = Number(goalsForValue);
      const goalsAgainst = Number(goalsAgainstValue);
      if (
        !fixtureId || !Number.isFinite(kickoffAt.getTime())
        || !Number.isFinite(goalsFor) || goalsFor < 0
        || !Number.isFinite(goalsAgainst) || goalsAgainst < 0
      ) return;
      observations.set(fixtureId, {
        fixtureId,
        kickoffAt,
        competitionId: String(competitionValue ?? '').trim() || undefined,
        goalsFor,
        goalsAgainst,
      });
    };

    // The incremental Sports form projection is the preferred historical input.
    for (const form of teamData.form ?? []) {
      for (const result of form.results ?? []) {
        addObservation(
          result.fixtureId,
          result.kickoffAt,
          form.competitionId,
          result.goalsFor,
          result.goalsAgainst,
        );
      }
    }

    // Fixture snapshots are a fallback when form projections are not available.
    for (const fixture of teamData.recentFixtures ?? []) {
      const state = String(fixture.status?.state ?? '').toUpperCase();
      const isCompleted = fixture.status?.isFinal === true
        || state === 'COMPLETED'
        || Boolean(fixture.completedAt);
      if (!isCompleted) continue;
      const team = fixture.competitors?.find((item) => item.teamId === teamId);
      const opponent = fixture.competitors?.find((item) => item.teamId !== teamId);
      if (!team || !opponent) continue;
      addObservation(
        fixture.id,
        fixture.kickoffAt,
        fixture.competitionId,
        team.score,
        opponent.score,
      );
    }

    const allResults = [...observations.values()];
    const competitionResults = allResults.filter((record) => !record.competitionId || record.competitionId === competitionId);
    const results = (competitionResults.length ? competitionResults : allResults)
      .sort((left, right) => right.kickoffAt.getTime() - left.kickoffAt.getTime())
      .slice(0, 5);
    if (!results.length) return null;

    let weightedGoalsFor = 0;
    let weightedGoalsAgainst = 0;
    let totalWeight = 0;
    results.forEach((item, index) => {
      const weight = 1 / (1 + index * 0.18);
      weightedGoalsFor += item.goalsFor * weight;
      weightedGoalsAgainst += item.goalsAgainst * weight;
      totalWeight += weight;
    });
    if (!totalWeight) return null;
    return {
      goalsFor: weightedGoalsFor / totalWeight,
      goalsAgainst: weightedGoalsAgainst / totalWeight,
      sampleSize: results.length,
    };
  }

  private periodShare(teamData: SportsTeamReadModel | null, teamId: string, period: 'FIRST_HALF'): number | null {
    if (!teamData?.recentFixtures?.length) return null;
    const observations: number[] = [];
    for (const fixture of teamData.recentFixtures) {
      const periodScores = Array.isArray(fixture.periodScores) ? fixture.periodScores : [];
      const competitors = Array.isArray(fixture.competitors) ? fixture.competitors : [];
      const total = periodScores.reduce((sum, item) => sum + (item.teamId === teamId && Number(item.period) === 1 ? Number(item.score) || 0 : 0), 0);
      const full = Number(competitors.find((item) => item.teamId === teamId)?.score);
      if (Number.isFinite(full) && full > 0 && periodScores.some((item) => item.teamId === teamId && Number(item.period) === 1)) {
        observations.push(clamp(total / full, 0.05, 0.95));
      }
    }
    if (observations.length < 1) return null;
    return observations.reduce((sum, value) => sum + value, 0) / observations.length;
  }

  /**
   * Readiness is an eligibility check for the fixture, not a historical sample
   * quality gate. Every supported market is calculated from observed data and
   * configured priors when its own sample is sparse or absent.
   */
  private isMarketReady(
    _market: CanonicalMarketDefinition,
    readiness: SportsFixtureReadiness,
  ): boolean {
    return readiness?.fixtureEligible === true;
  }

  private priceScoreMarkets(context: OddsPricingContext, model: { full: ScoreMatrix; first: ScoreMatrix; second: ScoreMatrix; quality: number; sampleSize: number; observedPeriodSplit: boolean; oddsBasis: 'HISTORICAL_ONLY' | 'PRIOR_ONLY' }, out: Map<string, ModelSelectionPrice>): void {
    const homeTeam = context.match.homeTeam?.displayName ?? context.match.homeTeam?.name ?? 'Home Team';
    const awayTeam = context.match.awayTeam?.displayName ?? context.match.awayTeam?.name ?? 'Away Team';
    for (const market of FOOTBALL_MARKET_CATALOG) {
      const isSportsStatisticsMarket = market.family === 'STATISTICS';
      if (market.pricingEnabled !== true || isSportsStatisticsMarket) continue;
      if (!this.isMarketReady(market, context.readiness)) continue;
      const selections = expandCanonicalSelections(market, homeTeam, awayTeam);
      for (const selection of selections) {
        const probability = this.scoreMarketProbability(market, selection, model.full, model.first, model.second);
        if (probability === null) continue;
        const periodQuality = market.model === 'PERIOD_MATRIX' && !model.observedPeriodSplit ? model.quality * 0.55 : model.quality;
        this.addPrice(out, market, selection, probability, periodQuality, model.sampleSize, this.scoreMethod(market), model.oddsBasis);
      }
    }
  }

  private scoreMarketProbability(market: CanonicalMarketDefinition, selection: CanonicalExpandedSelection, full: ScoreMatrix, first: ScoreMatrix, second: ScoreMatrix): number | null {
    const key = selection.key;
    const result = (matrix: ScoreMatrix, selected: 'HOME' | 'DRAW' | 'AWAY') => this.matrixProbability(matrix.values, (h, a) => selected === 'HOME' ? h > a : selected === 'AWAY' ? a > h : h === a);
    const total = (matrix: ScoreMatrix, selected: (h: number, a: number) => boolean) => this.matrixProbability(matrix.values, selected);
    const staticProbability = (selected: string, yesProbability: number) => selected === 'YES' ? yesProbability : selected === 'NO' ? 1 - yesProbability : null;

    if (market.selectionMode === 'OVER_UNDER' && selection.line !== undefined) {
      const matrix = market.id === 'FIRST_HALF_TOTAL_GOALS' ? first
        : market.id === 'SECOND_HALF_TOTAL_GOALS' ? second
        : full;
      const over = selection.key.startsWith('OVER_');
      const target = (h: number, a: number): number =>
        market.id === 'HOME_TEAM_GOALS_OVER_UNDER' ? h
          : market.id === 'AWAY_TEAM_GOALS_OVER_UNDER' ? a
          : h + a;
      if (market.id === 'ASIAN_TOTAL_GOALS') {
        let win = 0;
        let loss = 0;
        for (let h = 0; h < matrix.values.length; h += 1) for (let a = 0; a < matrix.values[h].length; a += 1) {
          const goals = target(h, a);
          if (over ? goals > selection.line! : goals < selection.line!) win += matrix.values[h][a];
          else if (goals !== selection.line) loss += matrix.values[h][a];
        }
        return win + loss > 0 ? win / (win + loss) : null;
      }
      return this.matrixProbability(matrix.values, (h, a) => over
        ? target(h, a) > selection.line!
        : target(h, a) < selection.line!);
    }
    if (market.selectionMode === 'ASIAN_HANDICAP' && selection.handicap !== undefined && selection.side) {
      let win = 0; let loss = 0;
      for (let h = 0; h < full.values.length; h += 1) for (let a = 0; a < full.values[h].length; a += 1) {
        const difference = selection.side === 'HOME' ? h + selection.handicap - a : a + selection.handicap - h;
        const probability = full.values[h][a];
        if (difference > 0) win += probability; else if (difference < 0) loss += probability;
      }
      const decisive = win + loss;
      return decisive > 0 ? win / decisive : null;
    }
    if (market.selectionMode === 'EUROPEAN_HANDICAP' && selection.handicap !== undefined) {
      return this.matrixProbability(full.values, (home, away) => {
        const adjusted = home + selection.handicap!;
        const resultKey = adjusted > away ? 'HOME_WIN' : adjusted < away ? 'AWAY_WIN' : 'DRAW';
        return selection.key.startsWith(resultKey);
      });
    }

    switch (market.id) {
      case 'MATCH_RESULT':
      case 'CORNER_MATCH_RESULT':
        return key === 'HOME_WIN' ? result(full, 'HOME') : key === 'DRAW' ? result(full, 'DRAW') : key === 'AWAY_WIN' ? result(full, 'AWAY') : null;
      case 'DOUBLE_CHANCE':
        return key === 'HOME_OR_DRAW' ? result(full, 'HOME') + result(full, 'DRAW') : key === 'DRAW_OR_AWAY' ? result(full, 'DRAW') + result(full, 'AWAY') : key === 'HOME_OR_AWAY' ? result(full, 'HOME') + result(full, 'AWAY') : null;
      case 'FIRST_HALF_DOUBLE_CHANCE':
        return key === 'HOME_OR_DRAW' ? result(first, 'HOME') + result(first, 'DRAW') : key === 'DRAW_OR_AWAY' ? result(first, 'DRAW') + result(first, 'AWAY') : key === 'HOME_OR_AWAY' ? result(first, 'HOME') + result(first, 'AWAY') : null;
      case 'DRAW_NO_BET': {
        const homeWin = result(full, 'HOME');
        const awayWin = result(full, 'AWAY');
        const decisive = homeWin + awayWin;
        return decisive > 0 ? (key === 'HOME_DNB' ? homeWin / decisive : key === 'AWAY_DNB' ? awayWin / decisive : null) : null;
      }
      case 'BOTH_TEAMS_TO_SCORE':
        return staticProbability(key, total(full, (h, a) => h > 0 && a > 0));
      case 'BOTH_TEAMS_TO_SCORE_AND_RESULT': {
        const expectedResult = key.startsWith('HOME_') ? 'HOME' : key.startsWith('DRAW_') ? 'DRAW' : key.startsWith('AWAY_') ? 'AWAY' : null;
        const expectedBtts = key.endsWith('_YES') ? true : key.endsWith('_NO') ? false : null;
        if (!expectedResult || expectedBtts === null) return null;
        return total(full, (h, a) => {
          const actualResult = h > a ? 'HOME' : a > h ? 'AWAY' : 'DRAW';
          return actualResult === expectedResult && ((h > 0 && a > 0) === expectedBtts);
        });
      }
      case 'BOTH_TEAMS_TO_SCORE_AND_TOTAL_GOALS': {
        if (selection.line === undefined || !selection.side) return null;
        const expectedBtts = key.startsWith('YES_');
        return total(full, (h, a) => {
          const btts = h > 0 && a > 0;
          const goals = h + a;
          const lineOutcome = selection.side === 'OVER' ? goals > selection.line! : goals < selection.line!;
          return btts === expectedBtts && lineOutcome;
        });
      }
      case 'HOME_TEAM_TO_SCORE':
        return staticProbability(key, total(full, (h) => h > 0));
      case 'AWAY_TEAM_TO_SCORE':
        return staticProbability(key, total(full, (_h, a) => a > 0));
      case 'HOME_TEAM_CLEAN_SHEET':
        return staticProbability(key, total(full, (_h, a) => a === 0));
      case 'AWAY_TEAM_CLEAN_SHEET':
        return staticProbability(key, total(full, (h) => h === 0));
      case 'HOME_TEAM_TO_WIN_TO_NIL':
        return staticProbability(key, total(full, (h, a) => h > a && a === 0));
      case 'AWAY_TEAM_TO_WIN_TO_NIL':
        return staticProbability(key, total(full, (h, a) => a > h && h === 0));
      case 'TOTAL_GOALS_ODD_EVEN':
        return this.oddEvenProbability(full, key === 'ODD');
      case 'EXACT_TOTAL_GOALS': {
        const count = key === 'GOALS_6_PLUS' ? null : Number(key.replace('GOALS_', ''));
        return count === null ? total(full, (h, a) => h + a >= 6) : Number.isFinite(count) ? total(full, (h, a) => h + a === count) : null;
      }
      case 'TOTAL_GOALS_RANGE': {
        const match = key.match(/^GOALS_(\d+)_(\d+)$/);
        if (key === 'GOALS_6_PLUS') return total(full, (h, a) => h + a >= 6);
        if (!match) return null;
        const low = Number(match[1]); const high = Number(match[2]);
        return total(full, (h, a) => h + a >= low && h + a <= high);
      }
      case 'CORRECT_SCORE':
      case 'HALF_TIME_CORRECT_SCORE': {
        const matrix = market.id === 'HALF_TIME_CORRECT_SCORE' ? first : full;
        const max = market.id === 'HALF_TIME_CORRECT_SCORE' ? 3 : 5;
        if (selection.homeGoals !== undefined && selection.awayGoals !== undefined) return total(matrix, (h, a) => h === selection.homeGoals && a === selection.awayGoals);
        if (key === 'ANY_OTHER_HOME') return total(matrix, (h, a) => (h > max || a > max) && h > a);
        if (key === 'ANY_OTHER_DRAW') return total(matrix, (h, a) => (h > max || a > max) && h === a);
        if (key === 'ANY_OTHER_AWAY') return total(matrix, (h, a) => (h > max || a > max) && a > h);
        return null;
      }
      case 'WINNING_MARGIN': {
        if (key === 'DRAW') return result(full, 'DRAW');
        if (key.startsWith('HOME_BY_1')) return total(full, (h, a) => h - a === 1);
        if (key.startsWith('HOME_BY_2')) return total(full, (h, a) => h - a === 2);
        if (key.startsWith('HOME_BY_3')) return total(full, (h, a) => h - a >= 3);
        if (key.startsWith('AWAY_BY_1')) return total(full, (h, a) => a - h === 1);
        if (key.startsWith('AWAY_BY_2')) return total(full, (h, a) => a - h === 2);
        if (key.startsWith('AWAY_BY_3')) return total(full, (h, a) => a - h >= 3);
        return null;
      }
      case 'HALF_TIME_RESULT':
        return key === 'HOME_WIN' ? result(first, 'HOME') : key === 'DRAW' ? result(first, 'DRAW') : key === 'AWAY_WIN' ? result(first, 'AWAY') : null;
      case 'SECOND_HALF_RESULT':
        return key === 'HOME_WIN' ? result(second, 'HOME') : key === 'DRAW' ? result(second, 'DRAW') : key === 'AWAY_WIN' ? result(second, 'AWAY') : null;
      case 'HALF_TIME_GOALS_ODD_EVEN':
        return this.oddEvenProbability(first, key === 'ODD');
      case 'GOAL_IN_BOTH_HALVES': {
        const firstGoal = 1 - total(first, (h, a) => h === 0 && a === 0);
        const secondGoal = 1 - total(second, (h, a) => h === 0 && a === 0);
        return staticProbability(key, firstGoal * secondGoal);
      }
      case 'HOME_TEAM_TO_SCORE_IN_BOTH_HALVES': {
        const p = (1 - total(first, (h) => h === 0)) * (1 - total(second, (h) => h === 0));
        return staticProbability(key, p);
      }
      case 'AWAY_TEAM_TO_SCORE_IN_BOTH_HALVES': {
        const p = (1 - total(first, (_h, a) => a === 0)) * (1 - total(second, (_h, a) => a === 0));
        return staticProbability(key, p);
      }
      case 'BOTH_TEAMS_TO_SCORE_FIRST_HALF':
        return staticProbability(key, total(first, (h, a) => h > 0 && a > 0));
      case 'BOTH_TEAMS_TO_SCORE_SECOND_HALF':
        return staticProbability(key, total(second, (h, a) => h > 0 && a > 0));
      case 'MOST_GOALS_HALF': {
        const probabilities = this.comparePeriodMatrices(first, second);
        return key === 'FIRST_HALF' ? probabilities.first : key === 'SECOND_HALF' ? probabilities.second : key === 'EQUAL' ? probabilities.equal : null;
      }
      case 'HALF_TIME_FULL_TIME': {
        const ht = key.split('_')[0]; const ft = key.split('_')[1];
        if (!ht || !ft) return null;
        return this.jointHalfFullProbability(first, second, ht, ft);
      }
      default:
        return null;
    }
  }

  /** Prices each team-stat market independently from observed values or its own prior. */
  private priceStatMarkets(context: OddsPricingContext, out: Map<string, ModelSelectionPrice>): void {
    for (const market of FOOTBALL_MARKET_CATALOG) {
      if (
        market.pricingEnabled !== true ||
        market.family !== 'STATISTICS' ||
        market.model !== 'COUNT_MODEL' ||
        !market.statisticKey ||
        !this.isMarketReady(market, context.readiness)
      ) continue;

      const input = this.countModelInputs(market, context);
      if (!input) continue;
      for (const selection of expandCanonicalSelections(market)) {
        let probability: number | null = null;
        if (market.selectionMode === 'OVER_UNDER' && selection.line !== undefined) {
          const mean = this.statisticScope(market.id) === 'HOME'
            ? input.home
            : this.statisticScope(market.id) === 'AWAY'
              ? input.away
              : input.total;
          probability = selection.key.startsWith('OVER_')
            ? this.poissonOver(mean, selection.line)
            : 1 - this.poissonOver(mean, selection.line);
        } else if (selection.key === 'ODD' || selection.key === 'EVEN') {
          probability = this.poissonOddProbability(input.total, selection.key === 'ODD');
        } else if (market.id === 'CORNER_MATCH_RESULT') {
          const matrix = this.scoreMatrix(input.home, input.away);
          probability = selection.key === 'HOME_WIN'
            ? this.matrixProbability(matrix.values, (home, away) => home > away)
            : selection.key === 'AWAY_WIN'
              ? this.matrixProbability(matrix.values, (home, away) => away > home)
              : selection.key === 'DRAW'
                ? this.matrixProbability(matrix.values, (home, away) => home === away)
                : null;
        }
        if (probability === null) continue;
        this.addPrice(
          out,
          market,
          selection,
          probability,
          input.dataQuality,
          input.sampleSize,
          'SPORTS_DERIVED_TEAM_STATISTICS_POISSON',
          input.sampleSize > 0 ? 'HISTORICAL_ONLY' : 'PRIOR_ONLY',
        );
      }
    }
  }

  private countModelInputs(market: CanonicalMarketDefinition, context: OddsPricingContext): CountModelInputs {
    const homeEstimate = this.statAverage(context.homeStatistics, market.statisticKey);
    const awayEstimate = this.statAverage(context.awayStatistics, market.statisticKey);
    const prior = this.statisticPrior(market.statisticKey);
    const home = this.progressiveStatisticRate(homeEstimate, prior);
    const away = this.progressiveStatisticRate(awayEstimate, prior);
    const homeSamples = homeEstimate?.sampleSize ?? 0;
    const awaySamples = awayEstimate?.sampleSize ?? 0;
    const sampleSize = Math.max(homeSamples, awaySamples);
    const sideCoverage = (homeEstimate ? 1 : 0) + (awayEstimate ? 1 : 0);
    const sampleCoverage = Math.min(1, sampleSize / 8);
    const competitionAvailable = Number(context.competitionScoring?.fixturesPlayed ?? 0) > 0;
    const dataQuality = clamp(
      0.18 + 0.52 * sampleCoverage + 0.12 * (sideCoverage / 2)
        + (competitionAvailable ? 0.08 : 0),
      0.05,
      0.90,
    );

    return {
      home,
      away,
      total: home + away,
      sampleSize,
      dataQuality,
    };
  }

  private progressiveStatisticRate(estimate: StatisticEstimate | null, prior: number): number {
    if (!estimate || estimate.sampleSize <= 0 || !Number.isFinite(estimate.average)) return prior;
    const priorSamples = ODDS_CONFIG.statisticPriorMatches;
    return clamp(
      (estimate.average * estimate.sampleSize + prior * priorSamples)
        / (estimate.sampleSize + priorSamples),
      0.01,
      100,
    );
  }

  private statisticPrior(key?: string): number {
    const priors = ODDS_CONFIG.statisticPriors;
    switch (key) {
      case 'corners': return priors.corners;
      case 'shots': return priors.shots;
      case 'shotsOnTarget': return priors.shotsOnTarget;
      case 'cards': return priors.cards;
      case 'yellowCards': return priors.yellowCards;
      case 'redCards': return priors.redCards;
      case 'fouls': return priors.fouls;
      case 'offsides': return priors.offsides;
      default: return priors.shots;
    }
  }

  private statisticScope(marketId: string): 'HOME' | 'AWAY' | 'TOTAL' {
    if (marketId.startsWith('HOME_')) return 'HOME';
    if (marketId.startsWith('AWAY_')) return 'AWAY';
    return 'TOTAL';
  }

  private statAverage(aggregate: SportsTeamStatisticsAggregateRecord | null, key?: string): StatisticEstimate | null {
    if (!aggregate || !key) return null;
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (normalizedKey === 'cards') {
      const explicitTotal = this.findStatistic(aggregate, ['cards', 'totalcards']);
      if (explicitTotal) return explicitTotal;
      const yellow = this.findStatistic(aggregate, this.statAliases('yellowCards'));
      const red = this.findStatistic(aggregate, this.statAliases('redCards'));
      if (!yellow && !red) return null;
      return {
        average: (yellow?.average ?? ODDS_CONFIG.statisticPriors.yellowCards)
          + (red?.average ?? ODDS_CONFIG.statisticPriors.redCards),
        sampleSize: Math.max(yellow?.sampleSize ?? 0, red?.sampleSize ?? 0),
      };
    }
    return this.findStatistic(aggregate, this.statAliases(key));
  }

  private findStatistic(aggregate: SportsTeamStatisticsAggregateRecord, keys: string[]): StatisticEstimate | null {
    const accepted = new Set(keys.map(normalizeKey));
    const stat = aggregate.statistics.find((item) =>
      accepted.has(normalizeKey(item.key)) || accepted.has(normalizeKey(item.name)) ||
      (item.category ? accepted.has(normalizeKey(item.category)) : false),
    );
    if (!stat || !Number.isFinite(stat.average) || stat.average < 0 || !Number.isFinite(stat.sampleSize) || stat.sampleSize < 1) return null;
    return { average: stat.average, sampleSize: Math.floor(stat.sampleSize) };
  }

  private statAliases(key: string): string[] {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    const aliases: Record<string, string[]> = {
      corners: ['corners', 'cornersfor', 'woncorners', 'cornerkicks', 'cornerkickswon', 'totalcorners'],
      shots: ['shots', 'totalshots', 'shotsattempted', 'shotsattemptedtotal'],
      shotsontarget: ['shotsontarget', 'totalshotsontarget', 'shotsongoal', 'ontargetattempts'],
      cards: ['cards', 'yellowcards', 'redcards', 'totalcards'],
      yellowcards: ['yellowcards', 'yellowcard'],
      redcards: ['redcards', 'redcard'],
      fouls: ['fouls', 'foulscommitted', 'foulcommitted', 'totalfouls'],
      offsides: ['offsides', 'offside', 'totaloffsides'],
    };
    return aliases[normalizedKey] ?? [normalizeKey(key)];
  }

  private addPrice(
    out: Map<string, ModelSelectionPrice>,
    market: CanonicalMarketDefinition,
    selection: CanonicalExpandedSelection,
    probability: number,
    quality: number,
    sampleSize: number,
    method: string,
    oddsBasis: 'HISTORICAL_ONLY' | 'PRIOR_ONLY' = 'HISTORICAL_ONLY',
  ): void {
    if (!Number.isFinite(probability)) return;

    const safeProbability = clamp(
      probability,
      ODDS_CONFIG.modelProbabilityFloor,
      ODDS_CONFIG.modelProbabilityCeiling,
    );
    const fairOdds = Math.max(1.0001, round(1 / safeProbability, 4));
    if (!Number.isFinite(fairOdds) || fairOdds <= 1 || fairOdds > ODDS_CONFIG.maximumDecimalOdds) return;

    const key = `${market.id}:${selection.key}:${selection.line ?? '-'}`;
    out.set(key, {
      marketId: market.id,
      selectionKey: selection.key,
      ...(selection.line !== undefined ? { line: selection.line } : {}),
      fairProbability: round(safeProbability),
      fairOdds,
      dataQuality: round(Number.isFinite(quality) ? clamp(quality, 0, 1) : 0, 4),
      sampleSize: Number.isFinite(sampleSize) ? Math.max(0, Math.floor(sampleSize)) : 0,
      calculationMethod: method,
      predictionReady: true,
      oddsBasis,
    });
  }

  private scoreMethod(market: CanonicalMarketDefinition): string {
    return market.model === 'PERIOD_MATRIX'
      ? 'SPORTS_SCORE_MATRIX_PERIOD_SPLIT'
      : market.selectionMode === 'ASIAN_HANDICAP'
        ? 'SPORTS_SCORE_MATRIX_ASIAN_HANDICAP'
        : market.selectionMode === 'EUROPEAN_HANDICAP'
          ? 'SPORTS_SCORE_MATRIX_EUROPEAN_HANDICAP'
          : 'SPORTS_SCORE_MATRIX_POISSON';
  }

  private scoreMatrix(homeMean: number, awayMean: number): ScoreMatrix {
    const max = ODDS_CONFIG.maximumModelGoals;
    const home = Array.from({ length: max + 1 }, (_, goals) => this.poissonPmf(goals, homeMean));
    const away = Array.from({ length: max + 1 }, (_, goals) => this.poissonPmf(goals, awayMean));
    const values = home.map((homeProbability) => away.map((awayProbability) => homeProbability * awayProbability));
    const total = values.flat().reduce((sum, value) => sum + value, 0);
    if (total > 0) for (let h = 0; h < values.length; h += 1) for (let a = 0; a < values[h].length; a += 1) values[h][a] /= total;
    return { values, homeMean, awayMean };
  }

  private poissonPmf(k: number, mean: number): number {
    if (mean <= 0) return k === 0 ? 1 : 0;
    let factorial = 1;
    for (let i = 2; i <= k; i += 1) factorial *= i;
    return Math.exp(-mean) * mean ** k / factorial;
  }

  private poissonOver(mean: number, line: number): number {
    if (!Number.isFinite(mean) || mean < 0) return 0.5;
    const firstWinningCount = Math.floor(line) + 1;
    let cumulative = 0;
    for (let k = 0; k < firstWinningCount; k += 1) cumulative += this.poissonPmf(k, mean);
    return clamp(1 - cumulative, 0, 1);
  }

  private poissonOddProbability(mean: number, odd: boolean): number {
    const evenProbability = (1 + Math.exp(-2 * Math.max(0, mean))) / 2;
    return odd ? 1 - evenProbability : evenProbability;
  }

  private oddEvenProbability(matrix: ScoreMatrix, odd: boolean): number {
    const pOdd = this.matrixProbability(matrix.values, (h, a) => (h + a) % 2 === 1);
    return odd ? pOdd : 1 - pOdd;
  }

  private matrixProbability(matrix: number[][], predicate: (home: number, away: number) => boolean): number {
    let probability = 0;
    for (let home = 0; home < matrix.length; home += 1) for (let away = 0; away < matrix[home].length; away += 1) if (predicate(home, away)) probability += matrix[home][away];
    return clamp(probability, 0, 1);
  }

  private comparePeriodMatrices(first: ScoreMatrix, second: ScoreMatrix): { first: number; second: number; equal: number } {
    let firstWins = 0; let secondWins = 0; let equal = 0;
    for (let h1 = 0; h1 < first.values.length; h1 += 1) for (let a1 = 0; a1 < first.values[h1].length; a1 += 1) {
      const p1 = first.values[h1][a1]; const total1 = h1 + a1;
      for (let h2 = 0; h2 < second.values.length; h2 += 1) for (let a2 = 0; a2 < second.values[h2].length; a2 += 1) {
        const probability = p1 * second.values[h2][a2]; const total2 = h2 + a2;
        if (total1 > total2) firstWins += probability; else if (total2 > total1) secondWins += probability; else equal += probability;
      }
    }
    return { first: firstWins, second: secondWins, equal };
  }

  private jointHalfFullProbability(first: ScoreMatrix, second: ScoreMatrix, ht: string, ft: string): number {
    const token = (home: number, away: number): string => home > away ? 'HOME' : away > home ? 'AWAY' : 'DRAW';
    let probability = 0;
    for (let h1 = 0; h1 < first.values.length; h1 += 1) for (let a1 = 0; a1 < first.values[h1].length; a1 += 1) {
      if (token(h1, a1) !== ht) continue;
      for (let h2 = 0; h2 < second.values.length; h2 += 1) for (let a2 = 0; a2 < second.values[h2].length; a2 += 1) {
        if (token(h1 + h2, a1 + a2) === ft) probability += first.values[h1][a1] * second.values[h2][a2];
      }
    }
    return probability;
  }

  private weightedMean(items: Array<{ value: number | undefined; weight: number }>): number | null {
    const valid = items.filter((item) => item.value !== undefined && Number.isFinite(item.value));
    if (!valid.length) return null;
    const weight = valid.reduce((sum, item) => sum + item.weight, 0);
    const mean = valid.reduce((sum, item) => sum + item.value! * item.weight, 0) / weight;
    return clamp(mean, 0.10, 5.0);
  }
}

