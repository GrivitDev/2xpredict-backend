import { OddsService } from './odds.service';

describe('OddsService immutable T-80 checkpoint guard', () => {
  const makeService = (kickoffAt: Date) => {
    const service = Object.create(OddsService.prototype) as any;
    service.sportsRead = {
      getFixture: jest.fn().mockResolvedValue({ id: 'fixture-1', kickoffAt }),
    };
    service.claimCheckpoint = jest.fn();
    service.calculateFixturePrices = jest.fn();
    return service;
  };

  it('refuses to price before the T-80 checkpoint is due', async () => {
    const service = makeService(new Date(Date.now() + 100 * 60 * 60_000));

    await expect(service.refreshFixture('fixture-1')).rejects.toThrow('checkpoint is not due');
    expect(service.claimCheckpoint).not.toHaveBeenCalled();
    expect(service.calculateFixturePrices).not.toHaveBeenCalled();
  });

  it('refuses a queued checkpoint when the fixture kickoff has changed', async () => {
    const currentKickoff = new Date(Date.now() + 100 * 60 * 60_000);
    const service = makeService(currentKickoff);
    const queuedKickoff = new Date(currentKickoff.getTime() + 60 * 60_000);

    await expect(service.refreshFixture('fixture-1', queuedKickoff)).rejects.toThrow('kickoff changed');
    expect(service.claimCheckpoint).not.toHaveBeenCalled();
  });

  it('does not recalculate once the fixture checkpoint is committed', async () => {
    const kickoffAt = new Date(Date.now() + 24 * 60 * 60_000);
    const service = makeService(kickoffAt);
    service.claimCheckpoint.mockResolvedValue({ status: 'COMPLETE', selectionCount: 17 });

    await expect(service.refreshFixture('fixture-1', kickoffAt)).resolves.toBe(17);
    expect(service.claimCheckpoint).toHaveBeenCalledTimes(1);
    expect(service.calculateFixturePrices).not.toHaveBeenCalled();
  });
});


