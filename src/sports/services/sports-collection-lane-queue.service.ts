import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import type { SportsCollectionLaneEnqueueInput } from '../interfaces/sports-collection-lane.interface';
import { SportsCollectionLaneJob } from '../schemas/operations/sports-collection-lane-job.schema';
import { SPORTS_COLLECTION_LANES_CONFIG } from '../config/sports-collection-lanes.config';

@Injectable()
export class SportsCollectionLaneQueueService {
  constructor(
    @InjectModel(SportsCollectionLaneJob.name)
    private readonly jobModel: Model<any>,
  ) {}

  async enqueue(input: SportsCollectionLaneEnqueueInput): Promise<boolean> {
    const result = await this.jobModel.updateOne(
      { jobKey: input.jobKey },
      {
        $setOnInsert: {
          jobKey: input.jobKey,
          lane: input.lane,
          provider: input.provider,
          lifecycle: input.lifecycle,
          scope: input.scope,
          priority: input.priority ?? 50,
          status: 'PENDING',
          scheduledFor: input.scheduledFor,
          attempts: 0,
          maxAttempts: input.maxAttempts ?? SPORTS_COLLECTION_LANES_CONFIG.maximumAttempts,
        },
      },
      { upsert: true, setDefaultsOnInsert: true },
    ).exec();
    return Number(result.upsertedCount ?? 0) === 1;
  }

  /** Idempotently guarantees a due job is pending/processing or already complete. */
  async ensureQueued(input: SportsCollectionLaneEnqueueInput): Promise<'QUEUED' | 'COMPLETED'> {
    try {
      await this.enqueue(input);
    } catch (error) {
      if (Number((error as any)?.code) !== 11000) throw error;
    }
    let existing = await this.jobModel.findOne({ jobKey: input.jobKey }).select('status').lean().exec() as { status?: string } | null;
    if (!existing) throw new Error(`Collection lane job ${input.jobKey} was not persisted.`);
    if (existing.status === 'FAILED') {
      await this.retryFailedJob(input.jobKey);
      existing = await this.jobModel.findOne({ jobKey: input.jobKey }).select('status').lean().exec() as { status?: string } | null;
    }
    if (existing?.status === 'COMPLETED') return 'COMPLETED';
    if (existing?.status === 'PENDING' || existing?.status === 'PROCESSING') return 'QUEUED';
    throw new Error(`Collection lane job ${input.jobKey} has unexpected status ${String(existing?.status ?? 'NOT_FOUND')}.`);
  }

  async retryFailedJob(jobKey: string): Promise<'RETRIED' | 'NOT_FOUND' | 'NOT_FAILED'> {
    const existing = await this.jobModel.findOne({ jobKey }).select('status').lean().exec() as { status?: string } | null;
    if (!existing) return 'NOT_FOUND';
    if (existing.status !== 'FAILED') return 'NOT_FAILED';

    const now = new Date();
    const result = await this.jobModel.updateOne(
      { jobKey, status: 'FAILED' },
      {
        $set: {
          status: 'PENDING',
          attempts: 0,
          scheduledFor: now,
          priority: 75,
        },
        $unset: {
          failedAt: 1,
          completedAt: 1,
          lastError: 1,
          ownerId: 1,
          leaseExpiresAt: 1,
          startedAt: 1,
          nextAttemptAt: 1,
        },
      },
    ).exec();
    return Number(result.modifiedCount ?? 0) === 1 ? 'RETRIED' : 'NOT_FAILED';
  }

  jobKey(parts: Array<string | number | undefined | null>): string {
    const identity = parts.map((part) => String(part ?? '')).join('|');
    return createHash('sha256').update(identity).digest('hex');
  }
}


