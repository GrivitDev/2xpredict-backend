import {
  AdminMonitorSnapshotCache,
  DEFAULT_ADMIN_MONITOR_SNAPSHOT_TTL_MS,
  MAX_ADMIN_MONITOR_SNAPSHOT_TTL_MS,
  MIN_ADMIN_MONITOR_SNAPSHOT_TTL_MS,
  resolveAdminMonitorSnapshotTtlMs,
} from './admin-monitor-snapshot-cache.util';

describe('AdminMonitorSnapshotCache', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the same snapshot while it remains inside the TTL', async () => {
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const cache = new AdminMonitorSnapshotCache<{ value: number }>(10_000);
    const refresh = jest.fn().mockResolvedValue({ value: 1 });

    const first = await cache.getOrRefresh(refresh);
    now += 9_999;
    const second = await cache.getOrRefresh(refresh);

    expect(second).toBe(first);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent refreshes into one operation', async () => {
    const cache = new AdminMonitorSnapshotCache<string>(10_000);
    let resolveRefresh!: (value: string) => void;
    const refresh = jest.fn(() => new Promise<string>((resolve) => { resolveRefresh = resolve; }));

    const first = cache.getOrRefresh(refresh);
    const second = cache.getOrRefresh(refresh);
    expect(refresh).toHaveBeenCalledTimes(0); // Refresh is deferred into one microtask.
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);

    resolveRefresh('shared');
    await expect(Promise.all([first, second])).resolves.toEqual(['shared', 'shared']);
  });

  it('bypasses a fresh cache when forceRefresh is requested', async () => {
    const cache = new AdminMonitorSnapshotCache<number>(10_000);
    const refresh = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    await expect(cache.getOrRefresh(refresh)).resolves.toBe(1);
    await expect(cache.getOrRefresh(refresh, true)).resolves.toBe(2);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed refresh and permits a later retry', async () => {
    const cache = new AdminMonitorSnapshotCache<number>(10_000);
    const refresh = jest.fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce(7);

    await expect(cache.getOrRefresh(refresh)).rejects.toThrow('temporary failure');
    await expect(cache.getOrRefresh(refresh)).resolves.toBe(7);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('clamps TTL configuration to safe bounds', () => {
    expect(resolveAdminMonitorSnapshotTtlMs(undefined)).toBe(DEFAULT_ADMIN_MONITOR_SNAPSHOT_TTL_MS);
    expect(resolveAdminMonitorSnapshotTtlMs('1')).toBe(MIN_ADMIN_MONITOR_SNAPSHOT_TTL_MS);
    expect(resolveAdminMonitorSnapshotTtlMs('999999')).toBe(MAX_ADMIN_MONITOR_SNAPSHOT_TTL_MS);
    expect(resolveAdminMonitorSnapshotTtlMs('invalid')).toBe(DEFAULT_ADMIN_MONITOR_SNAPSHOT_TTL_MS);
  });
});
