import {
  ACTIVE_FOOTBALL_MARKET_IDS,
  canonicalLineSlug,
  expandCanonicalSelections,
  FOOTBALL_MARKET_BY_BET_LAB_CODE,
  FOOTBALL_MARKET_BY_ID,
  FOOTBALL_MARKET_BY_PREDICTION_KEY,
  FOOTBALL_MARKET_CATALOG,
  validateFootballMarketCatalog,
} from './football-market-catalog';

describe('canonical football market catalogue', () => {
  it('passes its integrity validator', () => {
    expect(() => validateFootballMarketCatalog()).not.toThrow();
  });

  it('contains exactly the agreed 51 production markets', () => {
    expect(FOOTBALL_MARKET_CATALOG).toHaveLength(51);
    expect(ACTIVE_FOOTBALL_MARKET_IDS).toHaveLength(51);
    expect(FOOTBALL_MARKET_CATALOG.map((market) => market.id)).toEqual([
      'MATCH_RESULT',
      'DOUBLE_CHANCE',
      'DRAW_NO_BET',
      'TOTAL_GOALS_OVER_UNDER',
      'HOME_TEAM_GOALS_OVER_UNDER',
      'AWAY_TEAM_GOALS_OVER_UNDER',
      'ASIAN_HANDICAP',
      'BOTH_TEAMS_TO_SCORE',
      'ASIAN_TOTAL_GOALS',
      'EUROPEAN_HANDICAP',
      'HOME_TEAM_TO_SCORE',
      'AWAY_TEAM_TO_SCORE',
      'HOME_TEAM_CLEAN_SHEET',
      'AWAY_TEAM_CLEAN_SHEET',
      'HOME_TEAM_TO_WIN_TO_NIL',
      'AWAY_TEAM_TO_WIN_TO_NIL',
      'TOTAL_GOALS_ODD_EVEN',
      'EXACT_TOTAL_GOALS',
      'TOTAL_GOALS_RANGE',
      'CORRECT_SCORE',
      'WINNING_MARGIN',
      'FIRST_HALF_TOTAL_GOALS',
      'HALF_TIME_RESULT',
      'HALF_TIME_CORRECT_SCORE',
      'FIRST_HALF_DOUBLE_CHANCE',
      'SECOND_HALF_TOTAL_GOALS',
      'SECOND_HALF_RESULT',
      'HALF_TIME_FULL_TIME',
      'HALF_TIME_GOALS_ODD_EVEN',
      'GOAL_IN_BOTH_HALVES',
      'HOME_TEAM_TO_SCORE_IN_BOTH_HALVES',
      'AWAY_TEAM_TO_SCORE_IN_BOTH_HALVES',
      'BOTH_TEAMS_TO_SCORE_FIRST_HALF',
      'BOTH_TEAMS_TO_SCORE_SECOND_HALF',
      'MOST_GOALS_HALF',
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
    ]);
    expect(FOOTBALL_MARKET_CATALOG.every((market) => market.pricingEnabled === true)).toBe(true);
  });

  it('removes unsupported player and timeline-event markets from the catalogue', () => {
    expect(FOOTBALL_MARKET_CATALOG.some((market) => market.id.startsWith('PLAYER_'))).toBe(false);
    expect(FOOTBALL_MARKET_CATALOG.map((market) => market.id)).not.toEqual(expect.arrayContaining([
      'RED_CARD', 'PENALTY_AWARDED', 'OWN_GOAL_SCORED', 'TEAM_TO_SCORE_FIRST', 'TEAM_TO_SCORE_LAST',
    ]));
  });

  it('has unique market identifiers across all canonical lookup maps', () => {
    expect(new Set(FOOTBALL_MARKET_CATALOG.map((item) => item.id)).size).toBe(51);
    for (const market of FOOTBALL_MARKET_CATALOG) {
      expect(FOOTBALL_MARKET_BY_ID.get(market.id)).toBe(market);
      expect(FOOTBALL_MARKET_BY_PREDICTION_KEY.get(market.predictionMarketKey)).toBe(market);
      expect(FOOTBALL_MARKET_BY_BET_LAB_CODE.get(market.betLabMarketCode)).toBe(market);
    }
  });

  it('generates stable line slugs for positive and negative lines', () => {
    expect(canonicalLineSlug(2.5)).toBe('2_5');
    expect(canonicalLineSlug(-1.5)).toBe('MINUS_1_5');
  });

  it('expands unique selections for every retained market', () => {
    for (const market of FOOTBALL_MARKET_CATALOG) {
      const selections = expandCanonicalSelections(market);
      const keys = selections.map((selection) => selection.key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(selections.every((selection) => selection.key.length > 0)).toBe(true);
    }
  });
});

