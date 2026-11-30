import { SportsDomainReadService } from './sports-domain-read.service';

describe('SportsDomainReadService fixture-snapshot team identity', () => {
  it('returns team presentation data from the fixture competitor snapshot', async () => {
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([{
        competitionId: 'league:ita.1',
        competitors: [{
          teamId: 'team:114',
          espnCompetitorId: '114',
          teamIdentity: {
            id: 'team:114', espnId: '114', name: 'Napoli', displayName: 'SSC Napoli',
            shortName: 'Napoli', abbreviation: 'NAP', logo: 'https://img.test/napoli.png',
            country: 'Italy', location: 'Naples',
          },
        }],
      }]),
    };
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.fixtureModel = { find: jest.fn().mockReturnValue(query) };

    const team = await service.getTeam('team:114');
    expect(team).toMatchObject({
      id: 'team:114', name: 'Napoli', displayName: 'SSC Napoli',
      logo: 'https://img.test/napoli.png', country: 'Italy',
      identitySource: 'FIXTURE_SNAPSHOT',
    });
    expect(JSON.stringify(team)).not.toContain('rawPayload');
  });
});


