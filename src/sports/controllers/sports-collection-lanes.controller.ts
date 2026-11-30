import { BadRequestException, Controller, Get, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { SportsCollectionLaneJob } from '../schemas/operations/sports-collection-lane-job.schema';
import { SportsCollectionLane } from '../interfaces/sports-collection-lane.interface';
import { SportsCollectionLaneQueueService } from '../services/sports-collection-lane-queue.service';
import { SportsCollectionLaneSchedulerService } from '../services/sports-collection-lane-scheduler.service';
import { SportsCollectionLaneWorkerService } from '../services/sports-collection-lane-worker.service';

@Controller('admin/sports/collection-lanes')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class SportsCollectionLanesController {
  constructor(
    private readonly scheduler: SportsCollectionLaneSchedulerService,
    private readonly worker: SportsCollectionLaneWorkerService,
    private readonly queue: SportsCollectionLaneQueueService,
    @InjectModel(SportsCollectionLaneJob.name)
    private readonly jobModel: Model<any>,
  ) {}

  @Get()
  async getStatus(): Promise<Record<string, unknown>> {
    const [groups, recentJobs] = await Promise.all([
      this.jobModel.aggregate([
        { $group: { _id: { lane: '$lane', status: '$status' }, count: { $sum: 1 } } },
        { $sort: { '_id.lane': 1, '_id.status': 1 } },
      ]).exec(),
      this.jobModel.find({})
        .sort({ updatedAt: -1 })
        .limit(30)
        .select('jobKey lane provider lifecycle scope status scheduledFor attempts maxAttempts lastError startedAt completedAt updatedAt')
        .lean()
        .exec(),
    ]);
    const lanes: Record<string, Record<string, number>> = {};
    for (const lane of Object.values(SportsCollectionLane)) {
      lanes[lane] = { PENDING: 0, PROCESSING: 0, COMPLETED: 0, FAILED: 0 };
    }
    for (const row of groups as Array<{ _id: { lane: string; status: string }; count: number }>) {
      lanes[row._id.lane] ??= { PENDING: 0, PROCESSING: 0, COMPLETED: 0, FAILED: 0 };
      lanes[row._id.lane][row._id.status] = Number(row.count ?? 0);
    }
    return {
      scheduler: this.scheduler.getRuntimeStatus(),
      worker: this.worker.getRuntimeStatus(),
      lanes,
      recentJobs,
    };
  }

  @Post(':jobKey/retry')
  async retryFailedJob(@Param('jobKey') jobKey: string): Promise<Record<string, unknown>> {
    const normalizedKey = String(jobKey ?? '').trim();
    if (!/^[a-f0-9]{64}$/i.test(normalizedKey)) {
      throw new BadRequestException('jobKey must be a 64-character hexadecimal queue key.');
    }
    const result = await this.queue.retryFailedJob(normalizedKey);
    if (result === 'NOT_FOUND') throw new NotFoundException('Sports collection lane job was not found.');
    if (result === 'NOT_FAILED') throw new BadRequestException('Only FAILED Sports collection lane jobs can be retried.');
    return { jobKey: normalizedKey, status: 'PENDING', scheduledFor: new Date(), attempts: 0 };
  }

}


