import { OddsApiClient } from './odds-api.client';

describe('OddsApiClient response cache', () => {
  it('coalesces cache reuse and keeps the least recently used entries bounded', async () => {
    const client = new OddsApiClient({} as any);
    jest.spyOn(client as any, 'getApiKey').mockReturnValue('test-key');
    const request = jest
      .spyOn(client as any, 'request')
      .mockResolvedValue([]);

    for (let index = 0; index < 64; index += 1) {
      await client.getSportOdds(`sport-${index}`);
    }

    // Touch the oldest entry so it is not the next one evicted.
    await client.getSportOdds('sport-0');
    await client.getSportOdds('sport-64');

    const cache = (client as any).cache as Map<string, unknown>;
    expect(cache.size).toBe(64);
    expect(cache.has('sport-0|us|h2h|decimal|iso')).toBe(true);
    expect(cache.has('sport-1|us|h2h|decimal|iso')).toBe(false);
    expect(request).toHaveBeenCalledTimes(65);

    await client.getSportOdds('sport-0');
    expect(request).toHaveBeenCalledTimes(65);
  });
});
