import { BadRequestException } from '@nestjs/common';

const PAID_SUBSCRIPTION_DURATION_DAYS = 30;
const PROMO_REWARD_SOURCE_PREFIX = 'PROMO_REWARD:';
const MIN_PROMO_REWARD_DURATION_DAYS = 1;
const MAX_PROMO_REWARD_DURATION_DAYS = 365;

/**
 * Keeps paid subscription terms fixed at 30 days while preserving the
 * configurable duration contract for subscription rewards issued by Promos.
 */
export function resolveSubscriptionDurationDays(input: {
  sourceReference?: string;
  requestedDurationDays?: number;
}): number {
  const sourceReference = String(input.sourceReference ?? '').trim();
  if (!sourceReference.startsWith(PROMO_REWARD_SOURCE_PREFIX)) {
    return PAID_SUBSCRIPTION_DURATION_DAYS;
  }

  const requested = input.requestedDurationDays ?? PAID_SUBSCRIPTION_DURATION_DAYS;
  if (
    !Number.isInteger(requested) ||
    requested < MIN_PROMO_REWARD_DURATION_DAYS ||
    requested > MAX_PROMO_REWARD_DURATION_DAYS
  ) {
    throw new BadRequestException(
      `Promo subscription reward duration must be an integer between ${MIN_PROMO_REWARD_DURATION_DAYS} and ${MAX_PROMO_REWARD_DURATION_DAYS} days.`,
    );
  }

  return requested;
}
