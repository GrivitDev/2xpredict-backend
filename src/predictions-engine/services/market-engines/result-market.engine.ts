import { Injectable } from '@nestjs/common';
import {
  MarketDefinition,
  ExpandedMarketSelection,
} from '../../interfaces/market-catalog.interface';
import { PredictionModelInput } from '../../interfaces/prediction-match-context.interface';
import {
  MarketEngineOutput,
  SelectionModelOutput,
} from '../../interfaces/market-engine-output.interface';
import { MarketModel } from '../../enums/market-model.enum';
import { PredictionMarket } from '../../enums/prediction-market.enum';
import { PredictionSource } from '../../enums/prediction-source.enum';
import { PredictionMathUtil } from '../../utils/prediction-math.util';
import {
  matrixProbability,
  resultProbability,
  selectionOutput,
} from './market-engine.util';

@Injectable()
export class ResultMarketEngine {
  private readonly supported = new Set<string>([
    PredictionMarket.MATCH_RESULT,
    PredictionMarket.DOUBLE_CHANCE,
    PredictionMarket.DRAW_NO_BET,
    PredictionMarket.WIN_MARGIN,
  ]);

  calculate(
    definition: MarketDefinition,
    selections: ExpandedMarketSelection[],
    input: PredictionModelInput,
  ): MarketEngineOutput {
    if (!this.supported.has(String(definition.key))) {
      return {
        handled: false,
        selections: [],
        calculationMethod: '',
        dataQuality: 0,
        diagnostics: [],
      };
    }

    const matrix = input.scoreMatrix;
    const results = selections.map((selection): SelectionModelOutput => {
      const key = selection.key;
      let probability: number | null = null;
      if (definition.key === PredictionMarket.MATCH_RESULT) {
        probability = resultProbability(matrix, key);
      } else if (definition.key === PredictionMarket.DOUBLE_CHANCE) {
        const home = resultProbability(matrix, 'HOME_WIN');
        const draw = resultProbability(matrix, 'DRAW');
        const away = resultProbability(matrix, 'AWAY_WIN');
        if (key === 'HOME_OR_DRAW') probability = home + draw;
        else if (key === 'DRAW_OR_AWAY') probability = draw + away;
        else if (key === 'HOME_OR_AWAY') probability = home + away;
      } else if (definition.key === PredictionMarket.DRAW_NO_BET) {
        const home = resultProbability(matrix, 'HOME_WIN');
        const away = resultProbability(matrix, 'AWAY_WIN');
        const decisive = home + away;
        probability = decisive > 0
          ? (key === 'HOME_DNB' ? home : away) / decisive
          : null;
      } else if (definition.key === PredictionMarket.WIN_MARGIN) {
        probability = this.winningMarginProbability(matrix, key);
      }

      const oddsWereUsed = Boolean(
        input.marketOdds && definition.model === MarketModel.SCORE_MATRIX,
      );
      const oddsSources = !oddsWereUsed
        ? []
        : input.marketOdds?.source === 'GRIVIT_MODEL'
          ? [PredictionSource.ESTIMATED_ODDS]
          : input.marketOdds?.source === 'STORED_PROVIDER'
            ? [PredictionSource.PROVIDER_ODDS]
            : [PredictionSource.ESTIMATED_ODDS, PredictionSource.PROVIDER_ODDS];
      return selectionOutput(
        selection,
        probability,
        oddsWereUsed
          ? 'Poisson score matrix reconciled with the current Grivit/market three-way baseline'
          : 'Independent Poisson score matrix',
        [PredictionSource.POISSON_SCORE_MODEL, ...oddsSources],
        this.dataQuality(input),
        definition.key === PredictionMarket.DRAW_NO_BET
          ? ['Probability is conditional on a non-draw result; a draw voids the selection.']
          : definition.key === PredictionMarket.WIN_MARGIN
            ? ['Winning-margin probabilities are derived from the joint full-time score distribution.']
            : [],
      );
    });

    return {
      handled: true,
      selections: results,
      calculationMethod: results[0]?.method ?? 'Result market model',
      dataQuality: this.dataQuality(input),
      diagnostics: input.expectedGoals.evidence,
    };
  }

  private winningMarginProbability(matrix: number[][], selectionKey: string): number | null {
    const predicates: Record<string, (home: number, away: number) => boolean> = {
      HOME_BY_1: (home, away) => home - away === 1,
      HOME_BY_2: (home, away) => home - away === 2,
      HOME_BY_3_PLUS: (home, away) => home - away >= 3,
      DRAW: (home, away) => home === away,
      AWAY_BY_1: (home, away) => away - home === 1,
      AWAY_BY_2: (home, away) => away - home === 2,
      AWAY_BY_3_PLUS: (home, away) => away - home >= 3,
      // Preserve legacy keys while historical prediction records are retained.
      HOME_BY_2_PLUS: (home, away) => home - away >= 2,
      AWAY_BY_2_PLUS: (home, away) => away - home >= 2,
    };
    const predicate = predicates[selectionKey];
    return predicate ? matrixProbability(matrix, predicate) : null;
  }

  private dataQuality(input: PredictionModelInput): number {
    const sample = Math.min(
      1,
      Math.min(
        input.expectedGoals.homeSamples,
        input.expectedGoals.awaySamples,
      ) / 8,
    );
    return PredictionMathUtil.clamp(
      0.25
        + sample * 0.45
        + (input.marketOdds ? 0.2 : 0)
        + Math.min(0.1, input.expectedGoals.leagueSamples / 1200),
      0,
      1,
    );
  }
}

