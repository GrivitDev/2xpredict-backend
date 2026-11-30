import { ODDS_CONFIG } from '../../odds/config/odds.config';
import { MarketStatForecastService } from './market-stat-forecast.service';

const marketKeys = [
  'TOTAL_CORNERS_OVER_UNDER',
  'TOTAL_SHOTS_OVER_UNDER',
  'TOTAL_SHOTS_ON_TARGET_OVER_UNDER',
  'TOTAL_CARDS_OVER_UNDER',
  'TOTAL_FOULS_OVER_UNDER',
  'TOTAL_OFFSIDES_OVER_UNDER',
  'HOME_TEAM_CORNERS_OVER_UNDER',
  'AWAY_TEAM_CORNERS_OVER_UNDER',
  'TOTAL_CORNERS_ODD_EVEN',
  'CORNER_MATCH_RESULT',
  'TOTAL_YELLOW_CARDS_OVER_UNDER',
  'TOTAL_RED_CARDS_OVER_UNDER',
  'HOME_TEAM_CARDS_OVER_UNDER',
  'AWAY_TEAM_CARDS_OVER_UNDER',
  'HOME_SHOTS_ON_TARGET_OVER_UNDER',
  'AWAY_SHOTS_ON_TARGET_OVER_UNDER',
];

describe('MarketStatForecastService Stage 2 sparse-data forecasts', () => {
  const service = new MarketStatForecastService();

  it('returns a prior-backed forecast for all 16 statistical markets when Summary statistics are missing', () => {
    const context: any = {
      teamStatisticsAggregates: { home: null, away: null },
    };

    for (const marketKey of marketKeys) {
      const forecast = service.forecast(context, marketKey);
      expect(forecast).not.toBeNull();
      expect(forecast?.sampleSize).toBe(0);
      expect(forecast?.priorOnly).toBe(true);
      expect(forecast?.mean ?? forecast?.totalMean).toBeGreaterThan(0);
    }

    expect(service.forecast(context, 'TOTAL_CORNERS_OVER_UNDER')?.mean).toBeCloseTo(
      ODDS_CONFIG.statisticPriors.corners * 2,
      8,
    );
    expect(service.forecast(context, 'TOTAL_SHOTS_OVER_UNDER')?.mean).toBeCloseTo(
      ODDS_CONFIG.statisticPriors.shots * 2,
      8,
    );
  });

  it('uses one- and two-match observations instead of rejecting the market', () => {
    const context: any = {
      teamStatisticsAggregates: {
        home: {
          statistics: [
            { key: 'wonCorners', name: 'Corners', average: 7, sampleSize: 2 },
          ],
        },
        away: {
          statistics: [
            { key: 'wonCorners', name: 'Corners', average: 4, sampleSize: 1 },
          ],
        },
      },
    };

    const forecast = service.forecast(context, 'TOTAL_CORNERS_OVER_UNDER');
    const prior = ODDS_CONFIG.statisticPriors.corners;
    const expectedHome = (7 * 2 + prior * ODDS_CONFIG.statisticPriorMatches)
      / (2 + ODDS_CONFIG.statisticPriorMatches);
    const expectedAway = (4 + prior * ODDS_CONFIG.statisticPriorMatches)
      / (1 + ODDS_CONFIG.statisticPriorMatches);

    expect(forecast).not.toBeNull();
    expect(forecast?.priorOnly).toBe(false);
    expect(forecast?.homeMean).toBeCloseTo(expectedHome, 8);
    expect(forecast?.awayMean).toBeCloseTo(expectedAway, 8);
    expect(forecast?.totalMean).toBeCloseTo(expectedHome + expectedAway, 8);
    expect(forecast?.sampleSize).toBe(2);
  });

  it('calculates a partial card aggregate using the missing card type prior', () => {
    const context: any = {
      teamStatisticsAggregates: {
        home: {
          statistics: [
            { key: 'yellowCards', name: 'Yellow Cards', average: 2.5, sampleSize: 2 },
          ],
        },
        away: null,
      },
    };

    const forecast = service.forecast(context, 'HOME_TEAM_CARDS_OVER_UNDER');
    const expectedYellow = (
      2.5 * 2 + ODDS_CONFIG.statisticPriors.yellowCards * ODDS_CONFIG.statisticPriorMatches
    ) / (2 + ODDS_CONFIG.statisticPriorMatches);

    expect(forecast).not.toBeNull();
    expect(forecast?.mean).toBeCloseTo(expectedYellow + ODDS_CONFIG.statisticPriors.redCards, 8);
    expect(forecast?.sampleSize).toBe(2);
    expect(forecast?.priorOnly).toBe(false);
  });

  it('does not fabricate an unknown market forecast', () => {
    expect(service.forecast({ teamStatisticsAggregates: {} } as any, 'PLAYER_SHOTS')).toBeNull();
  });
});

