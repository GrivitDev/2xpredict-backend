import { OddsWorkerService } from './odds-worker.service';

const makeFixture = (overrides: Record<string, unknown> = {}) => ({
  id: 'fixture-upcoming',
  kickoffAt: new Date(Date.now() + 24 * 60 * 60_000),
  status: { state: 'SCHEDULED', isFinal: false },
  ...overrides,
});

describe('OddsWorkerService durable T-80 checkpoint processing', () => {
  const makeService = () => {
    const service = Object.create(OddsWorkerService.prototype) as any;
    service.stopping = false;
    service.queueJobsCompleted = 0;
    service.queueJobsFailed = 0;
    service.lastQueueError = undefined;
    service.logger = { warn: jest.fn(), debug: jest.fn(), log: jest.fn(), error: jest.fn() };
    service.oddsService = { refreshFixture: jest.fn() };
    service.sportsRead = { getFixture: jest.fn() };
    service.checkpointModel = {
      updateOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }) }),
      findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }) }),
      create: jest.fn().mockResolvedValue({}),
    };
    return service;
  };

  const makeCheckpoint = (fixture: ReturnType<typeof makeFixture>) => ({
    eventId: fixture.id,
    checkpointId: 'checkpoint-1',
    expectedKickoffAt: fixture.kickoffAt,
    checkpointAt: new Date(fixture.kickoffAt.getTime() - 80 * 60 * 60_000),
    status: 'PENDING',
  });

  it('does not treat a zero-row result as successful pricing for an eligible fixture', async () => {
    const service = makeService();
    const fixture = makeFixture();
    service.oddsService.refreshFixture.mockResolvedValue(0);

    const outcome = await service.refreshFixtureWithOutcome(fixture);

    expect(outcome).toEqual({ status: 'NO_PRICE', priceCount: 0 });
  });

  it('accepts positive persisted price counts', async () => {
    const service = makeService();
    const fixture = makeFixture();
    service.oddsService.refreshFixture.mockResolvedValue(3);

    const outcome = await service.refreshFixtureWithOutcome(fixture);

    expect(outcome).toEqual({ status: 'PRICED', priceCount: 3 });
  });

  it('retains an eligible zero-price checkpoint as a failed retryable checkpoint', async () => {
    const service = makeService();
    const fixture = makeFixture();
    service.sportsRead.getFixture.mockResolvedValue(fixture);
    service.oddsService.refreshFixture.mockResolvedValue(0);

    await service.processDueCheckpoint(makeCheckpoint(fixture));

    expect(service.oddsService.refreshFixture).toHaveBeenCalledWith(fixture.id, expect.any(Date));
    expect(service.queueJobsFailed).toBe(1);
    expect(service.lastQueueError).toContain('produced no price rows');
    expect(service.checkpointModel.updateOne).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'COMPLETE' }),
      expect.anything(),
    );
  });

  it('reconciles a changed kickoff by scheduling a replacement checkpoint without pricing', async () => {
    const service = makeService();
    const fixture = makeFixture({ kickoffAt: new Date(Date.now() + 30 * 60 * 60_000) });
    service.sportsRead.getFixture.mockResolvedValue(fixture);
    const replacement = jest.fn().mockResolvedValue(true);
    service.enqueueCheckpointJob = replacement;

    await service.processDueCheckpoint({
      ...makeCheckpoint(fixture),
      expectedKickoffAt: new Date(fixture.kickoffAt.getTime() - 60 * 60_000),
    });

    expect(replacement).toHaveBeenCalledWith(fixture);
    expect(service.oddsService.refreshFixture).not.toHaveBeenCalled();
  });

  it('acknowledges cancelled fixtures without creating a price snapshot', async () => {
    const service = makeService();
    const fixture = makeFixture({ status: { state: 'CANCELLED', isFinal: false } });
    service.sportsRead.getFixture.mockResolvedValue(fixture);

    await service.processDueCheckpoint(makeCheckpoint(fixture));

    expect(service.checkpointModel.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: fixture.id, status: { $ne: 'COMPLETE' } }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'COMPLETE', selectionCount: 0 }),
      }),
    );
    expect(service.oddsService.refreshFixture).not.toHaveBeenCalled();
  });
});
