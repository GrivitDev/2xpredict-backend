import { Controller, Get, UseGuards } from '@nestjs/common';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { SportsCanonicalBootstrapService } from '../services/sports-canonical-bootstrap.service';
import { SportsCollectionLaneSchedulerService } from '../services/sports-collection-lane-scheduler.service';
import { SportsCollectionLaneWorkerService } from '../services/sports-collection-lane-worker.service';
import { SportsMatchIntelligenceService } from '../services/sports-match-intelligence.service';

/** Admin-only operational view of the canonical Sports pipeline. */
@Controller('admin/sports')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class SportsMonitorController {
  constructor(
    private readonly bootstrap: SportsCanonicalBootstrapService,
    private readonly scheduler: SportsCollectionLaneSchedulerService,
    private readonly worker: SportsCollectionLaneWorkerService,
    private readonly intelligence: SportsMatchIntelligenceService,
  ) {}

  @Get('monitor')
  async getMonitor() {
    const [bootstrap, intelligence] = await Promise.all([
      this.bootstrap.getStatus(),
      this.intelligence.getStatus(),
    ]);
    return {
      bootstrap,
      scheduler: this.scheduler.getRuntimeStatus(),
      worker: this.worker.getRuntimeStatus(),
      intelligence,
      lanesEnabled: process.env.SPORTS_CANONICAL_LANES_ENABLED === 'true',
      bootstrapMode: process.env.SPORTS_CANONICAL_BOOTSTRAP_MODE === 'true',
    };
  }
}


