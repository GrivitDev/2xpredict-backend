import { SportsDomainReadService } from './sports-domain-read.service';

const queryReturning = (value: unknown) => ({
  lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(value) }),
});

describe('SportsDomainReadService Odds market contracts', () => {
  it('returns venue-specific scoring when the consumer requests HOME or AWAY', async () => {
    const service = Object.create(SportsDomainReadService.prototype) as any;
    const scoring = {
      teamId: 'team:1', competitionId: 'league:1', seasonId: 'season:2026',
      fixturesPlayed: 10, goalsFor: 18, goalsAgainst: 12,
      averageGoalsFor: 1.8, averageGoalsAgainst: 1.2,
    };
    service.teamScoringModel = { findOne: jest.fn().mockReturnValue(queryReturning(scoring)) };
    service.homeAwayModel = { findOne: jest.fn().mockReturnValue(queryReturning({
      home: { played: 6, goalsFor: 14, goalsAgainst: 5 },
      away: { played: 4, goalsFor: 4, goalsAgainst: 7 },
    })) };

    const home = await service.getTeamScoringRecord('team:1', 'league:1', 'season:2026', 'HOME');
    const away = await service.getTeamScoringRecord('team:1', 'league:1', 'season:2026', 'AWAY');

    expect(home).toMatchObject({ scope: 'HOME', fixturesPlayed: 6, averageGoalsFor: 14 / 6, averageGoalsAgainst: 5 / 6 });
    expect(away).toMatchObject({ scope: 'AWAY', fixturesPlayed: 4, averageGoalsFor: 1, averageGoalsAgainst: 1.75 });
  });

  it('uses the competition-scoped H2H record requested by Odds', async () => {
    const service = Object.create(SportsDomainReadService.prototype) as any;
    const findOne = jest.fn().mockReturnValue(queryReturning({ id: 'h2h:competition:league:1:team:1:team:2' }));
    service.headToHeadModel = { findOne };

    await service.getHeadToHead('team:2', 'team:1', 'league:1');

    expect(findOne).toHaveBeenCalledWith({ id: 'h2h:competition:league:1:team:1:team:2' });
  });
});

