import { PredictionSource } from '../enums/prediction-source.enum';
import { FOOTBALL_MARKET_CATALOG } from '../catalog/football-market-catalog';
import { MarketOddsService } from './market-odds.service';

const updatedAt = new Date('2026-12-01T08:00:00.000Z');

const grivitQuote = (selectionKey: string, decimalOdds: number) => ({
  marketId: 'MATCH_RESULT',
  selectionKey,
  decimalOdds,
  predictionReady: true,
  priceType: 'ESTIMATED' as const,
  bookmaker: 'Grivit',
  pricingSource: 'GRIVIT_MODEL' as const,
  oddsBasis: 'HISTORICAL_ONLY' as const,
  oddsCalculationMethod: 'SPORTS_SCORE_MATRIX_POISSON',
  updatedAt,
  isFresh: true,
});

describe('MarketOddsService Grivit integration', () => {
  const service = new MarketOddsService();
  const resultDefinition = FOOTBALL_MARKET_CATALOG.find(
    (market) => String(market.key) === 'MATCH_RESULT',
  )!;

  it('normalizes the complete current Grivit 1X2 price set for the shared score model', () => {
    const context = {
      storedOdds: [
        grivitQuote('HOME_WIN', 2.10),
        grivitQuote('DRAW', 3.25),
        grivitQuote('AWAY_WIN', 3.70),
      ],
    } as any;

    const result = service.extractMatchResultOdds(context);

    expect(result).not.toBeNull();
    expect(result?.source).toBe('GRIVIT_MODEL');
    expect(result?.decimalOdds).toEqual({ home: 2.10, draw: 3.25, away: 3.70 });
    expect(result!.home + result!.draw + result!.away).toBeCloseTo(1, 8);
  });


  it('keeps external provider 1X2 compatibility when a complete Grivit set is absent', () => {
    const context = {
      storedOdds: [
        { marketId: 'MATCH_RESULT', selectionKey: 'HOME_WIN', decimalOdds: 2.00, predictionReady: true, priceType: 'PROVIDER', provider: 'ESPN', oddsCalculationMethod: 'ESPN_PROVIDER_QUOTE', isFresh: true },
        { marketId: 'MATCH_RESULT', selectionKey: 'DRAW', decimalOdds: 3.40, predictionReady: true, priceType: 'PROVIDER', provider: 'ESPN', oddsCalculationMethod: 'ESPN_PROVIDER_QUOTE', isFresh: true },
        { marketId: 'MATCH_RESULT', selectionKey: 'AWAY_WIN', decimalOdds: 4.00, predictionReady: true, priceType: 'PROVIDER', provider: 'ESPN', oddsCalculationMethod: 'ESPN_PROVIDER_QUOTE', isFresh: true },
      ],
    } as any;

    const result = service.extractMatchResultOdds(context);

    expect(result?.source).toBe('STORED_PROVIDER');
    expect(result!.home + result!.draw + result!.away).toBeCloseTo(1, 8);
  });

  it('does not use an incomplete 1X2 set to adjust the shared result matrix', () => {
    const context = {
      storedOdds: [
        grivitQuote('HOME_WIN', 2.10),
        grivitQuote('DRAW', 3.25),
      ],
    } as any;

    expect(service.extractMatchResultOdds(context)).toBeNull();
  });

  it('uses Grivit prices for individual canonical selections', () => {
    const context = {
      storedOdds: [grivitQuote('HOME_WIN', 2.10)],
    } as any;
    const homeSelection = resultDefinition.selections.find(
      (selection) => selection.key === 'HOME_WIN',
    )!;

    const result = service.extractSelectionPrice(
      context,
      resultDefinition,
      homeSelection as any,
    );

    expect(result).toMatchObject({
      decimalOdds: 2.10,
      predictionReady: true,
      priceType: 'ESTIMATED',
      source: PredictionSource.ESTIMATED_ODDS,
      bookmaker: 'Grivit',
      updatedAt,
      oddsBasis: 'HISTORICAL_ONLY',
    });
  });

  it('continues to accept fresh recognized external provider prices', () => {
    const context = {
      storedOdds: [{
        marketId: 'MATCH_RESULT',
        selectionKey: 'HOME_WIN',
        decimalOdds: 2.05,
        predictionReady: true,
        priceType: 'PROVIDER',
        provider: 'ESPN',
        bookmaker: 'ESPN',
        providerUpdatedAt: updatedAt,
        oddsBasis: 'BOOKMAKER_ONLY',
        oddsCalculationMethod: 'ESPN_PROVIDER_QUOTE',
        isFresh: true,
      }],
    } as any;
    const homeSelection = resultDefinition.selections.find(
      (selection) => selection.key === 'HOME_WIN',
    )!;

    expect(service.extractSelectionPrice(context, resultDefinition, homeSelection as any))
      .toMatchObject({ priceType: 'PROVIDER', source: PredictionSource.PROVIDER_ODDS });
  });

  it('does not treat unrelated estimated rows or stale Grivit rows as usable prices', () => {
    const homeSelection = resultDefinition.selections.find(
      (selection) => selection.key === 'HOME_WIN',
    )!;
    const unrelatedEstimated = {
      ...grivitQuote('HOME_WIN', 2.10),
      bookmaker: 'Unknown Source',
      pricingSource: undefined,
    };
    const staleGrivit = { ...grivitQuote('HOME_WIN', 2.10), isFresh: false };

    expect(service.extractSelectionPrice(
      { storedOdds: [unrelatedEstimated] } as any,
      resultDefinition,
      homeSelection as any,
    )).toBeNull();
    expect(service.extractSelectionPrice(
      { storedOdds: [staleGrivit] } as any,
      resultDefinition,
      homeSelection as any,
    )).toBeNull();
  });
});


