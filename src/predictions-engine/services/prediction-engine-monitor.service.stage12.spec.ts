import { PredictionEngineMonitorService } from './prediction-engine-monitor.service';
import { AdminMonitorSnapshotCache } from '../../system-monitor/admin-monitor-snapshot-cache.util';

describe('PredictionEngineMonitorService Stage 12 dashboard caching', () => {
  it('caches the expensive dashboard and supports explicit refresh', async () => {
    const service = Object.create(PredictionEngineMonitorService.prototype) as any;
    service.dashboardCache = new AdminMonitorSnapshotCache<any>(30_000);
    service.systemMonitor = { reportMonitorSnapshot: jest.fn() };
    service.buildDashboard = jest.fn()
      .mockResolvedValueOnce({ status: 'OK', marker: 1 })
      .mockResolvedValueOnce({ status: 'OK', marker: 2 });

    const first = await service.dashboard();
    const cached = await service.dashboard();
    const forced = await service.dashboard(true);

    expect(cached).toBe(first);
    expect(forced.marker).toBe(2);
    expect(service.buildDashboard).toHaveBeenCalledTimes(2);
  });
});


