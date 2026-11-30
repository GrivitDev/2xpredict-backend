import { SystemMonitorStorageService } from './system-monitor-storage.service';

describe('SystemMonitorStorageService Stage 12 workload guards', () => {
  function createService() {
    const service = Object.create(SystemMonitorStorageService.prototype) as any;
    service.cacheTtlMs = 300_000;
    service.persistenceIntervalMs = 1_800_000;
    service.cachedSnapshot = undefined;
    service.cacheExpiresAt = 0;
    service.lastPersistedAt = Date.now();
    service.storageStatsInFlight = undefined;
    service.persistenceInFlight = undefined;
    service.persistIfDue = jest.fn().mockResolvedValue(undefined);
    service.collectStorageStats = jest.fn().mockImplementation(async () => ({
      capturedAt: new Date(),
      databaseName: 'test',
      totals: { collections: 1, documents: 1, dataSizeBytes: 10, storageSizeBytes: 10, indexSizeBytes: 2, totalSizeBytes: 12 },
      collections: [],
    }));
    return service;
  }

  it('coalesces concurrent collection-wide storage scans', async () => {
    const service = createService();
    let resolveScan!: (value: any) => void;
    service.collectStorageStats.mockImplementation(() => new Promise((resolve: any) => { resolveScan = resolve; }));

    const first = service.getStorageStats();
    const second = service.getStorageStats();
    await Promise.resolve();
    expect(service.collectStorageStats).toHaveBeenCalledTimes(1);

    resolveScan({
      capturedAt: new Date(), databaseName: 'test',
      totals: { collections: 1, documents: 1, dataSizeBytes: 10, storageSizeBytes: 10, indexSizeBytes: 2, totalSizeBytes: 12 },
      collections: [],
    });
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(service.persistIfDue).toHaveBeenCalledTimes(1);
  });

  it('serves the cached storage snapshot without another collection scan', async () => {
    const service = createService();
    const first = await service.getStorageStats();
    const second = await service.getStorageStats();

    expect(second).toBe(first);
    expect(service.collectStorageStats).toHaveBeenCalledTimes(1);
  });

  it('does not leave a failed scan marked as in-flight', async () => {
    const service = createService();
    service.collectStorageStats
      .mockRejectedValueOnce(new Error('storage scan failed'))
      .mockResolvedValueOnce({ capturedAt: new Date(), databaseName: 'test', totals: {}, collections: [] });

    await expect(service.getStorageStats()).rejects.toThrow('storage scan failed');
    expect(service.storageStatsInFlight).toBeUndefined();
    await expect(service.getStorageStats()).resolves.toBeDefined();
    expect(service.collectStorageStats).toHaveBeenCalledTimes(2);
  });
});
