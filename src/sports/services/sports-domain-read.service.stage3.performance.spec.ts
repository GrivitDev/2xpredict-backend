import { SportsDomainReadService } from './sports-domain-read.service';

function query<T>(value: T) {
  return {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(value),
  };
}

const fixture = {
  id: 'fixture:stage3',
  espnEventId: 'stage3',
  competitionId: 'league:eng.1',
  kickoffAt: new Date('2026-11-22T15:00:00.000Z'),
  status: { state: 'COMPLETED', isFinal: true },
  competitors: [{ teamId: 'team:home', homeAway: 'HOME' }, { teamId: 'team:away', homeAway: 'AWAY' }],
};

describe('SportsDomainReadService canonical read performance', () => {
  it('excludes raw provider payloads from fixture list reads', async () => {
    const q = query([fixture]);
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.fixtureModel = { find: jest.fn().mockReturnValue(q) };

    await service.getFixtures({ limit: 10 });
    expect(q.select).toHaveBeenCalledWith('-_id -rawPayload -competitors.rawPayload');
  });

  it('excludes raw payloads from single and batch fixture reads', async () => {
    const single = query(fixture);
    const batch = query([fixture]);
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.fixtureModel = {
      findOne: jest.fn().mockReturnValue(single),
      find: jest.fn().mockReturnValue(batch),
    };

    await service.getFixture('stage3');
    await service.getFixturesByIdentifiers(['stage3']);
    expect(single.select).toHaveBeenCalledWith('-_id -rawPayload -competitors.rawPayload');
    expect(batch.select).toHaveBeenCalledWith('-_id -rawPayload -competitors.rawPayload');
  });

  it('returns no fabricated timeline or odds when those sources are not part of the canonical Sports model', async () => {
    const service = Object.create(SportsDomainReadService.prototype) as any;
    await expect(service.getMatchTimeline('fixture:stage3')).resolves.toEqual([]);
    await expect(service.getMatchOdds('fixture:stage3')).resolves.toBeNull();
    await expect(service.getMatchOddsHistory('fixture:stage3')).resolves.toEqual([]);
  });
});


