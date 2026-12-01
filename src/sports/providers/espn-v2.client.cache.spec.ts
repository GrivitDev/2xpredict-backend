import { EspnV2Client } from './espn-v2.client';

describe('EspnV2Client summary cache', () => {
  it('reuses cached summaries and evicts the least recently used entry at capacity', async () => {
    const client = new EspnV2Client();
    const get = jest
      .spyOn(client as any, 'get')
      .mockImplementation(async (_url: string, _label: string, params: any) => ({
        event: params.event,
      }));

    for (let index = 0; index < 250; index += 1) {
      await client.getMatchSummary('league', `event-${index}`);
    }

    // Touch the oldest entry so it becomes the most recently used.
    await client.getMatchSummary('league', 'event-0');
    await client.getMatchSummary('league', 'event-250');

    const cache = (client as any).summaryCache as Map<string, unknown>;
    expect(cache.size).toBe(250);
    expect(cache.has('league:event-0')).toBe(true);
    expect(cache.has('league:event-1')).toBe(false);
    expect(get).toHaveBeenCalledTimes(251);

    await client.getMatchSummary('league', 'event-0');
    expect(get).toHaveBeenCalledTimes(251);
  });
});
