import { Controller, Get, UseGuards } from '@nestjs/common';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { SportsProductionReadinessService } from '../services/sports-production-readiness.service';

/** Read-only, administrator-only sign-off for the rebuilt Sports module. */
@Controller('admin/sports/production-readiness')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class SportsProductionReadinessController {
  constructor(private readonly readiness: SportsProductionReadinessService) {}

  @Get()
  getReport() {
    return this.readiness.getReport();
  }
}


