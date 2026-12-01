import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { SystemMonitorService } from './system-monitor.service';
import { SystemMonitorStorageService } from './system-monitor-storage.service';
import { SystemMonitorDatabaseTrackerService } from './system-monitor-database-tracker.service';
import { SystemMonitorPerformanceService } from './system-monitor-performance.service';
import { AdminMonitorSnapshotCache } from './admin-monitor-snapshot-cache.util';

@Controller('admin/system-monitor')
@Roles('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SystemMonitorController {
  /**
   * The admin dashboard combines several monitoring reads. Coalesce concurrent
   * requests and reuse the assembled read-only snapshot briefly so dashboard
   * polling does not repeatedly rebuild the same response.
   */
  private readonly dashboardSnapshotCache = new AdminMonitorSnapshotCache<unknown>(5_000);

  constructor(
    private readonly systemMonitorService: SystemMonitorService,
    private readonly storageService: SystemMonitorStorageService,
    private readonly databaseTracker: SystemMonitorDatabaseTrackerService,
    private readonly performanceMonitor: SystemMonitorPerformanceService,
  ) {}

  @Get() getDashboard(): Promise<unknown> {
    return this.dashboardSnapshotCache.getOrRefresh(async () => {
      const [systemResult, database, storage] = await Promise.all([
        this.systemMonitorService.getDashboard(),
        this.storageService.getDatabaseHealth(),
        this.storageService.getStorageStats().catch((error) => ({
          error: error instanceof Error ? error.message : String(error),
        })),
      ]);
      const system = systemResult as Record<string, any>;
      const databaseStatus = String((database as any)?.status ?? 'UNKNOWN');
      const currentStatus = String(system.system?.status ?? 'ONLINE');
      const overallStatus = databaseStatus === 'FAILED' || currentStatus === 'FAILED'
        ? 'FAILED'
        : databaseStatus === 'DEGRADED' || currentStatus === 'DEGRADED'
          ? 'DEGRADED'
          : databaseStatus === 'UNKNOWN' && currentStatus === 'ONLINE'
            ? 'UNKNOWN'
            : currentStatus;
      return {
        ...system,
        system: { ...(system.system ?? {}), status: overallStatus },
        database: {
          ...(database as Record<string, unknown>),
          storage: storage && !('error' in storage) ? storage : undefined,
          storageError: storage && 'error' in storage ? storage.error : undefined,
        },
      };
    });
  }
  @Get('coverage') getCoverage() { return this.systemMonitorService.getCoverage(); }
  @Get('modules') getModules(@Query('status') status?: string, @Query('level') level?: 'deep' | 'health', @Query('critical') critical?: string) {
    const flag = critical === undefined ? undefined : critical === 'true';
    return this.systemMonitorService.getModules({ status, level, critical: flag });
  }
  @Get('modules/:name') getModule(@Param('name') name: string) { return this.systemMonitorService.getModuleHealth(name); }
  @Get('crons') getCrons(@Query('module') module?: string, @Query('status') status?: string) { return this.systemMonitorService.getCrons({ module, status }); }
  @Get('crons/:key') getCron(@Param('key') key: string) { return this.systemMonitorService.getCron(key); }
  @Get('errors') getErrors(@Query('module') module?: string, @Query('limit') limit?: string) { return this.systemMonitorService.getErrors({ module, limit: limit ? Number(limit) : undefined }); }
  @Get('activity') getActivity(@Query('module') module?: string, @Query('status') status?: string, @Query('limit') limit?: string) {
    return this.systemMonitorService.getActivity({ module, status, limit: limit ? Number(limit) : undefined });
  }
  @Get('storage') getStorage(): unknown { return this.storageService.getStorageStats(); }
  @Get('storage/history') getStorageHistory(@Query('limit') limit?: string): unknown { return this.storageService.getStorageHistory(limit ? Number(limit) : undefined); }
  @Get('database') getDatabaseHealth(): unknown { return this.storageService.getDatabaseHealth(); }
  @Get('database/pool') getDatabasePoolMetrics(): unknown { return this.databaseTracker.getPoolMetrics(); }
  @Get('performance/database-pool') getDatabaseConnectionPoolPerformance(): unknown { return this.databaseTracker.getConnectionPoolMetrics(); }
  @Get('database/collections/:name') getCollection(@Param('name') name: string): unknown { return this.storageService.getCollectionDetail(name); }
  @Get('database/operations') getDatabaseOperations(@Query('limit') limit?: string, @Query('status') status?: string): unknown {
    return this.databaseTracker.getOperations({ limit: limit ? Number(limit) : undefined, status });
  }
  @Get('database/collections/:name/operations') getCollectionOperations(@Param('name') name: string, @Query('limit') limit?: string): unknown {
    return this.databaseTracker.getOperations({ collection: name, limit: limit ? Number(limit) : undefined });
  }

  @Get('performance/requests')
  getRequestPerformance(@Query('limit') limit?: string): unknown {
    return this.performanceMonitor.getRequestMetrics(
      limit ? Number(limit) : undefined,
    );
  }

  @Get('performance/database')
  getDatabasePerformance(
    @Query('limit') limit?: string,
    @Query('collection') collection?: string,
  ): unknown {
    return this.databaseTracker.getLatencyMetrics({
      limit: limit ? Number(limit) : undefined,
      collection,
    });
  }
}

