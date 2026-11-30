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

describe('SportsDomainReadService canonical match context reads', () => {
  it('assembles a match context using league and fixture-snapshot team identities', async () => {
    const fixture = {
      id: 'fixture:1', espnEventId: 'event-1', competitionId: 'league:eng.1',
      seasonId: 'season:2026', kickoffAt: new Date(),
      competitors: [
        { teamId: 'team:home', homeAway: 'HOME', teamIdentity: { name: 'Home FC' } },
        { teamId: 'team:away', homeAway: 'AWAY', teamIdentity: { name: 'Away FC' } },
      ],
    };
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.getFixturesByIdentifiers = jest.fn().mockResolvedValue([fixture]);
    service.leagueModel = { find: jest.fn().mockReturnValue(query([{
      id: 'league:eng.1', name: 'Premier League', seasons: [{ id: 'season:2026', year: 2026 }],
    }])) };
    service.getTeamsByIdentifiers = jest.fn().mockResolvedValue([
      { id: 'team:home', name: 'Home FC' }, { id: 'team:away', name: 'Away FC' },
    ]);

    const [context] = await service.getFixtureContexts(['fixture:1']);
    expect(context).toMatchObject({
      fixture: { id: 'fixture:1' },
      competition: { id: 'league:eng.1', name: 'Premier League' },
      season: { id: 'season:2026', competitionId: 'league:eng.1' },
      homeTeam: { id: 'team:home', name: 'Home FC' },
      awayTeam: { id: 'team:away', name: 'Away FC' },
    });
  });
});


