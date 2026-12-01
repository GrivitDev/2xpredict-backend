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

describe('SportsDomainReadService canonical batch reads', () => {
  it('loads fixtures by canonical fixture ID or ESPN event ID in one query', async () => {
    const q = query([]);
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.fixtureModel = { find: jest.fn().mockReturnValue(q) };

    await service.getFixturesByIdentifiers(['fixture-1', 'fixture-1', ' event-1 ', '']);
    expect(service.fixtureModel.find).toHaveBeenCalledWith({
      $or: [{ id: { $in: ['fixture-1', 'event-1'] } }, { espnEventId: { $in: ['fixture-1', 'event-1'] } }],
    });
    expect(q.select).toHaveBeenCalledWith('-_id -rawPayload -competitors.rawPayload');
    expect(q.exec).toHaveBeenCalledTimes(1);
  });

  it('resolves team identities from embedded fixture snapshots', async () => {
    const q = query([{
      competitionId: 'league:eng.1',
      competitors: [{
        teamId: 'team:1', espnCompetitorId: '1',
        teamIdentity: { id: 'team:1', name: 'Arsenal', logo: 'https://img.test/arsenal.png' },
      }],
    }]);
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.fixtureModel = { find: jest.fn().mockReturnValue(q) };

    const teams = await service.getTeamsByIdentifiers(['team:1']);
    expect(teams).toHaveLength(1);
    expect(teams[0]).toMatchObject({
      id: 'team:1', name: 'Arsenal', logo: 'https://img.test/arsenal.png',
      leagueIds: ['league:eng.1'], identitySource: 'FIXTURE_SNAPSHOT',
    });
  });

  it('loads only competition IDs and regions for prediction queue prioritisation', async () => {
    const q = query([{ id: 'league:eng.1', region: 'EUROPE' }]);
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.leagueModel = { find: jest.fn().mockReturnValue(q) };

    const rows = await service.getCompetitionRegionsByIdentifiers([
      ' league:eng.1 ', 'league:eng.1', '',
    ]);

    expect(service.leagueModel.find).toHaveBeenCalledWith({
      $or: [
        { id: { $in: ['league:eng.1'] } },
        { espnId: { $in: ['league:eng.1'] } },
        { slug: { $in: ['league:eng.1'] } },
      ],
    });
    expect(q.select).toHaveBeenCalledWith('id region');
    expect(rows).toEqual([{ id: 'league:eng.1', region: 'EUROPE' }]);
  });

  it('resolves competitions from the canonical league collection', async () => {
    const q = query([{ id: 'league:eng.1', espnId: 'eng.1', slug: 'eng.1', name: 'Premier League', seasons: [] }]);
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.leagueModel = { find: jest.fn().mockReturnValue(q) };

    const rows = await service.getCompetitionsByIdentifiers(['league:eng.1', 'eng.1']);
    expect(service.leagueModel.find).toHaveBeenCalledWith({
      $or: [
        { id: { $in: ['league:eng.1', 'eng.1'] } },
        { espnId: { $in: ['league:eng.1', 'eng.1'] } },
        { slug: { $in: ['league:eng.1', 'eng.1'] } },
      ],
    });
    expect(rows[0].name).toBe('Premier League');
  });
});



