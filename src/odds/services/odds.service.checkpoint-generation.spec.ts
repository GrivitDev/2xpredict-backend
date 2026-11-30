import { OddsService } from './odds.service';

describe('OddsService checkpoint generation lifecycle', () => {
  it('starts a new generation when a completed checkpoint has a different model/kickoff identity', async () => {
    const previous = {
      eventId: 'fixture-1',
      checkpointId: 'previous-checkpoint',
      expectedKickoffAt: new Date('2026-12-01T12:00:00.000Z'),
      checkpointAt: new Date('2026-11-28T04:00:00.000Z'),
      status: 'COMPLETE',
      selectionCount: 120,
      attempts: 1,
      generation: 1,
    };
    const updateResults = [
      { matchedCount: 0, modifiedCount: 0 },
      { matchedCount: 1, modifiedCount: 1 },
    ];
    const service = Object.create(OddsService.prototype) as any;
    service.checkpointModel = {
      updateOne: jest.fn()
        .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(updateResults[0]) })
        .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(updateResults[1]) }),
      findOne: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(previous) }),
      }),
      findOneAndUpdate: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue({ status: 'PRICING' }),
        }),
      }),
    };

    const result = await service.claimCheckpoint({
      eventId: 'fixture-1',
      checkpointId: 'new-checkpoint',
      expectedKickoffAt: new Date('2026-12-02T12:00:00.000Z'),
      checkpointAt: new Date('2026-11-29T04:00:00.000Z'),
      ownerId: 'worker-1',
      now: new Date('2026-11-29T04:00:00.000Z'),
    });

    expect(result).toEqual({ status: 'CLAIMED', selectionCount: 0 });
    expect(service.checkpointModel.updateOne).toHaveBeenCalledTimes(2);
    const replaceCall = service.checkpointModel.updateOne.mock.calls[1];
    expect(replaceCall[0]).toEqual({
      eventId: 'fixture-1',
      status: 'COMPLETE',
      checkpointId: 'previous-checkpoint',
    });
    expect(replaceCall[1].$set).toMatchObject({
      checkpointId: 'new-checkpoint',
      status: 'PENDING',
      generation: 2,
      previousCheckpointId: 'previous-checkpoint',
      selectionCount: 0,
    });
    expect(service.checkpointModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not replace a completed checkpoint with the same identity', async () => {
    const service = Object.create(OddsService.prototype) as any;
    service.checkpointModel = {
      updateOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({}) }),
      findOne: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue({
            status: 'COMPLETE',
            checkpointId: 'same-checkpoint',
            selectionCount: 88,
          }),
        }),
      }),
      findOneAndUpdate: jest.fn(),
    };

    const result = await service.claimCheckpoint({
      eventId: 'fixture-1',
      checkpointId: 'same-checkpoint',
      expectedKickoffAt: new Date('2026-12-02T12:00:00.000Z'),
      checkpointAt: new Date('2026-11-29T04:00:00.000Z'),
      ownerId: 'worker-1',
      now: new Date('2026-11-29T04:00:00.000Z'),
    });

    expect(result).toEqual({ status: 'COMPLETE', selectionCount: 88 });
    expect(service.checkpointModel.updateOne).toHaveBeenCalledTimes(1);
    expect(service.checkpointModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
