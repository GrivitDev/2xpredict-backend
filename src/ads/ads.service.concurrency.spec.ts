import { AdsService } from './ads.service';

describe('AdsService bounded linked-content concurrency', () => {
  it('limits active lookups and preserves the original result order', async () => {
    const service = Object.create(AdsService.prototype) as AdsService;
    let active = 0;
    let maximumActive = 0;

    const results = await (service as any).mapWithConcurrency(
      Array.from({ length: 25 }, (_, index) => index),
      4,
      async (value: number) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        return value * 2;
      },
    );

    expect(maximumActive).toBe(4);
    expect(results).toEqual(Array.from({ length: 25 }, (_, index) => index * 2));
  });

  it('returns an empty result without starting workers', async () => {
    const service = Object.create(AdsService.prototype) as AdsService;
    const mapper = jest.fn();

    await expect((service as any).mapWithConcurrency([], 4, mapper)).resolves.toEqual([]);
    expect(mapper).not.toHaveBeenCalled();
  });
});
