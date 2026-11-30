import { BetLabTicketSchema } from './bet-lab-ticket.schema';

describe('BetLabTicketSchema Stage 11 index coverage', () => {
  it('indexes active tickets containing a fixture leg', () => {
    const index = BetLabTicketSchema.indexes().find(
      ([, options]) => options?.name === 'idx_bet_lab_ticket_leg_event_status',
    );

    expect(index?.[0]).toEqual({
      'legs.eventId': 1,
      status: 1,
    });
  });
});

