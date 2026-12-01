import { SPORTS_COLLECTION_LANES_CONFIG } from '../config/sports-collection-lanes.config';
import { SportsCollectionLaneSchedulerService } from './sports-collection-lane-scheduler.service';

describe('SportsCollectionLaneSchedulerService collection schedule', () => {
  it('queries only explicit active match states within the bounded kickoff window', async () => {
    const now = new Date('2026-11-29T12:00:00.000Z');
    const find = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    });
    const service = Object.create(SportsCollectionLaneSchedulerService.prototype) as any;
    service.fixtureModel = { find };
    service.getLeagueSlugMap = jest.fn().mockResolvedValue(new Map([['competition:1', 'eng.1']]));

    await service.scheduleLiveScoreboardWork(now);

    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith({
      competitionId: { $in: ['competition:1'] },
      kickoffAt: {
        $gte: new Date(now.getTime() - SPORTS_COLLECTION_LANES_CONFIG.liveActiveWindowMs),
        $lte: now,
      },
      'status.isFinal': { $ne: true },
      'status.state': { $in: ['LIVE', 'HALFTIME', 'EXTRA_TIME', 'PENALTIES'] },
    });
    expect(SPORTS_COLLECTION_LANES_CONFIG.liveActiveWindowMs).toBe(8 * 60 * 60_000);
    expect(SPORTS_COLLECTION_LANES_CONFIG.postMatchDelayMs).toBe(0);
  });

  it('uses a seven-day daily-scoreboard horizon and a four-day Summary horizon', () => {
    expect(SPORTS_COLLECTION_LANES_CONFIG.fixtureDiscoveryLeadMs).toBe(7 * 24 * 60 * 60_000);
    expect(SPORTS_COLLECTION_LANES_CONFIG.preMatchLeadMs).toBe(4 * 24 * 60 * 60_000);
    expect(SPORTS_COLLECTION_LANES_CONFIG.preMatchRecoveryIntervalMs).toBe(5 * 60_000);
    expect(SPORTS_COLLECTION_LANES_CONFIG.postMatchRecoveryIntervalMs).toBe(10 * 60_000);
    expect(SPORTS_COLLECTION_LANES_CONFIG.postMatchRecoveryLookbackMs).toBe(48 * 60 * 60_000);
    expect(SPORTS_COLLECTION_LANES_CONFIG.postMatchDelayMs).toBe(0);
  });

  it('queues one daily scoreboard request per league and date, regardless of fixture count', async () => {
    const now = new Date('2026-11-30T12:00:00.000Z');
    const sevenMatchDate = '2026-12-01';
    const twentyMatchDate = '2026-12-02';
    const fixtures = [
      ...Array.from({ length: 7 }, (_, index) => ({
        competitionId: 'competition:one',
        kickoffAt: new Date(`${sevenMatchDate}T15:${String(index).padStart(2, '0')}:00.000Z`),
      })),
      ...Array.from({ length: 20 }, (_, index) => ({
        competitionId: 'competition:one',
        kickoffAt: new Date(`${twentyMatchDate}T15:${String(index).padStart(2, '0')}:00.000Z`),
      })),
    ];
    const iterable = {
      async *[Symbol.asyncIterator]() {
        for (const fixture of fixtures) yield fixture;
      },
    };
    const cursor = jest.fn().mockReturnValue(iterable);
    const lean = jest.fn().mockReturnValue({ cursor });
    const sort = jest.fn().mockReturnValue({ lean });
    const select = jest.fn().mockReturnValue({ sort });
    const find = jest.fn().mockReturnValue({ select });
    const enqueue = jest.fn().mockResolvedValue(true);
    const service = Object.create(SportsCollectionLaneSchedulerService.prototype) as any;
    service.fixtureModel = { find };
    service.getLeagueSlugMap = jest.fn().mockResolvedValue(new Map([['competition:one', 'fifa.w.champions_cup']]));
    service.queue = {
      enqueue,
      jobKey: jest.fn((parts: Array<string | number | undefined | null>) => parts.join('|')),
    };

    await service.scheduleFixtureDateRefreshWork(now);

    expect(find).toHaveBeenCalledWith({
      competitionId: { $in: ['competition:one'] },
      kickoffAt: {
        $gte: now,
        $lte: new Date(now.getTime() + SPORTS_COLLECTION_LANES_CONFIG.fixtureDiscoveryLeadMs),
      },
      'status.isFinal': { $ne: true },
      'status.state': { $nin: ['COMPLETED', 'POSTPONED', 'CANCELLED', 'ABANDONED'] },
    });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls.map(([job]: any[]) => job.scope.calendarDate).sort()).toEqual([
      sevenMatchDate,
      twentyMatchDate,
    ]);
    expect(enqueue.mock.calls.every(([job]: any[]) => job.scope.leagueId === 'fifa.w.champions_cup')).toBe(true);
  });

});




describe('SportsCollectionLaneSchedulerService daily discovery guard', () => {
  it('runs the seven-day fixture-date discovery scan only once per UTC day', async () => {
    const now = new Date();
    const service = Object.create(SportsCollectionLaneSchedulerService.prototype) as any;
    service.stopped = false;
    service.ticking = false;
    service.lastLeagueDiscoveryBucket = Math.floor(now.getTime() / SPORTS_COLLECTION_LANES_CONFIG.leagueDiscoveryIntervalMs);
    service.lastPreMatchScanBucket = Math.floor(now.getTime() / SPORTS_COLLECTION_LANES_CONFIG.preMatchRecoveryIntervalMs);
    service.lastPostMatchScanBucket = Math.floor(now.getTime() / SPORTS_COLLECTION_LANES_CONFIG.postMatchRecoveryIntervalMs);
    service.lastRetentionBucket = Math.floor(now.getTime() / SPORTS_COLLECTION_LANES_CONFIG.retentionCleanupIntervalMs);
    service.lastFixtureDateRefreshDay = undefined;
    service.lastLiveScheduleBucket = -1;
    service.bootstrapIsReady = jest.fn().mockResolvedValue(true);
    service.scheduleFixtureDateRefreshWork = jest.fn().mockResolvedValue(undefined);
    service.scheduleLiveScoreboardWork = jest.fn().mockResolvedValue(undefined);
    service.scheduleYoutubeRetries = jest.fn().mockResolvedValue(undefined);
    const previousEnabled = process.env.SPORTS_CANONICAL_LANES_ENABLED;
    process.env.SPORTS_CANONICAL_LANES_ENABLED = 'true';

    try {
      await service.tick();
      await service.tick();
      expect(service.scheduleFixtureDateRefreshWork).toHaveBeenCalledTimes(1);
      expect(service.scheduleLiveScoreboardWork).toHaveBeenCalledTimes(1);
    } finally {
      if (previousEnabled === undefined) delete process.env.SPORTS_CANONICAL_LANES_ENABLED;
      else process.env.SPORTS_CANONICAL_LANES_ENABLED = previousEnabled;
    }
  });
});
