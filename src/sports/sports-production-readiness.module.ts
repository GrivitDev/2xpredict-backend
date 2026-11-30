import { Module } from '@nestjs/common';

import { SportsProductionReadinessController } from './controllers/sports-production-readiness.controller';
import { SportsProductionReadinessService } from './services/sports-production-readiness.service';

/** Standalone diagnostic module; it does not start workers or collection timers. */
@Module({
  controllers: [SportsProductionReadinessController],
  providers: [SportsProductionReadinessService],
})
export class SportsProductionReadinessModule {}


