import { SettlementMonitorService } from './settlement-monitor.service';
import { AdminMonitorSnapshotCache } from '../../system-monitor/admin-monitor-snapshot-cache.util';

describe('SettlementMonitorService Stage 12 snapshot caching', () => {
  it('coalesces overview reads and force refreshes on request', async () => {
    const service = Object.create(SettlementMonitorService.prototype) as any;
    service.overviewCache = new AdminMonitorSnapshotCache<any>(30_000);
    service.systemMonitor = { reportMonitorSnapshot: jest.fn() };
    service.buildOverview = jest.fn()
      .mockResolvedValueOnce({ status: 'OK', marker: 1 })
      .mockResolvedValueOnce({ status: 'OK', marker: 2 });

    const first = await service.getOverview();
    const cached = await service.getOverview();
    const forced = await service.getOverview(true);

    expect(cached).toBe(first);
    expect(forced.marker).toBe(2);
    expect(service.buildOverview).toHaveBeenCalledTimes(2);
  });
});

