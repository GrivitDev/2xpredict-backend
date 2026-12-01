import { OddsWorkerService } from './odds-worker.service';
import {
  getGrivitCheckpointAt,
  getGrivitCheckpointSchedule,
  ODDS_CONFIG,
} from '../config/odds.config';

describe('OddsWorkerService immutable T-80 checkpoint discovery', () => {
  const makeService = () => {
    const service = Object.create(OddsWorkerService.prototype) as any;
    service.stopping = false;
    service.busy = false;
    service.cleanupBusy = false;
    service.queueBusy = false;
    service.cursor = undefined;
    service.inventorySweepStartedAt = undefined;
    service.inventoryWindowFrom = undefined;
    service.inventoryWindowTo = undefined;
    service.inventorySweepPages = 0;
    service.inventorySweepFixtures = 0;
    service.inventorySweepSucceeded = 0;
    service.inventorySweepFailed = 0;
    service.inventorySweepNoPriceCount = 0;
    service.inventoryBackfillRequested = false;
    service.inventoryBackfillInProgress = false;
    service.cyclesCompleted = 0;
    service.cyclesFailed = 0;
    service.consecutiveCycleFailures = 0;
    service.consecutivePartialFailureCycles = 0;
    service.lastCycleStartedAt = undefined;
    service.lastCycleCompletedAt = undefined;
    service.lastSuccessfulCycleAt = undefined;
    service.lastBatchSize = 0;
    service.lastRefreshedCount = 0;
    service.lastFailedCount = 0;
    service.lastNoPriceCount = 0;
    service.queuePasses = 0;
    service.queueJobsClaimed = 0;
    service.queueJobsCompleted = 0;
    service.queueJobsFailed = 0;
    service.retentionCyclesCompleted = 0;
    service.retentionCyclesFailed = 0;
    service.retentionConsecutiveFailures = 0;
    service.lastRetentionFixtureCount = 0;
    service.lastRetentionPages = 0;
    service.lastCompletedRetentionCount = 0;
    service.backgroundWork = { acquire: jest.fn().mockResolvedValue(() => undefined) };
    service.sportsRead = { getFixtures: jest.fn().mockResolvedValue({ items: [], nextCursor: undefined }) };
    service.oddsService = { refreshFixture: jest.fn(), pruneExpiredPrices: jest.fn() };
    service.adminGateway = { setModuleOperationalStatus: jest.fn(), publishModuleEvent: jest.fn() };
    const checkpointRowsQuery = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    service.checkpointModel = {
      find: jest.fn().mockReturnValue(checkpointRowsQuery),
      bulkWrite: jest.fn().mockResolvedValue({ modifiedCount: 0, upsertedCount: 1 }),
    };
    service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    service.startedAt = new Date();
    service.workerId = 'odds-test-worker';
    return service;
  };

  it('uses a light six-hour recovery scan and a fourteen-day discovery window', () => {
    expect(ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff).toBe(80);
    expect(ODDS_CONFIG.workerIntervalMs).toBe(6 * 60 * 60_000);
    expect(ODDS_CONFIG.pricingLookaheadHours).toBe(14 * 24);
  });

  it('calculates the T-80 checkpoint in UTC from the exact kickoff instant', () => {
    const kickoff = new Date('2026-12-01T12:00:00.000Z');
    expect(getGrivitCheckpointAt(kickoff)?.toISOString()).toBe('2026-11-28T04:00:00.000Z');
  });

  it('parks future checkpoints at T-80 and makes overdue checkpoints immediately due', () => {
    const now = new Date('2026-11-27T12:00:00.000Z');
    const futureKickoff = new Date('2026-12-01T12:00:00.000Z');
    expect(getGrivitCheckpointSchedule(futureKickoff, now)?.toISOString())
      .toBe('2026-11-28T04:00:00.000Z');
    expect(getGrivitCheckpointSchedule(new Date('2026-11-30T12:00:00.000Z'), now)?.toISOString())
      .toBe(now.toISOString());
  });

  it('discovers future fixtures but never calculates prices inside the discovery scan', async () => {
    const service = makeService();
    const kickoffAt = new Date(Date.now() + 5 * 24 * 60 * 60_000);
    service.sportsRead.getFixtures.mockResolvedValue({
      items: [{ id: 'fixture-t80', kickoffAt, status: { state: 'SCHEDULED', isFinal: false } }],
      nextCursor: undefined,
    });
    const startedBefore = Date.now();

    await service.runSafely();

    const query = service.sportsRead.getFixtures.mock.calls[0][0];
    expect(query.to.getTime() - query.from.getTime()).toBe(14 * 24 * 60 * 60_000);
    expect(query.sortOrder).toBe('ASC');
    expect(query.limit).toBe(ODDS_CONFIG.workerBatchSize);
    expect(service.checkpointModel.find).toHaveBeenCalledTimes(1);
    expect(service.checkpointModel.bulkWrite).toHaveBeenCalledTimes(1);
    const queued = service.checkpointModel.bulkWrite.mock.calls[0][0][0].updateOne;
    expect(queued.filter).toEqual({ eventId: 'fixture-t80' });
    expect(queued.update.$setOnInsert.expectedKickoffAt.toISOString()).toBe(kickoffAt.toISOString());
    expect(queued.update.$setOnInsert.checkpointAt.toISOString()).toBe(getGrivitCheckpointAt(kickoffAt)?.toISOString());
    expect(queued.update.$setOnInsert.checkpointAt.getTime()).toBeGreaterThan(startedBefore);
    expect(service.oddsService.refreshFixture).not.toHaveBeenCalled();
  });

  it('loads existing checkpoint state once and bulk-writes the eligible page', async () => {
    const service = makeService();
    const kickoffAt = new Date(Date.now() + 5 * 24 * 60 * 60_000);
    service.sportsRead.getFixtures.mockResolvedValue({
      items: [
        { id: 'fixture-batch-1', kickoffAt, status: { state: 'SCHEDULED', isFinal: false } },
        { id: 'fixture-batch-2', kickoffAt, status: { state: 'SCHEDULED', isFinal: false } },
      ],
      nextCursor: undefined,
    });
    service.checkpointModel.bulkWrite.mockResolvedValue({ modifiedCount: 0, upsertedCount: 2 });

    await service.runSafely();

    expect(service.checkpointModel.find).toHaveBeenCalledTimes(1);
    expect(service.checkpointModel.find).toHaveBeenCalledWith({
      eventId: { $in: ['fixture-batch-1', 'fixture-batch-2'] },
    });
    expect(service.checkpointModel.bulkWrite).toHaveBeenCalledTimes(1);
    expect(service.checkpointModel.bulkWrite.mock.calls[0][0]).toHaveLength(2);
    expect(service.checkpointModel.bulkWrite.mock.calls[0][1]).toEqual({ ordered: false });
  });

  it('keeps fourteen-day price discovery independent from the seventy-two-hour prediction coverage window', () => {
    const service = makeService();
    const fourDaysAway = {
      id: 'fixture-four-days-away',
      kickoffAt: new Date(Date.now() + 4 * 24 * 60 * 60_000),
      status: { state: 'SCHEDULED', isFinal: false },
    };
    const twoDaysAway = {
      ...fourDaysAway,
      kickoffAt: new Date(Date.now() + 2 * 24 * 60 * 60_000),
    };

    expect(service.isWithinPricingWindow(fourDaysAway)).toBe(true);
    expect(service.isWithinPricingWindow(twoDaysAway)).toBe(true);
    // Prediction scheduling is owned by Predictions, not the Odds worker.
    expect(ODDS_CONFIG.predictionCoverageWindowHours).toBe(72);
  });

  it('does not schedule a checkpoint for completed, live, cancelled or expired fixtures', () => {
    const service = makeService();
    const kickoffAt = new Date(Date.now() + 24 * 60 * 60_000);
    for (const state of ['COMPLETED', 'LIVE', 'CANCELLED', 'ABANDONED']) {
      expect(service.isCheckpointableFixture({
        id: `fixture-${state}`,
        kickoffAt,
        status: { state, isFinal: state === 'COMPLETED' },
      })).toBe(false);
    }
    expect(service.isWithinPricingWindow({
      id: 'fixture-outside-window',
      kickoffAt: new Date(Date.now() + 15 * 24 * 60 * 60_000),
    })).toBe(false);
  });
});



