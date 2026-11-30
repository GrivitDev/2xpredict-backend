import { Controller, Get, Post, UseGuards } from '@nestjs/common';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { SportsCanonicalBootstrapService } from '../services/sports-canonical-bootstrap.service';

/** Admin-only control surface for the one-time canonical Sports bootstrap. */
@Controller('admin/sports/canonical-bootstrap')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class SportsCanonicalBootstrapController {
  constructor(private readonly bootstrap: SportsCanonicalBootstrapService) {}

  @Get()
  getStatus() {
    return this.bootstrap.getStatus();
  }

  @Post('start')
  start() {
    return this.bootstrap.start();
  }

  @Post('resume')
  resume() {
    return this.bootstrap.resume();
  }
}


