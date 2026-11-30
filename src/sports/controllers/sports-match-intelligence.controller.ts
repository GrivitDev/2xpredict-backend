import { BadRequestException, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { SportsMatchIntelligenceService } from '../services/sports-match-intelligence.service';

/** Admin-only controls for the one-time and incremental Sports intelligence projections. */
@Controller('admin/sports/match-intelligence')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class SportsMatchIntelligenceController {
  constructor(private readonly intelligence: SportsMatchIntelligenceService) {}

  @Get()
  getStatus() {
    return this.intelligence.getStatus();
  }

  @Post('rebuild')
  rebuild() {
    return this.intelligence.startFullRebuild();
  }

  @Post('resume')
  resume() {
    return this.intelligence.resumeFullRebuild();
  }

  @Get('teams/:teamId/performance')
  getTeamPerformance(@Param('teamId') teamId: string) {
    return this.intelligence.getTeamPerformance(teamId);
  }

  @Get('head-to-head')
  getHeadToHead(@Query('teamAId') teamAId?: string, @Query('teamBId') teamBId?: string) {
    if (!teamAId?.trim() || !teamBId?.trim()) {
      throw new BadRequestException('Both teamAId and teamBId query parameters are required.');
    }
    return this.intelligence.getHeadToHead(teamAId, teamBId);
  }
}


