import { Injectable } from '@nestjs/common';
import { PredictionSource } from '../enums/prediction-source.enum';
import {
  ExpandedMarketSelection,
  MarketDefinition,
} from '../interfaces/market-catalog.interface';
import {
  MarketOddsBaseline,
  PredictionMatchContext,
} from '../interfaces/prediction-match-context.interface';
import { FOOTBALL_MARKET_BY_PREDICTION_KEY } from '../../odds/catalog/football-market-catalog';

import type { OddsBasis, OddsProvider } from '../interfaces/prediction-match-context.interface';

export interface ProviderSelectionPrice {
  decimalOdds: number;
  predictionReady: true;
  fairOdds: number | null;
  source: PredictionSource;
  priceType: 'PROVIDER' | 'ESTIMATED';
  updatedAt: Date | null;
  oddsBasis: OddsBasis | null;
  oddsCalculationMethod: string | null;
  provider: OddsProvider | null;
  bookmaker: string | null;
}

@Injectable()
export class MarketOddsService {

  /**
   * Reads the current Grivit 1X2 price set, with external provider quotes kept
   * as a compatible fallback. Grivit is the internal bookmaker of record, so
   * its ESTIMATED priceType is valid prediction input when pricingSource and
   * freshness identify it as a current Grivit model quote.
   */
  extractMatchResultOdds(context: PredictionMatchContext): MarketOddsBaseline | null {
    const stored = (context.storedOdds ?? []).filter((quote) => {
      const isGrivitPrice = quote.priceType === 'ESTIMATED'
        && (quote.pricingSource === 'GRIVIT_MODEL'
          || String(quote.bookmaker ?? '').trim().toLowerCase() === 'grivit');
      const isProviderPrice = quote.priceType === 'PROVIDER'
        && (quote.provider === 'ESPN' || quote.provider === 'THE_ODDS_API');
      return quote.predictionReady === true
        && quote.marketId === 'MATCH_RESULT'
        && (isGrivitPrice || isProviderPrice)
        && Number.isFinite(quote.decimalOdds)
        && quote.decimalOdds > 1
        && Boolean(quote.oddsCalculationMethod)
        && quote.isFresh === true;
    });
    const priceFor = (key: string) => stored.find((quote) => quote.selectionKey === key)?.decimalOdds;
    const home = priceFor('HOME_WIN');
    const draw = priceFor('DRAW');
    const away = priceFor('AWAY_WIN');
    if (![home, draw, away].every((value) => Number.isFinite(value) && Number(value) > 1)) return null;

    const decimalOdds = { home: Number(home), draw: Number(draw), away: Number(away) };
    const totalImplied = 1 / decimalOdds.home + 1 / decimalOdds.draw + 1 / decimalOdds.away;
    if (!Number.isFinite(totalImplied) || totalImplied <= 0) return null;

    const grivitCount = stored.filter((quote) =>
      quote.pricingSource === 'GRIVIT_MODEL'
      || String(quote.bookmaker ?? '').trim().toLowerCase() === 'grivit',
    ).length;
    const providerCount = stored.filter((quote) => quote.priceType === 'PROVIDER').length;

    return {
      home: (1 / decimalOdds.home) / totalImplied,
      draw: (1 / decimalOdds.draw) / totalImplied,
      away: (1 / decimalOdds.away) / totalImplied,
      decimalOdds,
      source: grivitCount === 3
        ? 'GRIVIT_MODEL'
        : providerCount === 3
          ? 'STORED_PROVIDER'
          : 'MIXED_STORED_ODDS',
      normalized: true,
    };
  }

  extractSelectionPrice(
    context: PredictionMatchContext,
    definition: MarketDefinition,
    selection: ExpandedMarketSelection,
  ): ProviderSelectionPrice | null {
    const canonicalMarket = FOOTBALL_MARKET_BY_PREDICTION_KEY.get(String(definition.key));
    if (!canonicalMarket) return null;

    const quote = (context.storedOdds ?? []).find((item) =>
      item.marketId === canonicalMarket.id
      && item.selectionKey === selection.key
      && (selection.line === undefined
        ? item.line === undefined
        : item.line !== undefined && Math.abs(Number(item.line) - Number(selection.line)) < 0.001),
    );
    const isGrivitPrice = quote?.priceType === 'ESTIMATED'
      && (quote.pricingSource === 'GRIVIT_MODEL'
        || String(quote.bookmaker ?? '').trim().toLowerCase() === 'grivit');
    const isProviderPrice = quote?.priceType === 'PROVIDER'
      && (quote.provider === 'ESPN' || quote.provider === 'THE_ODDS_API');
    if (
      !quote
      || quote.predictionReady !== true
      || (!isProviderPrice && !isGrivitPrice)
      || !Number.isFinite(quote.decimalOdds)
      || quote.decimalOdds < 1.01
      || !quote.oddsCalculationMethod
      || quote.isFresh !== true
      || !['BOOKMAKER_ONLY', 'BOOKMAKER_PLUS_HISTORY', 'HISTORICAL_ONLY', 'PRIOR_ONLY'].includes(String(quote.oddsBasis))
    ) return null;


    return {
      decimalOdds: Number(quote.decimalOdds),
      predictionReady: true,
      fairOdds: Number.isFinite(Number(quote.fairOdds)) && Number(quote.fairOdds) > 0 ? Number(quote.fairOdds) : null,
      source: quote.priceType === 'PROVIDER' ? PredictionSource.PROVIDER_ODDS : PredictionSource.ESTIMATED_ODDS,
      priceType: quote.priceType,
      updatedAt: (quote.priceType === 'PROVIDER' ? quote.providerUpdatedAt : quote.updatedAt) instanceof Date
        && Number.isFinite(((quote.priceType === 'PROVIDER' ? quote.providerUpdatedAt : quote.updatedAt) as Date).getTime())
        ? (quote.priceType === 'PROVIDER' ? quote.providerUpdatedAt : quote.updatedAt) as Date
        : null,
      oddsBasis: quote.oddsBasis ?? null,
      oddsCalculationMethod: quote.oddsCalculationMethod ?? null,
      provider: quote.provider ?? null,
      bookmaker: quote.bookmaker ?? null,
    };
  }
}







