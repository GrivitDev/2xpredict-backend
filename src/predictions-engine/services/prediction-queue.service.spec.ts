import { PredictionQueueStatus } from '../enums/prediction-queue-status.enum';
import { PredictionQueueService } from './prediction-queue.service';

describe('PredictionQueueService legacy queue compatibility', () => {
  const fixedNow = new Date('2026-11-27T08:00:00.000Z');
  const eventId = 'fixture-legacy-waiting';

  beforeEach(() => jest.useFakeTimers().setSystemTime(fixedNow));
  afterEach(() => jest.useRealTimers());

  it('promotes a legacy WAITING_FOR_ODDS row into the exact T-72 schedule', async () => {
    const kickoffAt = new Date(fixedNow.getTime() + 9 * 24 * 60 * 60_000);
    const fixture = {
      id: eventId,
      competitionId: 'league-1',
      seasonId: 'season-1',
      kickoffAt,
      updatedAt: fixedNow,
      status: { state: 'SCHEDULED', isFinal: false },
      competitors: [
        { homeAway: 'HOME', teamId: 'team-home', score: null },
        { homeAway: 'AWAY', teamId: 'team-away', score: null },
      ],
    };
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([{
        eventId,
        status: PredictionQueueStatus.WAITING_FOR_ODDS,
        attempts: 4,
        reason: 'WAITING_FOR_T80_ODDS_SNAPSHOT',
        availableAt: new Date(fixedNow.getTime() + 60_000),
      }]),
    };
    const queueModel = {
      find: jest.fn().mockReturnValue(query),
      bulkWrite: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    const sportsRead = {
      getFixtures: jest.fn().mockResolvedValue({ items: [fixture] }),
      getCompetitionRegionsByIdentifiers: jest.fn().mockResolvedValue([]),
    };
    const revisions = {
      getCurrentRevisions: jest.fn(async (_entity: string, ids: string[]) =>
        new Map(ids.map((id) => [id, 0])),
      ),
    };
    const service = new PredictionQueueService(
      sportsRead as any,
      revisions as any,
      queueModel as any,
      { recordQueueSync: jest.fn().mockResolvedValue(undefined) } as any,
    );

    await service.syncUpcomingFixtures();

    expect(queueModel.bulkWrite).toHaveBeenCalledTimes(1);
    const operation = queueModel.bulkWrite.mock.calls[0][0][0].updateOne;
    expect(operation.upsert).toBe(false);
    expect(operation.update.$set.status).toBe(PredictionQueueStatus.PENDING);
    expect(operation.update.$set.attempts).toBe(0);
    expect(operation.update.$set.reason).toBe('PREDICTION_T72_SCHEDULED');
    expect(operation.update.$set.predictionCheckpointAt).toEqual(
      new Date(kickoffAt.getTime() - 72 * 60 * 60_000),
    );
    expect(operation.update.$set.oddsCheckpointAt).toEqual(
      new Date(kickoffAt.getTime() - 80 * 60 * 60_000),
    );
    expect(operation.update).not.toHaveProperty('$setOnInsert');
  });
});



