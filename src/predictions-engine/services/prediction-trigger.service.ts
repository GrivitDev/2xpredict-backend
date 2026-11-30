import { Injectable } from '@nestjs/common';
import { PredictionQueueService } from './prediction-queue.service';
import { PredictionQueueWorkerService } from './prediction-queue-worker.service';
import { PredictionEngineMonitorService } from './prediction-engine-monitor.service';
import { OddsWorkerService } from '../../odds/services/odds-worker.service';

@Injectable()
export class PredictionTriggerService {
  constructor(
    private readonly queue: PredictionQueueService,
    private readonly worker: PredictionQueueWorkerService,
    private readonly monitor: PredictionEngineMonitorService,
    private readonly oddsWorker: OddsWorkerService,
  ) {}

  async generateFixture(eventId: string): Promise<unknown> {
    const result = await this.queue.requestFixtureRefresh(
      eventId,
      `admin-t72-registration:${Date.now()}`,
    );
    await this.monitor.recordEvent({
      type: 'ADMIN_ACTION',
      level: 'INFO',
      eventId,
      message: result === 'QUEUED'
        ? `T-72 prediction checkpoint registration requested for event ${eventId}; direct or early generation is disabled.`
        : `T-72 prediction registration was not accepted for event ${eventId}; the fixture may be terminal or already processed.`,
      metadata: { result, generationPolicy: 'ONE_TIME_T72' },
    });
    return {
      accepted: result === 'QUEUED',
      eventId,
      status: result === 'QUEUED' ? 'SCHEDULED_FOR_T72' : 'NOT_SCHEDULED',
      generationPolicy: 'ONE_TIME_T72_AFTER_COMMITTED_T80_ODDS',
      message: result === 'QUEUED'
        ? 'The fixture is registered for its T-72 checkpoint. The worker will generate predictions automatically when due.'
        : 'No new prediction job was created. Completed and terminal fixtures are not reopened.',
    };
  }

  async synchronizeQueue(force = false): Promise<unknown> {
    return this.queue.syncUpcomingFixtures(force);
  }

  /**
   * Reconcile both independent pipelines for the configured upcoming window.
   * Odds schedules the immutable T-80 price checkpoint; predictions schedule
   * a separate one-time T-72 generation checkpoint.
   */
  async backfillUpcomingFixtures(): Promise<Record<string, unknown>> {
    const oddsBackfill = this.oddsWorker.requestInventoryBackfill();
    const predictionQueue = await this.queue.syncUpcomingFixtures(false);

    await this.monitor.recordEvent({
      type: 'ADMIN_ACTION',
      level: 'INFO',
      message: 'Upcoming fixture Odds and prediction backfill was requested.',
      metadata: {
        oddsBackfillStatus: oddsBackfill.status,
        predictionFixturesScanned: predictionQueue.scannedFixtures,
        predictionJobsEnqueued: predictionQueue.enqueued,
        predictionJobsRefreshed: predictionQueue.refreshed,
      },
    });

    return {
      accepted: true,
      oddsAccepted: oddsBackfill.status !== 'DISABLED',
      odds: oddsBackfill,
      predictions: predictionQueue,
      processing: 'BACKGROUND_DURABLE_WORKERS',
      coverageAuditEndpoint: '/predictions-engine/monitor/market-coverage',
      note: 'This request schedules idempotent T-80 Odds and T-72 prediction work. It does not generate predictions early or reopen completed snapshots; use the paginated coverage audit to verify completion.',
    };
  }

  async recoverStaleQueueItems(): Promise<{ recovered: number }> {
    const recovered = await this.queue.recoverStaleProcessing();
    return { recovered };
  }

  async runNextQueueItem(): Promise<{ processed: boolean; eventId?: string }> {
    return this.worker.runOneNow();
  }
}




