import { OddsService } from './odds.service';
import { OddsPricingEngineService } from './odds-pricing-engine.service';
import { ODDS_CONFIG } from '../config/odds.config';

const createMatch = () => {
  const now = new Date('2026-11-30T12:00:00.000Z');
  const kickoffAt = new Date(now.getTime() + 5 * 24 * 60 * 60_000);

  return {
    fixture: {
      id: 'fixture-stage4',
      competitionId: 'competition-stage4',
      kickoffAt,
      updatedAt: now,
      source: { collectedAt: now, providerUpdatedAt: now },
      status: { state: 'SCHEDULED', isFinal: false },
      retentionExpiresAt: null,
      competitors: [
        { teamId: 'team-home', homeAway: 'HOME', score: null },
        { teamId: 'team-away', homeAway: 'AWAY', score: null },
      ],
    },
    homeTeam: { displayName: 'Home FC' },
    awayTeam: { displayName: 'Away FC' },
    latestOdds: null,
  };
};

const createService = (match: ReturnType<typeof createMatch>, existingCount = 0, currentCount = 0) => {
  const batches: any[][] = [];
  const countResults = [existingCount, currentCount];
  const service = Object.create(OddsService.prototype) as any;

  service.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
  service.oddsModel = {
    countDocuments: jest.fn(() => ({
      exec: jest.fn().mockResolvedValue(countResults.shift() ?? 0),
    })),
  };
  service.sportsRead = {
    getMatch: jest.fn().mockResolvedValue(match),
    getTeamData: jest.fn().mockResolvedValue(null),
    getHeadToHead: jest.fn().mockResolvedValue(null),
  };
  service.sportsRevisions = {
    getCurrentRevision: jest.fn().mockResolvedValue(7),
  };
  service.sportsReadiness = {
    getFixtureReadiness: jest.fn().mockResolvedValue(null),
  };
  service.pricingEngine = new OddsPricingEngineService();
  service.assertFixtureSourceRevisionUnchanged = jest.fn().mockResolvedValue(undefined);
  service.archiveSupersededPriceRows = jest.fn().mockResolvedValue(undefined);
  service.writePriceDocuments = jest.fn(async (documents: any[]) => {
    batches.push(documents);
  });

  return { service, batches };
};

describe('OddsService Stage 4 pricing and persistence verification', () => {
  it('persists all 392 Grivit selections when Summary/provider odds are absent', async () => {
    const match = createMatch();
    const { service, batches } = createService(match);
    const checkpointAt = new Date(
      match.fixture.kickoffAt.getTime() - ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff * 60 * 60_000,
    );

    const count = await service.calculateFixturePrices(
      match.fixture.id,
      'stage4-checkpoint',
      checkpointAt,
      match.fixture.kickoffAt,
    );

    const documents = batches.flat();
    expect(count).toBe(392);
    expect(documents).toHaveLength(392);
    expect(new Set(documents.map((row) => `${row.marketId}:${row.selectionKey}:${row.line ?? '-'}`)).size)
      .toBe(392);
    expect(documents.every((row) => row.bookmaker === 'Grivit')).toBe(true);
    expect(documents.every((row) => row.pricingSource === 'GRIVIT_MODEL')).toBe(true);
    expect(documents.every((row) => row.priceType === 'ESTIMATED')).toBe(true);
    expect(documents.every((row) => row.predictionReady === true)).toBe(true);
    expect(documents.every((row) => row.oddsBasis === 'PRIOR_ONLY')).toBe(true);
    expect(documents.every((row) => row.externalBookmakerCount === 0)).toBe(true);
    expect(documents.every((row) => row.providerAlignmentWeight === 0)).toBe(true);
    expect(documents.every((row) => Number.isFinite(row.decimalOdds) && row.decimalOdds >= 1.01)).toBe(true);
    expect(documents.every((row) => row.checkpointId === 'stage4-checkpoint')).toBe(true);
    expect(service.archiveSupersededPriceRows).toHaveBeenCalledTimes(1);
    expect(service.writePriceDocuments).toHaveBeenCalledTimes(1);
  });

  it('does not rewrite an already complete snapshot with the same source and checkpoint identity', async () => {
    const match = createMatch();
    const { service } = createService(match, 392, 392);
    const checkpointAt = new Date(
      match.fixture.kickoffAt.getTime() - ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff * 60 * 60_000,
    );

    const count = await service.calculateFixturePrices(
      match.fixture.id,
      'stage4-existing-checkpoint',
      checkpointAt,
      match.fixture.kickoffAt,
    );

    expect(count).toBe(392);
    expect(service.oddsModel.countDocuments).toHaveBeenCalledTimes(2);
    expect(service.archiveSupersededPriceRows).not.toHaveBeenCalled();
    expect(service.writePriceDocuments).not.toHaveBeenCalled();
  });

  it('retains current price snapshots as Grivit-owned even when external consensus is absent', async () => {
    const match = createMatch();
    const { service, batches } = createService(match);
    const checkpointAt = new Date(
      match.fixture.kickoffAt.getTime() - ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff * 60 * 60_000,
    );

    await service.calculateFixturePrices(
      match.fixture.id,
      'stage4-no-provider',
      checkpointAt,
      match.fixture.kickoffAt,
    );

    const matchResult = batches.flat().filter((row) => row.marketId === 'MATCH_RESULT');
    expect(matchResult).toHaveLength(3);
    expect(matchResult.map((row) => row.externalValidationStatus))
      .toEqual(['NO_EXTERNAL_REFERENCE', 'NO_EXTERNAL_REFERENCE', 'NO_EXTERNAL_REFERENCE']);
    expect(matchResult.every((row) => row.bookmaker === 'Grivit')).toBe(true);
    expect(matchResult.every((row) => row.provider === undefined)).toBe(true);
  });
});
