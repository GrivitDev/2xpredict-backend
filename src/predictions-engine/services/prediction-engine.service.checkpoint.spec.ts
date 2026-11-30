import { UnprocessableEntityException } from '@nestjs/common';
import { PredictionEngineService, PredictionOddsCheckpointNotReadyError } from './prediction-engine.service';

describe('PredictionEngineService immutable T-72 / T-80 gate', () => {
  const now = new Date('2026-11-27T08:00:00.000Z');
  const kickoffAt = new Date(now.getTime() + 48 * 60 * 60_000);
  const predictionCheckpointAt = new Date(kickoffAt.getTime() - 72 * 60 * 60_000);
  const oddsCheckpointAt = new Date(kickoffAt.getTime() - 80 * 60 * 60_000);
  const eventId = 'fixture-checkpoint-gate';

  function createService(readiness: Record<string, unknown> | null) {
    const service = Object.create(PredictionEngineService.prototype) as any;
    service.oddsReadService = {
      getPredictionReadinessForEvents: jest.fn().mockResolvedValue(
        new Map(readiness ? [[eventId, readiness]] : []),
      ),
    };
    return service as PredictionEngineService;
  }

  it('does not generate before the T-72 checkpoint becomes due', async () => {
    const service = createService({
      checkpointStatus: 'COMPLETE',
      checkpointId: 'checkpoint-1',
      checkpointAt: oddsCheckpointAt,
      expectedKickoffAt: kickoffAt,
      ready: true,
    });
    const notYetDueKickoff = new Date(now.getTime() + 73 * 60 * 60_000);

    await expect(
      service.assertT72OddsCheckpoint(eventId, notYetDueKickoff, now),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect((service as any).oddsReadService.getPredictionReadinessForEvents).not.toHaveBeenCalled();
  });

  it('defers rather than consuming a prediction attempt when the T-80 ledger is not complete', async () => {
    const service = createService({
      checkpointStatus: 'PROCESSING',
      checkpointId: null,
      checkpointAt: oddsCheckpointAt,
      expectedKickoffAt: kickoffAt,
      ready: false,
    });

    await expect(
      service.assertT72OddsCheckpoint(eventId, kickoffAt, now),
    ).rejects.toBeInstanceOf(PredictionOddsCheckpointNotReadyError);
  });

  it('fails closed when a completed T-80 checkpoint belongs to a different kickoff revision', async () => {
    const service = createService({
      checkpointStatus: 'COMPLETE',
      checkpointId: 'checkpoint-old-kickoff',
      checkpointAt: new Date(oddsCheckpointAt.getTime() - 60 * 60_000),
      expectedKickoffAt: new Date(kickoffAt.getTime() + 60 * 60_000),
      ready: true,
    });

    await expect(
      service.assertT72OddsCheckpoint(eventId, kickoffAt, now),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('fails closed when the committed T-80 snapshot has no complete 1X2 baseline', async () => {
    const service = createService({
      checkpointStatus: 'COMPLETE',
      checkpointId: 'checkpoint-no-baseline',
      checkpointAt: oddsCheckpointAt,
      expectedKickoffAt: kickoffAt,
      ready: false,
    });

    await expect(
      service.assertT72OddsCheckpoint(eventId, kickoffAt, now),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('accepts only an exact committed T-80 checkpoint with a complete 1X2 baseline', async () => {
    const service = createService({
      checkpointStatus: 'COMPLETE',
      checkpointId: 'checkpoint-committed',
      checkpointAt: oddsCheckpointAt,
      expectedKickoffAt: kickoffAt,
      ready: true,
    });

    await expect(
      service.assertT72OddsCheckpoint(eventId, kickoffAt, now),
    ).resolves.toEqual({
      predictionCheckpointAt,
      oddsCheckpointAt,
      oddsCheckpointId: 'checkpoint-committed',
    });
  });

  it('returns an existing completed/partial run instead of recalculating it, even when force is requested', async () => {
    const existingRun = {
      runId: 'run-already-generated',
      eventId,
      status: 'PARTIAL',
      modelVersion: '2XP-FOOTBALL-3.2.0',
      fixtureSourceRevision: 4,
      sourceRevisionFingerprint: 'stored-fingerprint',
      oddsCheckpointId: 'checkpoint-already-used',
      oddsCheckpointAt,
    };
    const query = {
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(existingRun),
    };
    const service = Object.create(PredictionEngineService.prototype) as any;
    service.predictionRunModel = { findOne: jest.fn().mockReturnValue(query) };
    service.predictionDataService = { loadForPrediction: jest.fn() };

    const result = await service.generateForFixture(eventId, { forceRecalculation: true });

    expect(result).toMatchObject({
      runId: existingRun.runId,
      status: existingRun.status,
      alreadyGenerated: true,
      oddsCheckpointId: existingRun.oddsCheckpointId,
    });
    expect(service.predictionDataService.loadForPrediction).not.toHaveBeenCalled();
  });
});


