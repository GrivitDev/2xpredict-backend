import { AdsService } from './ads.service';
import { AdEventType } from './enums/ad-event-type.enum';

function countQuery(value: number) {
  return { exec: jest.fn().mockResolvedValue(value) };
}

describe('AdsService analytics aggregation', () => {
  it('uses one event aggregation with facets for the inventory analytics', async () => {
    const aggregateExec = jest.fn().mockResolvedValue([{
      grouped: [
        { _id: AdEventType.IMPRESSION, count: 100 },
        { _id: AdEventType.CLICK, count: 10 },
      ],
      conversionValueByCurrency: [],
      byDay: [],
      byPosition: [],
      byAudience: [],
      byPage: [],
      byDevice: [],
      topAds: [],
    }]);
    const eventModel = {
      aggregate: jest.fn().mockReturnValue({ exec: aggregateExec }),
    };
    const adModel = {
      countDocuments: jest.fn()
        .mockReturnValueOnce(countQuery(5))
        .mockReturnValueOnce(countQuery(3)),
    };
    const service = new AdsService(
      adModel as any,
      eventModel as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const result = await service.getAnalytics({ days: 7 });

    expect(eventModel.aggregate).toHaveBeenCalledTimes(1);
    expect(eventModel.aggregate.mock.calls[0][0][1].$facet).toHaveProperty('byDay');
    expect(result).toMatchObject({ totalAds: 5, activeAds: 3, impressions: 100, clicks: 10, ctr: 10 });
  });
});
