import { SystemMonitorController } from './system-monitor.controller';

describe('SystemMonitorController dashboard performance', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reuses the assembled dashboard snapshot during the short cache window', async () => {
    const systemSnapshot = { system: { status: 'ONLINE' }, modules: [] };
    const database = { status: 'HEALTHY' };
    const storage = { totals: { collections: 4 } };
    const systemMonitor = {
      getDashboard: jest.fn().mockResolvedValue(systemSnapshot),
    };
    const storageService = {
      getDatabaseHealth: jest.fn().mockResolvedValue(database),
      getStorageStats: jest.fn().mockResolvedValue(storage),
    };
    const controller = new SystemMonitorController(
      systemMonitor as any,
      storageService as any,
      {} as any,
      {} as any,
    );

    const first = await controller.getDashboard();
    const second = await controller.getDashboard();

    expect(second).toBe(first);
    expect(systemMonitor.getDashboard).toHaveBeenCalledTimes(1);
    expect(storageService.getDatabaseHealth).toHaveBeenCalledTimes(1);
    expect(storageService.getStorageStats).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed dashboard refresh', async () => {
    const systemMonitor = {
      getDashboard: jest.fn()
        .mockRejectedValueOnce(new Error('temporary monitor failure'))
        .mockResolvedValueOnce({ system: { status: 'ONLINE' } }),
    };
    const storageService = {
      getDatabaseHealth: jest.fn().mockResolvedValue({ status: 'HEALTHY' }),
      getStorageStats: jest.fn().mockResolvedValue({ totals: {} }),
    };
    const controller = new SystemMonitorController(
      systemMonitor as any,
      storageService as any,
      {} as any,
      {} as any,
    );

    await expect(controller.getDashboard()).rejects.toThrow('temporary monitor failure');
    await expect(controller.getDashboard()).resolves.toMatchObject({
      system: { status: 'ONLINE' },
    });
    expect(systemMonitor.getDashboard).toHaveBeenCalledTimes(2);
  });
});
