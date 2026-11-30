import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import { PredictionQueueStatus } from '../enums/prediction-queue-status.enum';
import { PredictionQueueService } from './prediction-queue.service';

describe('PredictionQueueService Stage 4 durability', () => {
  const now = new Date('2026-11-30T12:00:00.000Z');

  beforeEach(() => jest.useFakeTimers().setSystemTime(now));
  afterEach(() => jest.useRealTimers());

  function serviceWithModel(queueModel: Record<string, jest.Mock>) {
    const service = Object.create(PredictionQueueService.prototype) as any;
    service.queueModel = queueModel;
    service.monitor = { recordEvent: jest.fn().mockResolvedValue(undefined) };
    service.logger = { warn: jest.fn() };
    return service as PredictionQueueService;
  }

  it('recovers expired leases and uses updatedAt for legacy PROCESSING rows without lockedAt', async () => {
    const retryQuery = { exec: jest.fn().mockResolvedValue({ modifiedCount: 2 }) };
    const failedQuery = { exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    const queueModel = {
      updateMany: jest.fn()
        .mockReturnValueOnce(retryQuery)
        .mockReturnValueOnce(failedQuery),
    };
    const service = serviceWithModel(queueModel);

    await expect(service.recoverStaleProcessing()).resolves.toBe(3);

    expect(queueModel.updateMany).toHaveBeenCalledTimes(2);
    const retryFilter = queueModel.updateMany.mock.calls[0][0];
    const failedFilter = queueModel.updateMany.mock.calls[1][0];
    const expectedCutoff = new Date(now.getTime() - PREDICTION_ENGINE_CONFIG.queue.staleProcessingMs);

    for (const filter of [retryFilter, failedFilter]) {
      expect(filter.status).toBe(PredictionQueueStatus.PROCESSING);
      expect(filter.$or).toEqual([
        { lockedAt: { $lt: expectedCutoff } },
        { lockedAt: { $exists: false }, updatedAt: { $lte: expectedCutoff } },
        { lockedAt: null, updatedAt: { $lte: expectedCutoff } },
      ]);
    }
    expect(retryFilter.attempts).toEqual({ $lt: PREDICTION_ENGINE_CONFIG.queue.maxAttempts });
    expect(failedFilter.attempts).toEqual({ $gte: PREDICTION_ENGINE_CONFIG.queue.maxAttempts });
    expect(retryQuery.exec).toHaveBeenCalledTimes(1);
    expect(failedQuery.exec).toHaveBeenCalledTimes(1);
  });

  it('fences lease renewal to the exact processing token', async () => {
    const query = { exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    const queueModel = { updateOne: jest.fn().mockReturnValue(query) };
    const service = serviceWithModel(queueModel);

    await expect(service.renewProcessingLease('fixture-1', 'worker-token-1')).resolves.toBe(true);

    expect(queueModel.updateOne).toHaveBeenCalledWith(
      {
        eventId: 'fixture-1',
        status: PredictionQueueStatus.PROCESSING,
        lockToken: 'worker-token-1',
      },
      expect.objectContaining({ $set: { lockedAt: now } }),
    );
  });

  it('defers a missing T-80 checkpoint without consuming a generation attempt', async () => {
    const query = { exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    const queueModel = { updateOne: jest.fn().mockReturnValue(query) };
    const service = serviceWithModel(queueModel);

    await expect(service.deferForOddsCheckpoint({
      eventId: 'fixture-2',
      attempts: 2,
      lockToken: 'worker-token-2',
    }, 'T-80 checkpoint is still processing')).resolves.toBe(true);

    const [filter, update] = queueModel.updateOne.mock.calls[0];
    expect(filter).toEqual({
      eventId: 'fixture-2',
      status: PredictionQueueStatus.PROCESSING,
      lockToken: 'worker-token-2',
    });
    expect(update.$set).toMatchObject({
      status: PredictionQueueStatus.PENDING,
      attempts: 1,
      reason: 'WAITING_FOR_T80_ODDS_SNAPSHOT',
      errorMessage: 'T-80 checkpoint is still processing',
    });
    expect(update.$set.availableAt.getTime()).toBe(
      now.getTime() + PREDICTION_ENGINE_CONFIG.queue.oddsCheckpointRetryIntervalMs,
    );
  });

  it('uses bounded exponential backoff and fences failure writes by lease token', async () => {
    const query = { exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    const queueModel = { updateOne: jest.fn().mockReturnValue(query) };
    const service = serviceWithModel(queueModel);

    await expect(service.fail({
      eventId: 'fixture-3',
      attempts: 3,
      lockToken: 'worker-token-3',
    }, 'temporary calculation failure', 2500)).resolves.toBe(true);

    const [filter, update] = queueModel.updateOne.mock.calls[0];
    const expectedDelay = Math.min(
      PREDICTION_ENGINE_CONFIG.queue.maxRetryMs,
      PREDICTION_ENGINE_CONFIG.queue.retryBaseMs * 2 ** 2,
    );
    expect(filter).toEqual({
      eventId: 'fixture-3',
      status: PredictionQueueStatus.PROCESSING,
      lockToken: 'worker-token-3',
    });
    expect(update.$set).toMatchObject({
      status: PredictionQueueStatus.RETRY,
      errorMessage: 'temporary calculation failure',
      processingDurationMs: 2500,
      reason: 'GENERATION_RETRY_SCHEDULED',
    });
    expect(update.$set.availableAt.getTime()).toBe(now.getTime() + expectedDelay);
  });
});
