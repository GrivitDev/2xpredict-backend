import { PredictionTriggerService } from './prediction-trigger.service';

describe('PredictionTriggerService upcoming T-80 / T-72 scheduling', () => {
  it('schedules Odds inventory and independently reconciles the one-time prediction queue', async () => {
    const queue = {
      syncUpcomingFixtures: jest.fn().mockResolvedValue({
        scannedFixtures: 12,
        eligibleFixtures: 12,
        enqueued: 8,
        refreshed: 4,
        missingSummary: 0,
        oddsNotReady: 0,
      }),
    };
    const oddsWorker = {
      requestInventoryBackfill: jest.fn().mockReturnValue({
        accepted: true,
        status: 'QUEUED',
        lookaheadHours: 336,
      }),
    };
    const monitor = { recordEvent: jest.fn().mockResolvedValue(undefined) };
    const service = new PredictionTriggerService(
      queue as any,
      {} as any,
      monitor as any,
      oddsWorker as any,
    );

    const result = await service.backfillUpcomingFixtures();

    expect(oddsWorker.requestInventoryBackfill).toHaveBeenCalledTimes(1);
    expect(queue.syncUpcomingFixtures).toHaveBeenCalledWith(false);
    expect(result).toMatchObject({
      accepted: true,
      oddsAccepted: true,
      processing: 'BACKGROUND_DURABLE_WORKERS',
      predictions: { scannedFixtures: 12, enqueued: 8, refreshed: 4, oddsNotReady: 0 },
    });
    expect(monitor.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ADMIN_ACTION',
      level: 'INFO',
    }));
  });

  it('turns an admin generate request into T-72 registration, never direct calculation', async () => {
    const queue = { requestFixtureRefresh: jest.fn().mockResolvedValue('QUEUED') };
    const monitor = { recordEvent: jest.fn().mockResolvedValue(undefined) };
    const service = new PredictionTriggerService(
      queue as any,
      {} as any,
      monitor as any,
      {} as any,
    );

    await expect(service.generateFixture('fixture-admin-request')).resolves.toMatchObject({
      accepted: true,
      status: 'SCHEDULED_FOR_T72',
      generationPolicy: 'ONE_TIME_T72_AFTER_COMMITTED_T80_ODDS',
    });
    expect(queue.requestFixtureRefresh).toHaveBeenCalledWith(
      'fixture-admin-request',
      expect.stringMatching(/^admin-t72-registration:/),
    );
  });
});


