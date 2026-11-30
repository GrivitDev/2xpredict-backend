import {
  getGrivitCheckpointAt,
  getGrivitCheckpointSchedule,
  ODDS_CONFIG,
} from './odds.config';

describe('Grivit T-80 checkpoint schedule Stage 13 integration', () => {
  const kickoffAt = new Date('2027-02-10T20:00:00.000Z');

  it('keeps the configured checkpoint exactly 80 hours before kickoff', () => {
    expect(ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff).toBe(80);
    expect(getGrivitCheckpointAt(kickoffAt)?.toISOString()).toBe(
      '2027-02-07T12:00:00.000Z',
    );
  });

  it('parks a future T-80 job at the exact checkpoint instead of pricing immediately', () => {
    const now = new Date('2027-02-07T00:00:00.000Z');
    expect(getGrivitCheckpointSchedule(kickoffAt, now)?.toISOString()).toBe(
      '2027-02-07T12:00:00.000Z',
    );
  });

  it('runs a missed T-80 checkpoint immediately, but still before kickoff', () => {
    const now = new Date('2027-02-07T14:00:00.000Z');
    expect(getGrivitCheckpointSchedule(kickoffAt, now)?.toISOString()).toBe(
      now.toISOString(),
    );
  });
});


