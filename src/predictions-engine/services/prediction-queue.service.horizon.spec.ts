import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import { PredictionQueueStatus } from '../enums/prediction-queue-status.enum';
import { PredictionQueueService } from './prediction-queue.service';

describe('PredictionQueueService T-72 rolling horizon', () => {
  const fixedNow = new Date('2026-11-27T08:00:00.000Z');
  const horizonEnd = new Date(
    fixedNow.getTime() + PREDICTION_ENGINE_CONFIG.queue.forwardWindowHours * 60 * 60_000,
  );

  beforeEach(() => jest.useFakeTimers().setSystemTime(fixedNow));
  afterEach(() => jest.useRealTimers());

  it('reconciles only the next fourteen days and does not generate before T-72', async () => {
    const sportsRead = {
      getFixtures: jest.fn().mockResolvedValue({ items: [], nextCursor: undefined }),
    };
    const monitor = { recordQueueSync: jest.fn().mockResolvedValue(undefined) };
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.sportsRead = sportsRead;
    service.monitor = monitor;
    service.logger = { log: jest.fn() };

    await service.syncUpcomingFixtures();

    expect(sportsRead.getFixtures).toHaveBeenCalledWith({
      from: fixedNow,
      to: horizonEnd,
      limit: 100,
      sortOrder: 'ASC',
      retainedOnly: true,
    });
    expect(monitor.recordQueueSync).toHaveBeenCalledTimes(1);
  });

  it('does not register a source-trigger fixture beyond the fourteen-day discovery horizon', async () => {
    const sportsRead = {
      getFixture: jest.fn().mockResolvedValue({
        id: 'fixture-outside-window',
        kickoffAt: new Date(horizonEnd.getTime() + 1),
        status: { state: 'SCHEDULED', isFinal: false },
      }),
    };
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.sportsRead = sportsRead;
    service.queueModel = {
      findOne: () => ({
        select: () => ({ lean: () => ({ exec: async () => null }) }),
      }),
    };

    await expect(
      service.requestFixtureRefresh('fixture-outside-window', 'source-event-1'),
    ).resolves.toBe('SKIPPED');
  });

  it('claims only due T-72 jobs inside the rolling horizon', async () => {
    const query = {
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(null),
    };
    const queueModel = { findOneAndUpdate: jest.fn().mockReturnValue(query) };
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.queueModel = queueModel;
    service.monitor = { recordEvent: jest.fn().mockResolvedValue(undefined) };
    service.logger = { warn: jest.fn() };

    await service.claimNext();

    const filter = queueModel.findOneAndUpdate.mock.calls[0][0];
    expect(filter.fixtureDate).toEqual({ $gt: fixedNow, $lte: horizonEnd });
    expect(filter.predictionCheckpointAt).toEqual({ $lte: fixedNow });
    expect(filter.availableAt).toEqual({ $lte: fixedNow });
    expect(filter.status.$in).toEqual([PredictionQueueStatus.PENDING, PredictionQueueStatus.RETRY]);
  });

  it('never reopens a completed prediction row when later Sports revisions arrive', async () => {
    const fixture = {
      id: 'fixture-completed',
      competitionId: 'league-1',
      seasonId: 'season-1',
      kickoffAt: new Date(fixedNow.getTime() + 4 * 24 * 60 * 60_000),
      updatedAt: fixedNow,
      status: { state: 'SCHEDULED', isFinal: false },
      competitors: [
        { teamId: 'home-team', homeAway: 'HOME', score: null },
        { teamId: 'away-team', homeAway: 'AWAY', score: null },
      ],
    };
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([{
        eventId: fixture.id,
        status: PredictionQueueStatus.COMPLETED,
        fixtureDate: fixture.kickoffAt,
        fixtureSourceRevision: 1,
      }]),
    };
    const queueModel = {
      find: jest.fn().mockReturnValue(query),
      bulkWrite: jest.fn(),
    };
    const revisions = {
      getCurrentRevisions: jest.fn(async (_entity: string, ids: string[]) =>
        new Map(ids.map((id) => [id, 2])),
      ),
    };
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.sportsRead = { getCompetitionRegionsByIdentifiers: jest.fn().mockResolvedValue([]) };
    service.sportsRevisions = revisions;
    service.queueModel = queueModel;

    const result = await service.syncFixtureBatch([fixture], fixedNow, true);

    expect(result.refreshed).toBe(0);
    expect(queueModel.bulkWrite).not.toHaveBeenCalled();
  });

  it('resolves competition priorities with one batch read for the fixture page', async () => {
    const fixtures = ['league-europe', 'league-africa'].map((competitionId, index) => ({
      id: `fixture-priority-${index}`,
      competitionId,
      seasonId: 'season-1',
      kickoffAt: new Date(fixedNow.getTime() + 5 * 24 * 60 * 60_000),
      updatedAt: fixedNow,
      source: { providerUpdatedAt: fixedNow },
      status: { state: 'SCHEDULED', isFinal: false },
      competitors: [
        { teamId: `home-${index}`, homeAway: 'HOME', score: null },
        { teamId: `away-${index}`, homeAway: 'AWAY', score: null },
      ],
    }));
    const rowsQuery = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    const queueModel = {
      find: jest.fn().mockReturnValue(rowsQuery),
      bulkWrite: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    const sportsRead = {
      getCompetition: jest.fn(),
      getCompetitionRegionsByIdentifiers: jest.fn().mockResolvedValue([
        { id: 'league-europe', region: 'EUROPE' },
        { id: 'league-africa', region: 'AFRICA' },
      ]),
    };
    const revisions = {
      getCurrentRevisions: jest.fn(async (_entity: string, ids: string[]) =>
        new Map(ids.map((id) => [id, 1])),
      ),
    };
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.sportsRead = sportsRead;
    service.sportsRevisions = revisions;
    service.queueModel = queueModel;

    await service.syncFixtureBatch(fixtures, fixedNow, false);

    expect(sportsRead.getCompetitionRegionsByIdentifiers).toHaveBeenCalledTimes(1);
    expect(sportsRead.getCompetitionRegionsByIdentifiers).toHaveBeenCalledWith([
      'league-europe', 'league-africa',
    ]);
    expect(sportsRead.getCompetition).not.toHaveBeenCalled();
    const operations = queueModel.bulkWrite.mock.calls[0][0];
    expect(operations.map((operation: any) => operation.updateOne.update.$set.priority))
      .toEqual([400, 300]);
  });

  it('preserves the ten-minute T-80 deferral when the six-hour schedule reconciliation runs', async () => {
    const kickoffAt = new Date(fixedNow.getTime() + 2 * 60 * 60_000);
    const retryAt = new Date(fixedNow.getTime() + 10 * 60_000);
    const fixture = {
      id: 'fixture-waiting-for-t80',
      competitionId: 'league-1',
      seasonId: 'season-1',
      kickoffAt,
      updatedAt: fixedNow,
      source: { providerUpdatedAt: fixedNow },
      status: { state: 'SCHEDULED', isFinal: false },
      competitors: [
        { teamId: 'home-team', homeAway: 'HOME', score: null },
        { teamId: 'away-team', homeAway: 'AWAY', score: null },
      ],
    };
    const predictionAt = new Date(kickoffAt.getTime() - 72 * 60 * 60_000);
    const oddsAt = new Date(kickoffAt.getTime() - 80 * 60 * 60_000);
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([{
        eventId: fixture.id,
        leagueId: 'league-1',
        fixtureDate: kickoffAt,
        priority: 100,
        status: PredictionQueueStatus.PENDING,
        availableAt: retryAt,
        predictionCheckpointAt: predictionAt,
        oddsCheckpointAt: oddsAt,
        summaryCollectedAt: fixedNow,
        fixtureSourceRevision: 0,
        sourceRevisionFingerprint: 'old-fingerprint',
        modelVersion: PREDICTION_ENGINE_CONFIG.modelVersion,
        scoreSnapshot: 'NA|NA|SCHEDULED||',
        reason: 'WAITING_FOR_T80_ODDS_SNAPSHOT',
      }]),
    };
    const queueModel = {
      find: jest.fn().mockReturnValue(query),
      bulkWrite: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    const revisions = {
      getCurrentRevisions: jest.fn(async (_entity: string, ids: string[]) =>
        new Map(ids.map((id) => [id, 1])),
      ),
    };
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.sportsRead = { getCompetitionRegionsByIdentifiers: jest.fn().mockResolvedValue([]) };
    service.sportsRevisions = revisions;
    service.queueModel = queueModel;

    await service.syncFixtureBatch([fixture], fixedNow, false);

    const update = queueModel.bulkWrite.mock.calls[0][0][0].updateOne.update;
    expect(update.$set.availableAt).toEqual(retryAt);
    expect(update.$set.reason).toBe('WAITING_FOR_T80_ODDS_SNAPSHOT');
  });

  it('defers a due T-72 job for ten minutes without consuming an attempt while T-80 is incomplete', async () => {
    const query = { exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    const queueModel = { updateOne: jest.fn().mockReturnValue(query) };
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.queueModel = queueModel;

    await expect(service.deferForOddsCheckpoint({
      eventId: 'fixture-awaiting-t80', attempts: 1, lockToken: 'lease-1',
    }, 'T-80 ledger is still processing')).resolves.toBe(true);

    const update = queueModel.updateOne.mock.calls[0][1];
    expect(update.$set.status).toBe(PredictionQueueStatus.PENDING);
    expect(update.$set.attempts).toBe(0);
    expect(update.$set.availableAt.getTime()).toBe(
      fixedNow.getTime() + PREDICTION_ENGINE_CONFIG.queue.oddsCheckpointRetryIntervalMs,
    );
    expect(update.$set.reason).toBe('WAITING_FOR_T80_ODDS_SNAPSHOT');
  });
});



