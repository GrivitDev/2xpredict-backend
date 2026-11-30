import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { SportsCollectionLaneJob } from '../schemas/operations/sports-collection-lane-job.schema';
import { SportsCanonicalBootstrapState } from '../schemas/operations/sports-canonical-bootstrap-state.schema';
import { SportsCollectionLane, SportsCollectionLaneJobRecord, SportsCollectionLaneProvider } from '../interfaces/sports-collection-lane.interface';
import { SPORTS_COLLECTION_LANES_CONFIG as CFG } from '../config/sports-collection-lanes.config';
import { SportsCanonicalLaneProcessorService } from './sports-canonical-lane-processor.service';
import { SportsProviderQuotaExceededError, SportsProviderRateLimitService } from './sports-provider-rate-limit.service';

const LIVE_LANES = [SportsCollectionLane.LIVE_SCOREBOARD_A, SportsCollectionLane.LIVE_SCOREBOARD_B];
const NORMAL_ESPN_LANES = [
  SportsCollectionLane.LEAGUE_DISCOVERY,
  SportsCollectionLane.PRE_MATCH_FIXTURES,
  SportsCollectionLane.POST_MATCH_FIXTURES,
  SportsCollectionLane.PRE_MATCH_SUMMARY,
  SportsCollectionLane.POST_MATCH_SUMMARY,
] as const;
const WORKER_POLL_MS = CFG.dispatcherIntervalMs;

function createNormalLaneWorkerAllocation(): Map<SportsCollectionLane, number> {
  if (CFG.normalWorkerConcurrency < NORMAL_ESPN_LANES.length) {
    throw new Error(
      `ESPN normal concurrency (${CFG.normalWorkerConcurrency}) must reserve at least one worker for each of the ${NORMAL_ESPN_LANES.length} independent non-live Sports lanes.`,
    );
  }
  const perLane = Math.floor(CFG.normalWorkerConcurrency / NORMAL_ESPN_LANES.length);
  const remainder = CFG.normalWorkerConcurrency % NORMAL_ESPN_LANES.length;
  return new Map<SportsCollectionLane, number>(
    NORMAL_ESPN_LANES.map((lane, index): [SportsCollectionLane, number] => [
      lane,
      perLane + (index < remainder ? 1 : 0),
    ]),
  );
}

const NORMAL_LANE_WORKER_ALLOCATION = createNormalLaneWorkerAllocation();

