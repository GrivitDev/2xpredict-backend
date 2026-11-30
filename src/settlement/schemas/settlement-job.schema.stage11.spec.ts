import { SettlementJobSchema } from './settlement-job.schema';

describe('SettlementJobSchema Stage 11 index coverage', () => {
  it('indexes the latest active job for a fixture', () => {
    const index = SettlementJobSchema.indexes().find(
      ([, options]) => options?.name === 'idx_settlement_event_active_latest',
    );

    expect(index?.[0]).toEqual({
      eventId: 1,
      status: 1,
      updatedAt: -1,
    });
  });
});

