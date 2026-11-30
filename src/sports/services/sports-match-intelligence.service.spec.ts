import { SportsMatchIntelligenceService } from './sports-match-intelligence.service';
import {
  buildMatchIntelligenceContribution,
  fixtureRevisionMarker,
} from '../utils/sports-match-intelligence.utils';

const queryReturning = (value: unknown) => ({
  select: jest.fn().mockReturnThis(),
  lean: jest.fn().mockReturnThis(),
  exec: jest.fn().mockResolvedValue(value),
});

const fixture = {
  id: 'fixture-final-1',
  competitionId: 'league:test',
  seasonId: 'season:2026',
  kickoffAt: new Date('2026-11-20T18:00:00.000Z'),
  updatedAt: new Date('2026-11-20T21:00:00.000Z'),
  status: { state: 'COMPLETED', isFinal: true },
  competitors: [
    { teamId: 'team:101', homeAway: 'HOME', score: 2 },
    { teamId: 'team:202', homeAway: 'AWAY', score: 1 },
  ],
};

const facts = {
  revision: 2,
  normalizationHash: 'a'.repeat(64),
  matchResult: { homeScore: 2, awayScore: 1, isFinal: true, available: true, scoreSource: 'ESPN_SUMMARY' },
  teamStatistics: [
    { teamId: 'team:101', side: 'HOME', statistics: [
      { canonicalKey: 'corners', providerKey: 'wonCorners', value: 6, unit: 'COUNT' },
    ] },
    { teamId: 'team:202', side: 'AWAY', statistics: [
      { canonicalKey: 'corners', providerKey: 'wonCorners', value: 3, unit: 'COUNT' },
    ] },
  ],
};

const summary = {
  payloadHash: 'b'.repeat(64),
  revision: 3,
  lastCollectedAt: new Date('2026-11-20T21:00:00.000Z'),
};

const createService = () => {
  const service = Object.create(SportsMatchIntelligenceService.prototype) as any;
  service.instanceId = 'test-instance';
  service.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  service.fixtureModel = { findOne: jest.fn().mockReturnValue(queryReturning(fixture)) };
  service.factsModel = { findOne: jest.fn().mockReturnValue(queryReturning(facts)) };
  service.summaryModel = { findOne: jest.fn().mockReturnValue(queryReturning(summary)) };
  service.stateModel = {
    updateOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }) }),
  };
  service.ensureState = jest.fn().mockResolvedValue(undefined);
  return service;
};

