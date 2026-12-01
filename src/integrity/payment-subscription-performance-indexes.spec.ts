import { PaymentSchema } from '../payments/schemas/payment.schema';
import { SubscriptionSchema } from '../subscriptions/schemas/subscription.schema';

describe('payment and subscription performance indexes', () => {
  it('supports user payment history, active payment and admin queue queries', () => {
    const indexes = PaymentSchema.indexes().map(([keys]) => keys);

    expect(indexes).toContainEqual({ userId: 1, type: 1, createdAt: -1 });
    expect(indexes).toContainEqual({ userId: 1, status: 1, createdAt: -1 });
    expect(indexes).toContainEqual({ status: 1, type: 1, createdAt: -1 });
  });

  it('supports user and global subscription entitlement lookups', () => {
    const indexes = SubscriptionSchema.indexes().map(([keys]) => keys);

    expect(indexes).toContainEqual({
      userId: 1,
      isActive: 1,
      startDate: -1,
      expiryDate: 1,
    });
    expect(indexes).toContainEqual({
      isActive: 1,
      startDate: 1,
      expiryDate: 1,
    });
  });

  it('preserves unique payment references and subscription source references', () => {
    const paymentReference = PaymentSchema.indexes().find(
      ([keys]) => Object.keys(keys).length === 1 && 'reference' in keys,
    );
    const subscriptionReference = SubscriptionSchema.indexes().find(
      ([keys]) => Object.keys(keys).length === 1 && 'sourceReference' in keys,
    );

    expect(paymentReference?.[1]).toMatchObject({ unique: true });
    expect(subscriptionReference?.[1]).toMatchObject({
      unique: true,
      sparse: true,
    });
  });
});
