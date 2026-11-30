import { BetLabLegStatus } from '../enums/bet-lab-leg-status.enum';
import { BetLabTicketStatus } from '../enums/bet-lab-ticket-status.enum';
import { calculateBetLabTicketPayout } from './bet-lab-settlement-payout.util';

describe('calculateBetLabTicketPayout', () => {
  it('uses persisted decimal odds and applies one relationship adjustment to a fully-won group', () => {
    const payout = calculateBetLabTicketPayout(100, [
      { eventId: 'fixture-1', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH', fixturePricingAdjustment: 0.9 },
      { eventId: 'fixture-1', status: BetLabLegStatus.WON, decimalOdds: 3, fixturePricingGroup: 'MATCH' },
    ]);
    expect(payout).toEqual({ grossReturn: 540, partialOutcomes: 0, status: BetLabTicketStatus.WON });
  });

  it('keeps correlated pricing adjustments isolated by fixture', () => {
    const payout = calculateBetLabTicketPayout(100, [
      { eventId: 'fixture-1', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH', fixturePricingAdjustment: 0.9 },
      { eventId: 'fixture-1', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH' },
      { eventId: 'fixture-2', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH', fixturePricingAdjustment: 0.8 },
      { eventId: 'fixture-2', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH' },
    ]);
    expect(payout).toMatchObject({ grossReturn: 1152, status: BetLabTicketStatus.WON });
  });

  it('does not apply a correlated adjustment when any leg in the group is voided or pushed', () => {
    const payout = calculateBetLabTicketPayout(100, [
      { eventId: 'fixture-1', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH', fixturePricingAdjustment: 0.8 },
      { eventId: 'fixture-1', status: BetLabLegStatus.VOID, decimalOdds: 3, fixturePricingGroup: 'MATCH' },
    ]);
    expect(payout).toEqual({ grossReturn: 200, partialOutcomes: 0, status: BetLabTicketStatus.WON });
  });

  it('returns the stake for all-void and all-push tickets with the appropriate status', () => {
    const allVoid = calculateBetLabTicketPayout(100, [
      { status: BetLabLegStatus.VOID, decimalOdds: 2 },
      { status: BetLabLegStatus.VOID, decimalOdds: 3 },
    ]);
    expect(allVoid).toMatchObject({ grossReturn: 100, status: BetLabTicketStatus.VOID });

    const allPush = calculateBetLabTicketPayout(100, [
      { status: BetLabLegStatus.PUSH, decimalOdds: 2 },
      { status: BetLabLegStatus.PUSH, decimalOdds: 3 },
    ]);
    expect(allPush).toMatchObject({ grossReturn: 100, status: BetLabTicketStatus.PUSH });
  });

  it('calculates half-win and half-loss returns from the ticket odds', () => {
    const halfWon = calculateBetLabTicketPayout(100, [
      { status: BetLabLegStatus.HALF_WON, decimalOdds: 3 },
    ]);
    expect(halfWon).toMatchObject({ grossReturn: 200, partialOutcomes: 1, status: BetLabTicketStatus.PARTIALLY_WON });

    const halfLost = calculateBetLabTicketPayout(100, [
      { status: BetLabLegStatus.HALF_LOST, decimalOdds: 4 },
    ]);
    expect(halfLost).toMatchObject({ grossReturn: 50, partialOutcomes: 1, status: BetLabTicketStatus.PARTIALLY_LOST });
  });

  it('returns zero when any accumulator leg loses', () => {
    const payout = calculateBetLabTicketPayout(100, [
      { status: BetLabLegStatus.WON, decimalOdds: 2 },
      { status: BetLabLegStatus.LOST, decimalOdds: 3 },
    ]);
    expect(payout).toMatchObject({ grossReturn: 0, status: BetLabTicketStatus.LOST });
  });

  it('fails closed for incomplete or invalid immutable payout inputs', () => {
    expect(() => calculateBetLabTicketPayout(100, [
      { status: BetLabLegStatus.WON, decimalOdds: 0 },
    ])).toThrow();

    expect(() => calculateBetLabTicketPayout(100, [
      { status: BetLabLegStatus.OPEN, decimalOdds: 2 },
    ])).toThrow();

    expect(() => calculateBetLabTicketPayout(100, [
      { eventId: 'fixture-1', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH', fixturePricingAdjustment: 0 },
      { eventId: 'fixture-1', status: BetLabLegStatus.WON, decimalOdds: 2, fixturePricingGroup: 'MATCH' },
    ])).toThrow();
  });
});

