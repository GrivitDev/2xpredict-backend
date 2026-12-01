import { BadRequestException } from '@nestjs/common';
import { resolveSubscriptionDurationDays } from './subscription-duration.util';

describe('resolveSubscriptionDurationDays', () => {
  it('keeps paid payment terms fixed at 30 days', () => {
    expect(
      resolveSubscriptionDurationDays({
        sourceReference: 'payment:65f000000000000000000001',
        requestedDurationDays: 90,
      }),
    ).toBe(30);
  });

  it('keeps unreferenced paid subscription terms fixed at 30 days', () => {
    expect(resolveSubscriptionDurationDays({ requestedDurationDays: 14 })).toBe(30);
  });

  it('honours the configured duration for a promo subscription reward', () => {
    expect(
      resolveSubscriptionDurationDays({
        sourceReference: 'PROMO_REWARD:65f000000000000000000002',
        requestedDurationDays: 14,
      }),
    ).toBe(14);
  });

  it('defaults a missing legacy promo duration to 30 days', () => {
    expect(
      resolveSubscriptionDurationDays({
        sourceReference: 'PROMO_REWARD:65f000000000000000000003',
      }),
    ).toBe(30);
  });

  it.each([0, -1, 1.5, 366, Number.NaN])(
    'rejects invalid promo reward duration %s',
    (requestedDurationDays) => {
      expect(() =>
        resolveSubscriptionDurationDays({
          sourceReference: 'PROMO_REWARD:65f000000000000000000004',
          requestedDurationDays,
        }),
      ).toThrow(BadRequestException);
    },
  );
});
