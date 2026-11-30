import { SportsDomainReadService } from './sports-domain-read.service';

describe('SportsDomainReadService historical Summary fact batch read', () => {
  it('loads only normalized period facts for a deduplicated bounded fixture batch', async () => {
    const rows = [{
      fixtureId: 'fixture-1',
      periodScores: [{ teamId: 'team-home', period: 1, score: 1 }],
    }];
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(rows),
    };
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.factsModel = { find: jest.fn().mockReturnValue(query) };

    await expect(service.getMatchFactsForFixtures([
      ' fixture-1 ', 'fixture-2', 'fixture-1', '',
    ])).resolves.toEqual(rows);

    expect(service.factsModel.find).toHaveBeenCalledWith({
      fixtureId: { $in: ['fixture-1', 'fixture-2'] },
    });
    expect(query.select).toHaveBeenCalledWith(
      'fixtureId periodScores sectionStatus revision normalizedAt',
    );
  });

  it('does not query MongoDB for an empty identifier list', async () => {
    const service = Object.create(SportsDomainReadService.prototype) as any;
    service.factsModel = { find: jest.fn() };

    await expect(service.getMatchFactsForFixtures(['', '  '])).resolves.toEqual([]);
    expect(service.factsModel.find).not.toHaveBeenCalled();
  });
});
