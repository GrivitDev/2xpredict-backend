import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import { PredictionQueueStatus } from '../enums/prediction-queue-status.enum';
import { PredictionQueueService } from './prediction-queue.service';

describe('PredictionQueueService one-time T-72 scheduling', () => {
  const fixedNow = new Date('2026-11-27T08:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(fixedNow);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function revisionReader() {
    return {
      getCurrentRevisions: jest.fn(async (_entity: string, ids: string[]) =>
        new Map(ids.map((id) => [id, 1])),
      ),
    };
  }

  it('schedules a fixture at exactly T-72 and records its T-80 prerequisite without checking Odds early', async () => {
    const eventId = 'fixture-t72-schedule';
    const kickoffAt = new Date(fixedNow.getTime() + 10 * 24 * 60 * 60_000);
    const fixture = {
      id: eventId,
      competitionId: 'league-new-season',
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
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    const queueModel = {
      find: jest.fn().mockReturnValue(query),
      bulkWrite: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    const sportsRead = {
      getFixtures: jest.fn().mockResolvedValue({ items: [fixture] }),
      getCompetitionRegionsByIdentifiers: jest.fn().mockResolvedValue([]),
    };
    const monitor = { recordQueueSync: jest.fn().mockResolvedValue(undefined) };
    const revisions = revisionReader();
    const service = new PredictionQueueService(
      sportsRead as any,
      revisions as any,
      queueModel as any,
      monitor as any,
    );

    const result = await service.syncUpcomingFixtures();

    expect(PREDICTION_ENGINE_CONFIG.queue.forwardWindowHours).toBe(14 * 24);
    expect(result).toMatchObject({ scannedFixtures: 1, eligibleFixtures: 1, enqueued: 1, oddsNotReady: 0 });
    expect(revisions.getCurrentRevisions).toHaveBeenCalledTimes(1);
    expect(queueModel.bulkWrite).toHaveBeenCalledTimes(1);

    const update = queueModel.bulkWrite.mock.calls[0][0][0].updateOne.update;
    const predictionAt = new Date(kickoffAt.getTime() - 72 * 60 * 60_000);
    const oddsAt = new Date(kickoffAt.getTime() - 80 * 60 * 60_000);
    expect(update.$set.status).toBe(PredictionQueueStatus.PENDING);
    expect(update.$set.predictionCheckpointAt).toEqual(predictionAt);
    expect(update.$set.oddsCheckpointAt).toEqual(oddsAt);
    expect(update.$set.availableAt).toEqual(predictionAt);
    expect(update.$set.reason).toBe('PREDICTION_T72_SCHEDULED');
    expect(update.$setOnInsert).toEqual({ attempts: 0, refreshCount: 0 });
  });

  it('registers new fixtures from a source trigger but does not re-open an existing completed job', async () => {
    const eventId = 'fixture-source-trigger';
    const kickoffAt = new Date(fixedNow.getTime() + 9 * 24 * 60 * 60_000);
    const completedQuery = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue({ status: PredictionQueueStatus.COMPLETED }),
    };
    const queueModel = {
      findOne: jest.fn().mockReturnValue(completedQuery),
      bulkWrite: jest.fn(),
    };
    const sportsRead = { getFixture: jest.fn() };
    const service = new PredictionQueueService(
      sportsRead as any,
      revisionReader() as any,
      queueModel as any,
      { recordEvent: jest.fn() } as any,
    );

    await expect(service.requestFixtureRefresh(eventId, 'sports-change-1')).resolves.toBe('SKIPPED');
    expect(sportsRead.getFixture).not.toHaveBeenCalled();
    expect(queueModel.bulkWrite).not.toHaveBeenCalled();
  });

  it('schedules an unknown eligible fixture from a source trigger without direct generation', async () => {
    const eventId = 'fixture-source-trigger-new';
    const kickoffAt = new Date(fixedNow.getTime() + 9 * 24 * 60 * 60_000);
    const fixture = {
      id: eventId,
      competitionId: 'league-1',
      seasonId: 'season-1',
      kickoffAt,
      updatedAt: fixedNow,
      status: { state: 'SCHEDULED', isFinal: false },
      competitors: [
        { teamId: 'home-team', homeAway: 'HOME', score: null },
        { teamId: 'away-team', homeAway: 'AWAY', score: null },
      ],
    };
    const existingQuery = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(null),
    };
    const rowsQuery = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    const queueModel = {
      findOne: jest.fn().mockReturnValue(existingQuery),
      find: jest.fn().mockReturnValue(rowsQuery),
      bulkWrite: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    const sportsRead = {
      getFixture: jest.fn().mockResolvedValue(fixture),
      getCompetitionRegionsByIdentifiers: jest.fn().mockResolvedValue([]),
    };
    const service = new PredictionQueueService(
      sportsRead as any,
      revisionReader() as any,
      queueModel as any,
      { recordEvent: jest.fn() } as any,
    );

    await expect(service.requestFixtureRefresh(eventId, 'sports-change-2')).resolves.toBe('QUEUED');
    expect(queueModel.bulkWrite).toHaveBeenCalledTimes(1);
    const update = queueModel.bulkWrite.mock.calls[0][0][0].updateOne.update;
    expect(update.$set.predictionCheckpointAt).toEqual(
      new Date(kickoffAt.getTime() - PREDICTION_ENGINE_CONFIG.queue.predictionCheckpointHoursBeforeKickoff * 60 * 60_000),
    );
  });
});



