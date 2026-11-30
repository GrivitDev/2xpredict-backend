import {
  extractScoreboardEvents,
  isCompletedFixture,
  monthKeysBetween,
  sortedTeamPair,
} from './sports-canonical-bootstrap.utils';

describe('Sports canonical bootstrap helpers', () => {
  it('creates inclusive month keys across year boundaries', () => {
    expect(monthKeysBetween(new Date('2025-11-21'), new Date('2026-02-02')))
      .toEqual(['2025-11', '2025-12', '2026-01', '2026-02']);
  });

  it('generates every month for long seasons without a month-count cap', () => {
    expect(monthKeysBetween(new Date('2026-01-01'), new Date('2027-01-31'))).toHaveLength(13);
    expect(monthKeysBetween(new Date('2024-01-01'), new Date('2028-02-29'))).toHaveLength(50);
  });

  it('extracts only object events from ESPN scoreboard envelopes', () => {
    expect(extractScoreboardEvents({ events: [{ id: '1' }, null, 'bad'] }))
      .toEqual([{ id: '1' }]);
    expect(extractScoreboardEvents({ events: [] })).toEqual([]);
    expect(extractScoreboardEvents({ items: [{ id: '2' }] }))
      .toEqual([{ id: '2' }]);
    expect(extractScoreboardEvents({ scoreboard: { events: [{ id: '3' }] } }))
      .toEqual([{ id: '3' }]);
    expect(extractScoreboardEvents({ events: [], scoreboard: { events: [{ id: '4' }] } }))
      .toEqual([{ id: '4' }]);
  });

  it('normalizes team-pair ordering and rejects invalid pairs', () => {
    expect(sortedTeamPair('team:9', 'team:2')).toEqual(['team:2', 'team:9']);
    expect(() => sortedTeamPair('team:2', 'team:2')).toThrow();
  });

  it('recognizes ESPN final status without relying on kickoff time', () => {
    expect(isCompletedFixture({ status: { state: 'COMPLETED' } })).toBe(true);
    expect(isCompletedFixture({ status: { isFinal: true } })).toBe(true);
    expect(isCompletedFixture({ status: { state: 'LIVE', isFinal: false } })).toBe(false);
  });
});


