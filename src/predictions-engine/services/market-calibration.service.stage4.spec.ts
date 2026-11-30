import { MarketCalibrationService } from './market-calibration.service';

const query = (value: unknown) => ({
  lean: jest.fn().mockReturnThis(),
  exec: jest.fn().mockResolvedValue(value),
});

describe('MarketCalibrationService stage 4', () => {
  it('uses a bounded aggregation of settled final recommendations', async () => {
    const aggregate = jest.fn().mockReturnValue({
      exec: jest.fn().mockResolvedValue([
        { rawProbability: 0.7, probability: 0.68, actualOutcome: 'WON' },
        { rawProbability: 0.6, probability: 0.61, actualOutcome: 'LOST' },
        { rawProbability: 0, probability: 0.5, actualOutcome: 'WON' },
        { rawProbability: 0.8, probability: 0.8, actualOutcome: 'VOID' },
      ]),
    });
    const findOneAndUpdate = jest.fn().mockReturnValue(query({ marketKey: 'MATCH_WINNER' }));
    const predictionModel = { aggregate } as any;
    const calibrationModel = { findOneAndUpdate } as any;
    const service = new MarketCalibrationService(predictionModel, calibrationModel);

    const result = await service.rebuildMarket(' match_winner ');
    const pipeline = aggregate.mock.calls[0][0];
    expect(pipeline.some((stage: any) => stage.$limit === 2000)).toBe(true);
    expect(pipeline.some((stage: any) => stage.$unwind === '$selections')).toBe(true);
    expect(result.sampleSize).toBe(2);
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { marketKey: 'MATCH_WINNER', modelVersion: expect.any(String) },
      expect.objectContaining({ $set: expect.objectContaining({ sampleSize: 2 }) }),
      expect.objectContaining({ upsert: true }),
    );
  });

  it('rejects an empty market key before querying MongoDB', async () => {
    const aggregate = jest.fn();
    const service = new MarketCalibrationService({ aggregate } as any, {} as any);
    await expect(service.rebuildMarket('  ')).rejects.toThrow('marketKey is required');
    expect(aggregate).not.toHaveBeenCalled();
  });
});
