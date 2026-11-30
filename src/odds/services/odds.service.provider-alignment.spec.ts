import { OddsService } from './odds.service';
import { ODDS_CONFIG } from '../config/odds.config';

describe('OddsService provider-consensus price alignment', () => {
  it('blends complete fresh bookmaker markets into the Grivit price and retains the model reference', async () => {
    const now = new Date();
    const kickoffAt = new Date(now.getTime() + 24 * 60 * 60_000);
    const fixture = {
      id: 'fixture-provider-alignment',
      competitionId: 'competition-1',
      kickoffAt,
      updatedAt: now,
      source: { collectedAt: now, providerUpdatedAt: now },
      status: { state: 'SCHEDULED', isFinal: false },
      retentionExpiresAt: null,
      periodScores: [],
      competitors: [
        { homeAway: 'HOME', teamId: undefined, score: null },
        { homeAway: 'AWAY', teamId: undefined, score: null },
      ],
    };
    const bookmaker = (bookmakerName: string, prices: [number, number, number]) => ({
      bookmakerName,
      markets: [{
        marketId: 'MATCH_RESULT',
        marketName: 'Match Result',
        outcomes: [
          { selection: 'Home', price: prices[0] },
          { selection: 'Draw', price: prices[1] },
          { selection: 'Away', price: prices[2] },
        ],
      }],
    });
    const match = {
      fixture,
      homeTeam: { displayName: 'Home FC' },
      awayTeam: { displayName: 'Away FC' },
      latestOdds: {
        id: 'summary-odds-1',
        collectedAt: now,
        source: { providerUpdatedAt: now },
        bookmakers: [
          bookmaker('Bookmaker One', [1.70, 4.00, 5.00]),
          bookmaker('Bookmaker Two', [1.80, 3.80, 4.80]),
        ],
      },
    };
    const modelPrices = [
      { marketId: 'MATCH_RESULT', selectionKey: 'HOME_WIN', fairProbability: 0.45, fairOdds: 2.2222, dataQuality: 0.5, sampleSize: 2, calculationMethod: 'HISTORICAL_SCORE_MATRIX', predictionReady: true, oddsBasis: 'HISTORICAL_ONLY' },
      { marketId: 'MATCH_RESULT', selectionKey: 'DRAW', fairProbability: 0.30, fairOdds: 3.3333, dataQuality: 0.5, sampleSize: 2, calculationMethod: 'HISTORICAL_SCORE_MATRIX', predictionReady: true, oddsBasis: 'HISTORICAL_ONLY' },
      { marketId: 'MATCH_RESULT', selectionKey: 'AWAY_WIN', fairProbability: 0.25, fairOdds: 4, dataQuality: 0.5, sampleSize: 2, calculationMethod: 'HISTORICAL_SCORE_MATRIX', predictionReady: true, oddsBasis: 'HISTORICAL_ONLY' },
    ];

    const service = Object.create(OddsService.prototype) as any;
    service.oddsModel = {
      countDocuments: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(0) }),
    };
    service.sportsRead = {
      getMatch: jest.fn().mockResolvedValue(match),
      getTeamData: jest.fn().mockResolvedValue(null),
      getHeadToHead: jest.fn().mockResolvedValue(null),
    };
    service.sportsRevisions = { getCurrentRevision: jest.fn().mockResolvedValue(0) };
    service.sportsReadiness = { getFixtureReadiness: jest.fn().mockResolvedValue(null) };
    service.pricingEngine = { calculate: jest.fn().mockReturnValue(modelPrices) };
    service.assertFixtureSourceRevisionUnchanged = jest.fn().mockResolvedValue(undefined);
    service.archiveSupersededPriceRows = jest.fn().mockResolvedValue(undefined);
    const batches: any[][] = [];
    service.writePriceDocuments = jest.fn(async (documents: any[]) => batches.push(documents));

    const checkpointAt = new Date(kickoffAt.getTime() - ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff * 60 * 60_000);
    const count = await service.calculateFixturePrices(
      fixture.id,
      'checkpoint-provider-alignment',
      checkpointAt,
      kickoffAt,
    );

    expect(count).toBe(3);
    const rows = batches.flat();
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.externalBookmakerCount === 2)).toBe(true);
    expect(rows.every((row) => row.externalValidationStatus === 'VALIDATED')).toBe(true);
    expect(rows.every((row) => row.providerAlignmentWeight === 0.45)).toBe(true);
    expect(rows.every((row) => row.oddsCalculationMethod.endsWith('+PROVIDER_CONSENSUS'))).toBe(true);

    const home = rows.find((row) => row.selectionKey === 'HOME_WIN');
    expect(home.modelFairProbability).toBe(0.45);
    expect(home.modelFairOdds).toBe(2.2222);
    expect(home.fairProbability).not.toBe(home.modelFairProbability);
    expect(home.fairOdds).toBeCloseTo(1 / home.fairProbability, 3);
    expect(home.decimalOdds).toBeCloseTo(
      home.fairOdds / (1 + ODDS_CONFIG.grivitOverroundPercent / 100),
      3,
    );
  });

  it('keeps model pricing unchanged when no complete provider consensus is available', async () => {
    const service = Object.create(OddsService.prototype) as any;
    const result = service.calculateProviderFairPrices([]);
    expect(result).toEqual([]);
  });
});