describe('SportsMatchIntelligenceService fixture revision processing', () => {
  it('skips a fixture that is not final without touching aggregate projections', async () => {
    const service = createService();
    service.fixtureModel.findOne.mockReturnValue(queryReturning({
      ...fixture,
      status: { state: 'LIVE', isFinal: false },
    }));
    service.fixtureLedgerModel = { findOne: jest.fn().mockReturnValue(queryReturning(null)) };
    service.applyProjectionDeltas = jest.fn();

    const result = await service.applyFixtureRevision(fixture.id);

    expect(result).toEqual({ fixtureId: fixture.id, skipped: 'NO_FINAL_CONTRIBUTION' });
    expect(service.applyProjectionDeltas).not.toHaveBeenCalled();
  });

  it('applies one final fixture contribution and commits its revision ledger only after projections succeed', async () => {
    const service = createService();
    const ledgerUpdateCalls: any[] = [];
    service.fixtureLedgerModel = {
      findOne: jest.fn().mockReturnValue(queryReturning(null)),
      updateOne: jest.fn((...args: any[]) => {
        ledgerUpdateCalls.push(args);
        return { exec: jest.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }) };
      }),
      findOneAndUpdate: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue({ fixtureId: fixture.id, contribution: {}, status: 'PROCESSING' }),
      }),
    };
    service.applyProjectionDeltas = jest.fn().mockResolvedValue(undefined);

    const result = await service.applyFixtureRevision(fixture.id);
    const expectedContribution = buildMatchIntelligenceContribution(fixture as any, facts as any, summary as any);

    expect(result).toMatchObject({ fixtureId: fixture.id, changed: true, competitionId: 'league:test' });
    expect(service.applyProjectionDeltas).toHaveBeenCalledWith(
      fixture.id,
      null,
      expectedContribution,
      expectedContribution!.sourceHash,
      expectedContribution!.sourceRevision,
    );
    expect(ledgerUpdateCalls).toHaveLength(2);
    expect(ledgerUpdateCalls[1][1].$set).toMatchObject({
      status: 'APPLIED',
      sourceHash: expectedContribution!.sourceHash,
      contribution: expectedContribution,
    });
  });

  it('does not reapply a fixture revision whose source hash is already committed', async () => {
    const service = createService();
    const contribution = buildMatchIntelligenceContribution(fixture as any, facts as any, summary as any)!;
    service.fixtureLedgerModel = {
      findOne: jest.fn().mockReturnValue(queryReturning({
        fixtureId: fixture.id,
        status: 'APPLIED',
        sourceHash: contribution.sourceHash,
        contribution,
      })),
      updateOne: jest.fn(),
      findOneAndUpdate: jest.fn(),
    };
    service.applyProjectionDeltas = jest.fn();

    const result = await service.applyFixtureRevision(fixture.id);

    expect(result).toEqual({ fixtureId: fixture.id, changed: false, sourceHash: contribution.sourceHash });
    expect(service.applyProjectionDeltas).not.toHaveBeenCalled();
    expect(service.fixtureLedgerModel.updateOne).not.toHaveBeenCalled();
    expect(service.fixtureLedgerModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('defers work while the historical baseline owns the intelligence state', async () => {
    const service = createService();
    service.stateModel.findOne = jest.fn().mockReturnValue(queryReturning({ status: 'RUNNING' }));

    const result = await service.rebuildForFixture(fixture.id);

    expect(result).toMatchObject({
      fixtureId: fixture.id,
      deferred: true,
      reason: 'HISTORICAL_REBUILD_IN_PROGRESS',
    });
    expect(service.stateModel.updateOne).toHaveBeenCalledWith(
      { key: expect.any(String) },
      { $addToSet: { pendingFixtureIds: fixture.id } },
    );
  });

  it('queues a fixture for retry when another worker holds its fixture-level lease', async () => {
    const service = createService();
    service.fixtureLedgerModel = {
      findOne: jest.fn().mockReturnValue(queryReturning(null)),
      updateOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ upsertedCount: 1 }) }),
      findOneAndUpdate: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue(null),
      }),
    };

    const result = await service.applyFixtureRevision(fixture.id);

    expect(result).toEqual({
      fixtureId: fixture.id,
      deferred: true,
      reason: 'FIXTURE_INTELLIGENCE_LEASE_HELD',
    });
    expect(service.ensureState).toHaveBeenCalledTimes(1);
    expect(service.stateModel.updateOne).toHaveBeenCalledWith(
      { key: expect.any(String) },
      { $addToSet: { pendingFixtureIds: fixture.id } },
      { upsert: true },
    );
  });

  it('uses the aggregate-local prior contribution after a partially completed retry', async () => {
    const service = createService();
    const marker = fixtureRevisionMarker(fixture.id);
    const current = {
      id: 'aggregate:1',
      aggregateRevision: 4,
      sourceRevision: 4,
      total: 17,
      appliedRevisions: {
        [marker]: { sourceHash: 'previous-hash', contribution: { amount: 7 } },
      },
    };
    const updateCalls: any[] = [];
    const aggregateModel = {
      updateOne: jest.fn((...args: any[]) => {
        updateCalls.push(args);
        return { exec: jest.fn().mockResolvedValue(updateCalls.length === 1
          ? { matchedCount: 1, modifiedCount: 0 }
          : { matchedCount: 1, modifiedCount: 1 }) };
      }),
      findOne: jest.fn().mockReturnValue(queryReturning(current)),
    };
    const mutator = jest.fn((row: any, prior: any) => ({ total: row.total - Number(prior?.amount ?? 0) + 10 }));

    const changed = await service.mutateAggregate(
      aggregateModel as any,
      'aggregate:1',
      fixture.id,
      'new-hash',
      5,
      mutator,
      { total: 0 },
      { amount: 10 },
    );

    expect(changed).toBe(true);
    expect(mutator).toHaveBeenCalledWith(current, { amount: 7 });
    expect(updateCalls[1][1].$set.total).toBe(20);
    expect(updateCalls[1][1].$set[`appliedRevisions.${marker}`]).toEqual({
      sourceRevision: 5,
      sourceHash: 'new-hash',
      contribution: { amount: 10 },
    });
  });
});

