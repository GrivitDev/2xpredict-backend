import { BET_LAB_CONFIG } from '../config/bet-lab.config';
import { BetLabLegStatus } from '../enums/bet-lab-leg-status.enum';
import { BetLabTicketStatus } from '../enums/bet-lab-ticket-status.enum';

export type BetLabFinalTicketStatus =
  | BetLabTicketStatus.WON
  | BetLabTicketStatus.LOST
  | BetLabTicketStatus.VOID
  | BetLabTicketStatus.PUSH
  | BetLabTicketStatus.PARTIALLY_WON
  | BetLabTicketStatus.PARTIALLY_LOST;

export interface BetLabSettlementPayoutLeg {
  eventId?: unknown;
  status: unknown;
  decimalOdds?: unknown;
  fixturePricingGroup?: unknown;
  fixturePricingAdjustment?: unknown;
}

export interface BetLabTicketPayout {
  grossReturn: number;
  partialOutcomes: number;
  status: BetLabFinalTicketStatus;
}

const SETTLED_LEG_STATUSES = new Set<string>([
  BetLabLegStatus.WON,
  BetLabLegStatus.LOST,
  BetLabLegStatus.VOID,
  BetLabLegStatus.PUSH,
  BetLabLegStatus.HALF_WON,
  BetLabLegStatus.HALF_LOST,
]);

const CORRELATED_GROUPS = new Set(['MATCH', 'SCORE', 'SHOTS']);

/**
 * Recomputes the final ticket return exclusively from the odds and relationship
 * adjustments already persisted on the ticket. It never reads current Odds prices,
 * calls a provider, or recalculates a market.
 */
export function calculateBetLabTicketPayout(
  stakeValue: unknown,
  legs: BetLabSettlementPayoutLeg[],
): BetLabTicketPayout {
  const stake = Number(stakeValue);
  if (!Number.isSafeInteger(stake) || stake < BET_LAB_CONFIG.virtualPoints.minimumStake) {
    throw new Error('Ticket stake is not a valid positive whole-number virtual-point amount.');
  }
  if (!Array.isArray(legs) || legs.length === 0) {
    throw new Error('A settled ticket must contain at least one immutable priced leg.');
  }

  let multiplier = 1;
  let partialOutcomes = 0;
  let hasLostLeg = false;
  const groupSnapshots = new Map<string, {
    count: number;
    allWon: boolean;
    adjustment?: number;
  }>();

  for (const leg of legs) {
    const status = String(leg.status ?? '').trim().toUpperCase();
    if (!SETTLED_LEG_STATUSES.has(status)) {
      throw new Error(`Ticket contains an unsupported or unresolved settlement leg status: ${status || 'EMPTY'}.`);
    }

    const odds = Number(leg.decimalOdds);
    if (
      !Number.isFinite(odds) ||
      odds < BET_LAB_CONFIG.odds.minimumDecimalOdds ||
      odds > BET_LAB_CONFIG.odds.maximumDecimalOdds
    ) {
      throw new Error('A ticket leg is missing a valid immutable decimal-odds snapshot.');
    }

    switch (status) {
      case BetLabLegStatus.WON:
        multiplier *= odds;
        break;
      case BetLabLegStatus.LOST:
        hasLostLeg = true;
        break;
      case BetLabLegStatus.VOID:
      case BetLabLegStatus.PUSH:
        // A void or push leg returns at its original stake multiplier.
        break;
      case BetLabLegStatus.HALF_WON:
        multiplier *= (odds + 1) / 2;
        partialOutcomes += 1;
        break;
      case BetLabLegStatus.HALF_LOST:
        multiplier *= 0.5;
        partialOutcomes += 1;
        break;
      default:
        // The status set above makes this unreachable; retain a fail-closed guard.
        throw new Error(`Unsupported settlement leg status: ${status}.`);
    }

    const group = String(leg.fixturePricingGroup ?? '').trim().toUpperCase();
    if (group && CORRELATED_GROUPS.has(group)) {
      const eventId = String(leg.eventId ?? '').trim();
      if (!eventId) {
        throw new Error('A correlated ticket leg is missing its fixture identity.');
      }
      const key = `${eventId}:${group}`;
      const entry = groupSnapshots.get(key) ?? { count: 0, allWon: true };
      entry.count += 1;
      entry.allWon = entry.allWon && status === BetLabLegStatus.WON;

      if (leg.fixturePricingAdjustment !== undefined && leg.fixturePricingAdjustment !== null && leg.fixturePricingAdjustment !== '') {
        const adjustment = Number(leg.fixturePricingAdjustment);
        if (!Number.isFinite(adjustment) || adjustment <= 0) {
          throw new Error('A correlated fixture pricing adjustment is invalid.');
        }
        if (
          entry.adjustment !== undefined &&
          Math.abs(entry.adjustment - adjustment) > 1e-8
        ) {
          throw new Error('Conflicting correlated fixture pricing adjustments were stored on the ticket.');
        }
        entry.adjustment = adjustment;
      }
      groupSnapshots.set(key, entry);
    }

    if (!Number.isFinite(multiplier) || multiplier < 0) {
      throw new Error('The ticket payout multiplier is outside the valid numeric range.');
    }
  }

  let grossReturn = 0;
  if (!hasLostLeg) {
    for (const entry of groupSnapshots.values()) {
      // Relationship reduction is applied once, and only if every leg in that
      // correlated group fully wins. A push/void/half-result restores standalone
      // quoted prices for that group.
      if (entry.count > 1 && entry.allWon && entry.adjustment !== undefined) {
        multiplier *= entry.adjustment;
        if (!Number.isFinite(multiplier) || multiplier < 0) {
          throw new Error('The correlated ticket payout multiplier is invalid.');
        }
      }
    }
    grossReturn = Math.round(stake * multiplier);
  }

  if (!Number.isSafeInteger(grossReturn) || grossReturn < 0 || grossReturn > BET_LAB_CONFIG.virtualPoints.maximumPotentialReturn) {
    throw new Error('The calculated ticket return exceeds the configured virtual-point limit.');
  }

  const statuses = legs.map((leg) => String(leg.status ?? '').trim().toUpperCase());
  let status: BetLabFinalTicketStatus;
  if (statuses.every((item) => item === BetLabLegStatus.VOID)) {
    status = BetLabTicketStatus.VOID;
  } else if (statuses.every((item) => item === BetLabLegStatus.PUSH)) {
    status = BetLabTicketStatus.PUSH;
  } else if (grossReturn === 0) {
    status = BetLabTicketStatus.LOST;
  } else if (grossReturn < stake) {
    status = BetLabTicketStatus.PARTIALLY_LOST;
  } else if (grossReturn === stake) {
    status = BetLabTicketStatus.PUSH;
  } else if (statuses.some((item) => item === BetLabLegStatus.HALF_WON || item === BetLabLegStatus.HALF_LOST)) {
    status = BetLabTicketStatus.PARTIALLY_WON;
  } else {
    status = BetLabTicketStatus.WON;
  }

  return { grossReturn, partialOutcomes, status };
}

