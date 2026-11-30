import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { BackgroundWorkModule } from '../common/background-work/background-work.module';

import { SportsDomainReadController } from './controllers/sports-domain-read.controller';
import { SportsDerivedReadController } from './controllers/sports-derived-read.controller';
import { SportsNewsController } from './controllers/sports-news.controller';
import { SportsHighlightsController } from './controllers/sports-highlights.controller';
import { SportsMonitorController } from './controllers/sports-monitor.controller';
import { SportsCanonicalBootstrapController } from './controllers/sports-canonical-bootstrap.controller';
import { SportsCollectionLanesController } from './controllers/sports-collection-lanes.controller';
import { SportsMatchIntelligenceController } from './controllers/sports-match-intelligence.controller';

import { EspnV2Client } from './providers/espn-v2.client';
import { EspnV2Normalizer } from './providers/espn-v2.normalizer';
import { OddsApiClient } from './providers/odds-api.client';
import { YoutubeService } from './providers/youtube.service';

import { SportsLeague, SportsLeagueSchema } from './schemas/domain/league.schema';
import { SportsFixture, SportsFixtureSchema } from './schemas/domain/fixture.schema';
import { SportsMatchSummary, SportsMatchSummarySchema } from './schemas/domain/match-summary.schema';
import { SportsMatchFacts, SportsMatchFactsSchema } from './schemas/domain/match-facts.schema';
import { SportsTeamPerformance, SportsTeamPerformanceSchema } from './schemas/domain/team-performance.schema';
import { SportsYoutubeHighlight, SportsYoutubeHighlightSchema } from './schemas/domain/youtube-highlight.schema';
import { SportsHeadToHead, SportsHeadToHeadSchema } from './schemas/derived/head-to-head.schema';
import { SportsOfficialStandings, SportsOfficialStandingsSchema } from './schemas/derived/official-standings.schema';
import { SportsTeamForm, SportsTeamFormSchema } from './schemas/derived/team-form.schema';
import { SportsTeamHomeAwayRecordModel, SportsTeamHomeAwayRecordSchema } from './schemas/derived/team-home-away-record.schema';
import { SportsTeamScoringRecordModel, SportsTeamScoringRecordSchema } from './schemas/derived/team-scoring-record.schema';
import { SportsTeamStatisticsAggregate, SportsTeamStatisticsAggregateSchema } from './schemas/derived/team-statistics-aggregate.schema';
import { SportsCompetitionScoringTotals, SportsCompetitionScoringTotalsSchema } from './schemas/derived/competition-scoring-totals.schema';
import { SportsPlayerEventTotals, SportsPlayerEventTotalsSchema } from './schemas/derived/player-event-totals.schema';

import { SportsCanonicalBootstrapState, SportsCanonicalBootstrapStateSchema } from './schemas/operations/sports-canonical-bootstrap-state.schema';
import { SportsBootstrapCoverageGap, SportsBootstrapCoverageGapSchema } from './schemas/operations/sports-bootstrap-coverage-gap.schema';
import { SportsCollectionLaneJob, SportsCollectionLaneJobSchema } from './schemas/operations/sports-collection-lane-job.schema';
import { SportsMatchIntelligenceState, SportsMatchIntelligenceStateSchema } from './schemas/operations/sports-match-intelligence-state.schema';
import { SportsMatchIntelligenceFixture, SportsMatchIntelligenceFixtureSchema } from './schemas/operations/sports-match-intelligence-fixture.schema';
import { SportsProviderRateLimit, SportsProviderRateLimitSchema } from './schemas/sports-provider-rate-limit.schema';

import { SportsProviderRateLimitService } from './services/sports-provider-rate-limit.service';
import { SportsMatchFactsNormalizationService } from './services/sports-match-facts-normalization.service';
import { SportsCanonicalBootstrapService } from './services/sports-canonical-bootstrap.service';
import { SportsCollectionLaneQueueService } from './services/sports-collection-lane-queue.service';
import { SportsCollectionLaneSchedulerService } from './services/sports-collection-lane-scheduler.service';
import { SportsCanonicalLaneProcessorService } from './services/sports-canonical-lane-processor.service';
import { SportsCollectionLaneWorkerService } from './services/sports-collection-lane-worker.service';
import { SportsMatchIntelligenceService } from './services/sports-match-intelligence.service';
import { SportsDomainReadService } from './services/sports-domain-read.service';
import { SportsCanonicalRevisionService } from './services/sports-canonical-revision.service';

/** Canonical, bootstrap-gated Sports collection and read module. */
@Module({
  imports: [
    BackgroundWorkModule,
    MongooseModule.forFeature([
      { name: SportsLeague.name, schema: SportsLeagueSchema },
      { name: SportsFixture.name, schema: SportsFixtureSchema },
      { name: SportsMatchSummary.name, schema: SportsMatchSummarySchema },
      { name: SportsMatchFacts.name, schema: SportsMatchFactsSchema },
      { name: SportsTeamPerformance.name, schema: SportsTeamPerformanceSchema },
      { name: SportsYoutubeHighlight.name, schema: SportsYoutubeHighlightSchema },
      { name: SportsHeadToHead.name, schema: SportsHeadToHeadSchema },
      { name: SportsOfficialStandings.name, schema: SportsOfficialStandingsSchema },
      { name: SportsTeamForm.name, schema: SportsTeamFormSchema },
      { name: SportsTeamHomeAwayRecordModel.name, schema: SportsTeamHomeAwayRecordSchema },
      { name: SportsTeamScoringRecordModel.name, schema: SportsTeamScoringRecordSchema },
      { name: SportsTeamStatisticsAggregate.name, schema: SportsTeamStatisticsAggregateSchema },
      { name: SportsCompetitionScoringTotals.name, schema: SportsCompetitionScoringTotalsSchema },
      { name: SportsPlayerEventTotals.name, schema: SportsPlayerEventTotalsSchema },
      { name: SportsCanonicalBootstrapState.name, schema: SportsCanonicalBootstrapStateSchema },
      { name: SportsBootstrapCoverageGap.name, schema: SportsBootstrapCoverageGapSchema },
      { name: SportsCollectionLaneJob.name, schema: SportsCollectionLaneJobSchema },
      { name: SportsMatchIntelligenceState.name, schema: SportsMatchIntelligenceStateSchema },
      { name: SportsMatchIntelligenceFixture.name, schema: SportsMatchIntelligenceFixtureSchema },
      { name: SportsProviderRateLimit.name, schema: SportsProviderRateLimitSchema },
    ]),
  ],
  controllers: [
    SportsDomainReadController,
    SportsDerivedReadController,
    SportsNewsController,
    SportsHighlightsController,
    SportsMonitorController,
    SportsCanonicalBootstrapController,
    SportsCollectionLanesController,
    SportsMatchIntelligenceController,
  ],
  providers: [
    EspnV2Client,
    EspnV2Normalizer,
    OddsApiClient,
    YoutubeService,
    SportsProviderRateLimitService,
    SportsMatchFactsNormalizationService,
    SportsCanonicalBootstrapService,
    SportsCollectionLaneQueueService,
    SportsCollectionLaneSchedulerService,
    SportsCanonicalLaneProcessorService,
    SportsCollectionLaneWorkerService,
    SportsMatchIntelligenceService,
    SportsDomainReadService,
    SportsCanonicalRevisionService,
  ],
  exports: [
    SportsDomainReadService,
    SportsCanonicalRevisionService,
    SportsMatchFactsNormalizationService,
    SportsMatchIntelligenceService,
    SportsProviderRateLimitService,
  ],
})
export class SportsDataModule {}


