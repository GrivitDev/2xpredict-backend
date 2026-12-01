import { SportsCanonicalLaneProcessorService } from './sports-canonical-lane-processor.service';

describe('SportsCanonicalLaneProcessorService recurring league refresh', () => {
  it('refreshes league details without re-fetching the full season catalogue', async () => {
    const currentSeason = {
      year: 2026,
      startDate: '2026-08-01T00:00:00.000Z',
      endDate: '2027-05-31T00:00:00.000Z',
    };
    const updateOne = jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ acknowledged: true }) });
    const service = Object.create(SportsCanonicalLaneProcessorService.prototype) as any;
    service.espn = {
      getLeagueDetails: jest.fn().mockResolvedValue({ season: currentSeason }),
      getLeagueSeasons: jest.fn(),
    };
    service.normalizer = {
      normalizeCompetition: jest.fn().mockReturnValue({
        id: 'league:eng.1',
        espnId: 'eng.1',
        slug: 'eng.1',
        name: 'Premier League',
        displayName: 'Premier League',
        type: 'LEAGUE',
        region: 'EUROPE',
        currentSeasonYear: 2026,
        rawPayload: { season: currentSeason },
        source: { provider: 'ESPN' },
      }),
      readSeasonYear: jest.fn().mockReturnValue(2026),
      normalizeSeason: jest.fn().mockReturnValue({
        id: 'season:eng.1:2026',
        espnId: '2026',
        year: 2026,
        displayName: '2026',
        startDate: new Date(currentSeason.startDate),
        endDate: new Date(currentSeason.endDate),
        isCurrent: true,
        rawPayload: currentSeason,
      }),
    };
    service.leagueModel = {
      findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }) }),
      updateOne,
    };

    const result = await service.collectLeagueDetails({ scope: { leagueId: 'eng.1' } });

    expect(service.espn.getLeagueDetails).toHaveBeenCalledTimes(1);
    expect(service.espn.getLeagueSeasons).not.toHaveBeenCalled();
    expect(updateOne).toHaveBeenCalledTimes(1);
    expect(updateOne.mock.calls[0][1].$set.seasons).toHaveLength(1);
    expect(updateOne.mock.calls[0][1].$set.seasons[0]).toMatchObject({ year: 2026, isCurrent: true });
    expect(result).toMatchObject({ leagueId: 'eng.1', seasonCount: 1, isActive: true });
  });
});
