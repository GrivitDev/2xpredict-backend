import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import type {
  ExpectedGoalsModel,
  MarketOddsBaseline,
  PredictionMatchContext,
  PredictionModelInput,
} from '../interfaces/prediction-match-context.interface';
import { ExpectedGoalsService } from './expected-goals.service';
import { MarketOddsService } from './market-odds.service';
import { PredictionMathUtil } from '../utils/prediction-math.util';

/**
 * Builds the one shared probability context consumed by every market engine.
 *
 * Score-based markets share one expected-goals model and one full-time score
 * matrix. Period matrices are derived from the same expected-goals result so
 * every market calculation starts from a consistent fixture feature set.
 *
 * Current Grivit 1X2 odds are optional enrichment. They can adjust the three-way
 * result distribution, but they cannot replace the historical scoring baseline
 * or prevent a prediction from being generated when no usable quote exists.
 */
@Injectable()
export class PredictionFeatureBuilderService {
  constructor(
    private readonly expectedGoalsService: ExpectedGoalsService,
    private readonly marketOddsService: MarketOddsService,
  ) {}

  build(
    context: PredictionMatchContext,
    modelVersion: string,
  ): PredictionModelInput {
    this.assertContext(context);

    // Single shared team/competition/venue/form calculation for the fixture.
    const expectedGoals = this.expectedGoalsService.estimate(context);
    this.assertExpectedGoals(expectedGoals, context.fixture.eventId);

    // Only fresh, complete Grivit or recognized provider 1X2 prices are accepted.
    // MarketOddsService normalizes the three implied probabilities before blending.
    const marketOdds = this.marketOddsService.extractMatchResultOdds(context);

    const scoreMatrixBase = PredictionMathUtil.scoreMatrix(
      expectedGoals.home,
      expectedGoals.away,
      PREDICTION_ENGINE_CONFIG.model.maxGoals,
    );

    const scoreMatrix = this.reconcileFullTimeMatrix(
      scoreMatrixBase,
      marketOdds,
    );

    // Period matrices use the same expected-goals model and the observed or
    // configured first-half goal shares supplied by Sports feature preparation.
    const firstHalfMatrix = PredictionMathUtil.scoreMatrix(
      expectedGoals.home * expectedGoals.homeFirstHalfGoalShare,
      expectedGoals.away * expectedGoals.awayFirstHalfGoalShare,
      PREDICTION_ENGINE_CONFIG.model.maxGoals,
    );
    const secondHalfMatrix = PredictionMathUtil.scoreMatrix(
      expectedGoals.home * (1 - expectedGoals.homeFirstHalfGoalShare),
      expectedGoals.away * (1 - expectedGoals.awayFirstHalfGoalShare),
      PREDICTION_ENGINE_CONFIG.model.maxGoals,
    );

    return {
      context,
      expectedGoals,
      scoreMatrix,
      firstHalfMatrix,
      secondHalfMatrix,
      marketOdds,
      modelVersion,
    };
  }

  private reconcileFullTimeMatrix(
    scoreMatrixBase: number[][],
    marketOdds: MarketOddsBaseline | null,
  ): number[][] {
    if (
      !marketOdds
      || !Number.isFinite(marketOdds.home)
      || !Number.isFinite(marketOdds.draw)
      || !Number.isFinite(marketOdds.away)
      || marketOdds.home < 0
      || marketOdds.draw < 0
      || marketOdds.away < 0
    ) {
      return scoreMatrixBase;
    }

    const total = marketOdds.home + marketOdds.draw + marketOdds.away;
    if (!Number.isFinite(total) || total <= 0) return scoreMatrixBase;

    const modelResult = PredictionMathUtil.resultProbabilities(scoreMatrixBase);
    const oddsWeight = PREDICTION_ENGINE_CONFIG.model.oddsBlendWeight;
    const reconciledResult = PredictionMathUtil.normalizeThreeWay({
      home:
        modelResult.home * (1 - oddsWeight)
        + (marketOdds.home / total) * oddsWeight,
      draw:
        modelResult.draw * (1 - oddsWeight)
        + (marketOdds.draw / total) * oddsWeight,
      away:
        modelResult.away * (1 - oddsWeight)
        + (marketOdds.away / total) * oddsWeight,
    });

    return PredictionMathUtil.normalizeResultMatrix(
      scoreMatrixBase,
      reconciledResult,
    );
  }

  private assertContext(context: PredictionMatchContext): void {
    const fixtureId = String(context?.fixture?.eventId ?? '').trim();
    const kickoff = context?.fixture?.fixtureDate;
    const homeTeamId = String(context?.fixture?.homeTeamId ?? '').trim();
    const awayTeamId = String(context?.fixture?.awayTeamId ?? '').trim();

    if (!fixtureId || !homeTeamId || !awayTeamId || homeTeamId === awayTeamId) {
      throw new UnprocessableEntityException(
        'Prediction features cannot be built without one canonical fixture and two distinct normalized team IDs.',
      );
    }

    if (!(kickoff instanceof Date) || !Number.isFinite(kickoff.getTime())) {
      throw new UnprocessableEntityException(
        `Prediction fixture ${fixtureId} has an invalid kickoff timestamp.`,
      );
    }
  }

  private assertExpectedGoals(
    expectedGoals: ExpectedGoalsModel,
    fixtureId: string,
  ): void {
    const valid = [expectedGoals?.home, expectedGoals?.away].every(
      (value) => Number.isFinite(value) && value > 0,
    );

    if (!valid) {
      throw new UnprocessableEntityException(
        `Expected-goals calculation for fixture ${fixtureId} did not produce two valid positive scoring rates.`,
      );
    }

    const validShares = [
      expectedGoals.homeFirstHalfGoalShare,
      expectedGoals.awayFirstHalfGoalShare,
    ].every((value) => Number.isFinite(value) && value > 0 && value < 1);

    if (!validShares) {
      throw new UnprocessableEntityException(
        `Expected-goals calculation for fixture ${fixtureId} did not produce valid first-half goal shares.`,
      );
    }
  }
}


