import { FOOTBALL_MARKET_CATALOG } from '../../catalog/football-market-catalog';
import { expandMarketSelections } from '../../utils/market-selection.util';
import { MarketStatForecastService } from '../market-stat-forecast.service';
import { StatisticsMarketEngine } from './statistics-market.engine';

describe('StatisticsMarketEngine Stage 2 market coverage', () => {
  const engine = new StatisticsMarketEngine(new MarketStatForecastService());
  const context: any = {
    fixture: { eventId: 'fixture-statistics-stage2' },
    homeTeam: { name: 'Home FC' },
    awayTeam: { name: 'Away FC' },
    teamStatisticsAggregates: { home: null, away: null },
  };

  it('calculates every active statistical market from available data or configured priors', () => {
    const markets = FOOTBALL_MARKET_CATALOG.filter(
      (market) => String(market.family).toUpperCase() === 'STATISTICS',
    );
    expect(markets).toHaveLength(16);

    for (const market of markets) {
      const selections = expandMarketSelections(market, context);
      const result = engine.calculate(market, selections, { context } as any);
      expect(result.handled).toBe(true);
      expect(result.selections).toHaveLength(selections.length);
      expect(result.selections.every((selection) =>
        selection.status === 'CALCULATED'
        && Number.isFinite(selection.probability)
        && Number(selection.probability) >= 0
        && Number(selection.probability) <= 1,
      )).toBe(true);
    }
  });
});