@Injectable()
export class SportsCollectionLaneWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SportsCollectionLaneWorkerService.name);
  private readonly ownerPrefix = `sports-canonical-lanes:${process.env.HOSTNAME ?? 'node'}:${randomUUID()}`;
  private timer?: ReturnType<typeof setInterval>;
  private pumping = false;
  private stopped = false;
  private startedAt?: Date;
  private lastPumpAt?: Date;
  private lastPumpError?: string;
  private completed = 0;
  private retried = 0;
  private failed = 0;

  constructor(
    private readonly processor: SportsCanonicalLaneProcessorService,
    private readonly providerLimits: SportsProviderRateLimitService,
    @InjectModel(SportsCanonicalBootstrapState.name)
    private readonly bootstrapModel: Model<any>,
    @InjectModel(SportsCollectionLaneJob.name)
    private readonly jobModel: Model<any>,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE === 'true') {
      this.logger.log('Canonical Sports lane workers remain stopped while bootstrap mode is active.');
      return;
    }
    if (process.env.SPORTS_CANONICAL_LANES_ENABLED !== 'true') return;
    this.stopped = false;
    this.startedAt = new Date();
    void this.pump();
    this.timer = setInterval(() => void this.pump(), WORKER_POLL_MS);
    this.timer.unref?.();
    this.logger.log(`Canonical Sports lane workers started; poll=${WORKER_POLL_MS}ms; normal ESPN workers=${CFG.normalWorkerConcurrency}; live workers=${CFG.liveWorkerConcurrencyPerLane} per live lane; YouTube workers=${CFG.youtubeWorkerConcurrency}.`);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  getRuntimeStatus(): Record<string, unknown> {
    return {
      enabled: process.env.SPORTS_CANONICAL_LANES_ENABLED === 'true' && process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE !== 'true',
      bootstrapModeActive: process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE === 'true',
      ownerPrefix: this.ownerPrefix,
      startedAt: this.startedAt,
      lastPumpAt: this.lastPumpAt,
      lastPumpError: this.lastPumpError,
      completed: this.completed,
      retried: this.retried,
      failed: this.failed,
      concurrency: {
        espnNormalTotal: CFG.normalWorkerConcurrency,
        espnNormalLanes: Object.fromEntries(NORMAL_LANE_WORKER_ALLOCATION),
        liveScoreboardA: CFG.liveWorkerConcurrencyPerLane,
        liveScoreboardB: CFG.liveWorkerConcurrencyPerLane,
        youtube: CFG.youtubeWorkerConcurrency,
      },
      youtubeDailySearchLimit: CFG.youtubeDailyLimit,
    };
  }

  async pump(): Promise<void> {
    if (this.pumping || this.stopped || process.env.SPORTS_CANONICAL_LANES_ENABLED !== 'true' || process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE === 'true') return;
    this.pumping = true;
    try {
      const bootstrap = await this.bootstrapModel.findOne({ key: CFG.bootstrapStateKey })
        .select('status validation')
        .lean()
        .exec();
      const readiness = String(bootstrap?.validation?.readiness ?? '');
      const bootstrapReady = bootstrap?.status === 'COMPLETED'
        && bootstrap?.validation?.passed === true
        && (readiness === 'READY' || readiness === 'READY_WITH_CLASSIFIED_SUMMARY_GAPS');
      if (!bootstrapReady) return;

      await this.recoverExpiredLeases();
      // Each business lane has its own guaranteed worker allocation. This
      // prevents League Discovery or PRE_MATCH work from starving either
      // Summary lane or POST_MATCH fixture processing.
      const normalWorkers = NORMAL_ESPN_LANES.flatMap((lane) =>
        Array.from({ length: NORMAL_LANE_WORKER_ALLOCATION.get(lane) ?? 1 }, (_, index) =>
          this.consume('ESPN', lane, `${this.ownerPrefix}:${lane}:${index}`),
        ),
      );
      const liveWorkers = LIVE_LANES.flatMap((lane) =>
        Array.from({ length: CFG.liveWorkerConcurrencyPerLane }, (_, index) =>
          this.consume('ESPN', lane, `${this.ownerPrefix}:${lane}:${index}`),
        ),
      );
      const youtubeWorkers = Array.from({ length: CFG.youtubeWorkerConcurrency }, (_, index) =>
        this.consume('YOUTUBE', SportsCollectionLane.POST_MATCH_YOUTUBE, `${this.ownerPrefix}:youtube:${index}`),
      );
      await Promise.all([...normalWorkers, ...liveWorkers, ...youtubeWorkers]);
      this.lastPumpAt = new Date();
      this.lastPumpError = undefined;
    } catch (error) {
      this.lastPumpError = this.errorMessage(error);
      this.logger.error(`Canonical Sports lane worker pump failed: ${this.lastPumpError}`);
    } finally {
      this.pumping = false;
    }
  }

  private async consume(
    provider: SportsCollectionLaneProvider,
    lane: SportsCollectionLane,
    ownerId: string,
  ): Promise<void> {
    while (!this.stopped) {
      if (provider === 'YOUTUBE') {
        const remaining = await this.providerLimits.getRemainingDailyRequests('youtube');
        if (remaining !== null && remaining <= 0) {
          const resumeAt = this.providerLimits.getQuotaResumeAt('youtube', 'daily');
          await this.jobModel.updateMany(
            { provider: 'YOUTUBE', status: 'PENDING', scheduledFor: { $lte: new Date() } },
            { $set: { scheduledFor: resumeAt, nextAttemptAt: resumeAt, lastError: 'Paused before claim: YouTube daily quota exhausted. No search attempt was consumed.' } },
          ).exec();
          return;
        }
      }

      const job = await this.claimNext(provider, lane, ownerId);
      if (!job) return;
      const heartbeat = setInterval(() => {
        void this.jobModel.updateOne(
          { jobKey: job.jobKey, status: 'PROCESSING', ownerId },
          { $set: { leaseExpiresAt: new Date(Date.now() + CFG.leaseMs) } },
        ).exec().catch((error: unknown) => {
          this.logger.warn(`Could not renew Sports lane job lease ${job.jobKey}: ${this.errorMessage(error)}`);
        });
      }, 30_000);
      heartbeat.unref?.();
      try {
        await this.processor.process(job as SportsCollectionLaneJobRecord);
        await this.jobModel.updateOne(
          { jobKey: job.jobKey, status: 'PROCESSING', ownerId },
          {
            $set: { status: 'COMPLETED', completedAt: new Date(), attempts: Number(job.attempts ?? 0) + 1 },
            $unset: { ownerId: 1, leaseExpiresAt: 1, nextAttemptAt: 1, lastError: 1 },
          },
        ).exec();
        this.completed += 1;
      } catch (error) {
        if (this.isQuotaExceeded(error)) {
          const period = error instanceof SportsProviderQuotaExceededError ? error.period : 'daily';
          const resumeAt = this.providerLimits.getQuotaResumeAt('youtube', period);
          await this.jobModel.updateOne(
            { jobKey: job.jobKey, status: 'PROCESSING', ownerId },
            {
              $set: {
                status: 'PENDING',
                scheduledFor: resumeAt,
                nextAttemptAt: resumeAt,
                lastError: `YouTube ${period} quota was exhausted before the provider search started; the job was paused without consuming an attempt.`,
              },
              $unset: { ownerId: 1, leaseExpiresAt: 1, startedAt: 1 },
            },
          ).exec();
          return;
        }
        await this.recordFailure(job, ownerId, error);
      } finally {
        clearInterval(heartbeat);
      }
    }
  }

  private async claimNext(provider: SportsCollectionLaneProvider, lane: SportsCollectionLane | undefined, ownerId: string): Promise<any | null> {
    const now = new Date();
    const query: Record<string, unknown> = {
      provider,
      status: 'PENDING',
      scheduledFor: { $lte: now },
      $or: [
        { nextAttemptAt: { $exists: false } },
        { nextAttemptAt: null },
        { nextAttemptAt: { $lte: now } },
      ],
    };
    query.lane = lane;
    return this.jobModel.findOneAndUpdate(
      query,
      {
        $set: {
          status: 'PROCESSING',
          ownerId,
          startedAt: now,
          leaseExpiresAt: new Date(now.getTime() + CFG.leaseMs),
        },
      },
      { sort: { priority: -1, scheduledFor: 1, createdAt: 1 }, returnDocument: 'after' },
    ).lean().exec();
  }

  private async recoverExpiredLeases(): Promise<void> {
    const now = new Date();
    const cursor = this.jobModel.find({
      status: 'PROCESSING',
      leaseExpiresAt: { $lte: now },
    })
      .select('jobKey ownerId attempts maxAttempts')
      .lean()
      .cursor();

    let recovered = 0;
    let failed = 0;
    for await (const job of cursor as any) {
      const nextAttempts = Number(job.attempts ?? 0) + 1;
      const terminal = nextAttempts >= Number(job.maxAttempts ?? CFG.maximumAttempts);
      const result = await this.jobModel.updateOne(
        {
          jobKey: job.jobKey,
          status: 'PROCESSING',
          ownerId: job.ownerId,
          leaseExpiresAt: { $lte: now },
        },
        {
          $set: {
            status: terminal ? 'FAILED' : 'PENDING',
            attempts: nextAttempts,
            lastError: 'Recovered an expired collection-lane worker lease after an interrupted attempt.',
            ...(terminal ? { failedAt: now } : { scheduledFor: now, nextAttemptAt: now }),
          },
          $unset: { ownerId: 1, leaseExpiresAt: 1, startedAt: 1 },
        },
      ).exec();
      if (Number(result.modifiedCount ?? 0) === 1) {
        if (terminal) failed += 1;
        else recovered += 1;
      }
    }
    if (recovered || failed) {
      this.retried += recovered;
      this.failed += failed;
      this.logger.warn(`Expired Sports lane leases recovered=${recovered}, failed=${failed}.`);
    }
  }

  private async recordFailure(job: any, ownerId: string, error: unknown): Promise<void> {
    const nextAttempts = Number(job.attempts ?? 0) + 1;
    const terminal = this.isPermanentError(error, job) || nextAttempts >= Number(job.maxAttempts ?? CFG.maximumAttempts);
    const exponentialDelay = Math.min(CFG.retryMaximumMs, CFG.retryBaseMs * (2 ** Math.min(12, nextAttempts - 1)));
    const nextAttemptAt = new Date(Date.now() + exponentialDelay);
    const message = this.errorMessage(error).slice(0, 2_000);
    await this.jobModel.updateOne(
      { jobKey: job.jobKey, status: 'PROCESSING', ownerId },
      {
        $set: {
          status: terminal ? 'FAILED' : 'PENDING',
          attempts: nextAttempts,
          lastError: message,
          ...(terminal ? { failedAt: new Date() } : { scheduledFor: nextAttemptAt, nextAttemptAt }),
        },
        $unset: { ownerId: 1, leaseExpiresAt: 1, startedAt: 1 },
      },
    ).exec();
    if (terminal) this.failed += 1;
    else this.retried += 1;
    this.logger.warn(`Sports lane job ${job.jobKey} (${job.lane}/${job.scope?.operation}) ${terminal ? 'failed permanently' : 'will retry'}: ${message}`);
  }

  private isPermanentError(error: unknown, job: any): boolean {
    const value = error as { statusCode?: number; response?: { status?: number }; message?: string };
    const status = Number(value?.statusCode ?? value?.response?.status ?? 0);
    // ESPN may publish an upcoming or recently completed Summary later than
    // the fixture. A 404 on Summary is therefore retried, not quarantined.
    if (status === 410) return true;
    if (status === 404 && job?.scope?.operation !== 'SUMMARY_REFRESH') return true;
    const message = String(value?.message ?? error ?? '');
    return /YOUTUBE_DATA_API_KEY is not configured|unsupported canonical Sports lane operation/i.test(message);
  }

  private isQuotaExceeded(error: unknown): boolean {
    return error instanceof SportsProviderQuotaExceededError
      || (error as { name?: string })?.name === 'SportsProviderQuotaExceededError';
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}


