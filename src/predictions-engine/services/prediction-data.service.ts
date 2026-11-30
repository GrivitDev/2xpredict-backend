import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { SportsDomainReadService } from '../../sports/services/sports-domain-read.service';
import type { SportsFixtureRecord } from '../../sports/interfaces/sports-domain.interface';
import type { SportsTeamFormRecord } from '../../sports/interfaces/sports-derived-data.interface';
import { OddsReadService } from '../../odds/services/odds-read.service';
import { SportsCanonicalRevisionService } from '../../sports/services/sports-canonical-revision.service';
import { PREDICTION_ENGINE_CONFIG } from '../config/prediction-engine.config';
import { getPredictionSourceRevisionSnapshots } from '../utils/prediction-source-revision.util';
import type {
  PredictionFixtureCore,
  PredictionMatchContext,
  PredictionStandingEntry,
  PredictionStandingsSnapshot,
  PredictionTeamCore,
  StoredFixtureOdds,
} from '../interfaces/prediction-match-context.interface';

const asDate = (value: unknown): Date | null => {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  return null;
};

const asRecord = (value: unknown): Record<string, any> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : null;

const finite = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
};

const uniqueFixtures = (rows: SportsFixtureRecord[]): SportsFixtureRecord[] => {
  const byId = new Map<string, SportsFixtureRecord>();
  for (const fixture of rows) {
    const id = String(fixture?.id ?? '').trim();
    if (id) byId.set(id, fixture);
  }
  return [...byId.values()];
};

/** A source revision changed during calculation; the queue must re-run, not skip the fixture. */
export class PredictionSourceRevisionChangedError extends UnprocessableEntityException {
  constructor(eventId: string, expectedRevision: string | number, currentRevision: string | number) {
    super(
      `Sports source data for fixture ${eventId} changed during prediction generation (${expectedRevision} -> ${currentRevision}); the result must be recalculated.`,
    );
    this.name = 'PredictionSourceRevisionChangedError';
  }
}

@Injectable()
export class PredictionDataService {
  private readonly logger = new Logger(PredictionDataService.name);

  constructor(
    private readonly sportsRead: SportsDomainReadService,
    private readonly oddsService: OddsReadService,
    private readonly sportsRevisions: SportsCanonicalRevisionService,
  ) {}

  /** Re-read Sports immediately before prediction persistence to prevent a run
   * that started pre-kickoff from committing after the fixture has started.
   */
  async assertFixtureStillPreMatch(eventId: string): Promise<void> {
    const requestedId = String(eventId ?? '').trim();
    if (!requestedId) throw new NotFoundException('A Sports fixture ID is required.');

    const fixture = await this.sportsRead.getFixture(requestedId);
    if (!fixture) throw new NotFoundException(`Sports fixture ${requestedId} was not found.`);
    this.requirePreMatchKickoff(fixture);
  }

  /** Ensure the normalized fixture still belongs to the source generation consumed by this run. */
  async assertFixtureSourceRevision(
    eventId: string,
    expectedRevision: number,
  ): Promise<void> {
    const requestedId = String(eventId ?? '').trim();
    if (!requestedId) throw new NotFoundException('A Sports fixture ID is required.');

    const currentRevision = await this.sportsRevisions.getCurrentRevision(
      'FIXTURE',
      requestedId,
    );
    if (currentRevision !== expectedRevision) {
      throw new PredictionSourceRevisionChangedError(
        requestedId,
        expectedRevision,
        currentRevision,
      );
    }
  }

  /**
   * Verify the Sports source fingerprint before every market persistence batch.
   * This covers fixture, participating teams, rosters, competition, season,
   * and fixture-scoped statistics, lineup and timeline source revisions. The
   * historical team aggregates are loaded separately from Sports projections.
   */
  async assertSourceRevisionFingerprint(
    eventId: string,
    expectedFingerprint: string,
  ): Promise<void> {
    const requestedId = String(eventId ?? '').trim();
    if (!requestedId) throw new NotFoundException('A Sports fixture ID is required.');

    const fixture = await this.sportsRead.getFixture(requestedId);
    if (!fixture) throw new NotFoundException(`Sports fixture ${requestedId} was not found.`);
    const snapshot = (await getPredictionSourceRevisionSnapshots(
      [fixture],
      this.sportsRevisions,
    )).get(String(fixture.id));
    if (!snapshot || snapshot.fingerprint !== expectedFingerprint) {
      throw new PredictionSourceRevisionChangedError(
        String(fixture.id),
        expectedFingerprint,
        snapshot?.fingerprint ?? 'UNAVAILABLE',
      );
    }
  }

  /** Current Sports source revision used to suppress stale market snapshots. */
  async getCurrentFixtureSourceRevision(eventId: string): Promise<number> {
    const requestedId = String(eventId ?? '').trim();
    if (!requestedId) throw new NotFoundException('A Sports fixture ID is required.');
    return this.sportsRevisions.getCurrentRevision('FIXTURE', requestedId);
  }

  /** Return the exact season-relative retention deadline maintained by Sports. */
  async getFixtureRetentionExpiresAt(eventId: string): Promise<Date | null> {
    const requestedId = String(eventId ?? '').trim();
    if (!requestedId) return null;
    const fixture = await this.sportsRead.getFixture(requestedId);
    return asDate(fixture?.retentionExpiresAt);
  }

  /** Used by downstream snapshot services that must preserve the last pre-match state. */
  async isFixturePreMatch(eventId: string): Promise<boolean> {
    const requestedId = String(eventId ?? '').trim();
    if (!requestedId) return false;

    const fixture = await this.sportsRead.getFixture(requestedId);
    if (!fixture) return false;

    try {
      this.requirePreMatchKickoff(fixture);
      return true;
    } catch (error) {
      if (error instanceof UnprocessableEntityException) return false;
      throw error;
    }
  }

  /**
   * Loads reusable Sports features for the canonical prediction market catalogue.
   * Historical team-statistics aggregates are read from Sports' Summary-derived
   * projections; Grivit prices are read from the Odds module. Optional reads are
   * isolated so a missing source never blocks unrelated market calculations.
   */
  async loadForPrediction(eventId: string): Promise<PredictionMatchContext> {
    const requestedId = String(eventId ?? '').trim();
    if (!requestedId) throw new NotFoundException('A Sports fixture ID is required.');

    const initiallyResolvedFixture = await this.sportsRead.getFixture(requestedId);
    if (!initiallyResolvedFixture) {
      throw new NotFoundException(`Sports fixture ${requestedId} was not found.`);
    }

    const canonicalFixtureId = String(initiallyResolvedFixture.id ?? '').trim();
    if (!canonicalFixtureId) {
      throw new UnprocessableEntityException(
        `Sports fixture ${requestedId} does not have a normalized fixture ID.`,
      );
    }

    // Fail closed on lifecycle before touching revision/projection readers.
    // This also prevents unnecessary work for live, completed or malformed fixtures.
    this.requirePreMatchKickoff(initiallyResolvedFixture);

    // Capture the complete Sports source fingerprint before reading any derived
    // projections. The closing assertion rejects mixed-generation contexts.
    const initialSourceSnapshot = (await getPredictionSourceRevisionSnapshots(
      [initiallyResolvedFixture],
      this.sportsRevisions,
    )).get(canonicalFixtureId);
    if (!initialSourceSnapshot) {
      throw new UnprocessableEntityException(
        `Sports fixture ${canonicalFixtureId} could not produce a source revision snapshot.`,
      );
    }

    const fixtureSourceRevision = initialSourceSnapshot.fixtureSourceRevision;
    const sourceRevisionFingerprint = initialSourceSnapshot.fingerprint;
    const fixture = await this.sportsRead.getFixture(canonicalFixtureId);
    if (!fixture) {
      throw new NotFoundException(`Sports fixture ${canonicalFixtureId} was not found.`);
    }

    const kickoff = this.requirePreMatchKickoff(fixture);
    const homeCompetitor = fixture.competitors?.find((item) => item.homeAway === 'HOME');
    const awayCompetitor = fixture.competitors?.find((item) => item.homeAway === 'AWAY');

    if (!homeCompetitor?.teamId || !awayCompetitor?.teamId) {
      throw new UnprocessableEntityException(
        'The Sports fixture is missing a normalized home or away team.',
      );
    }
    if (homeCompetitor.teamId === awayCompetitor.teamId) {
      throw new UnprocessableEntityException(
        'The Sports fixture resolves both participants to the same canonical team ID.',
      );
    }

    // Team-data reads return canonical team metadata, recent fixtures and the
    // stored form projection. Historical period scores are carried by those
    // fixture snapshots; the market catalogue does not include player or event
    // markets, so a heavier getMatch()/Plays read is unnecessary here.
    const [homeData, awayData, competition] = await Promise.all([
      this.readOptional('home team history', () => this.sportsRead.getTeamData(
        homeCompetitor.teamId,
        40,
        fixture.competitionId,
        fixture.seasonId,
      )),
      this.readOptional('away team history', () => this.sportsRead.getTeamData(
        awayCompetitor.teamId,
        40,
        fixture.competitionId,
        fixture.seasonId,
      )),
      this.readOptional('competition metadata', () => this.sportsRead.getCompetition(
        fixture.competitionId,
      )),
    ]);

    const seasonId = fixture.seasonId;

    // Read the same projection types used by the expected-goals model. Keeping
    // reads in short batches caps the peak MongoDB query burst for one fixture.
    const [homeAwayHome, awayAwayAway] = seasonId
      ? await Promise.all([
          this.readOptional('home venue record', () => this.sportsRead.getTeamHomeAwayRecord(
            homeCompetitor.teamId,
            fixture.competitionId,
            seasonId,
          )),
          this.readOptional('away venue record', () => this.sportsRead.getTeamHomeAwayRecord(
            awayCompetitor.teamId,
            fixture.competitionId,
            seasonId,
          )),
        ])
      : [null, null];

    const [scoringHome, scoringAway] = seasonId
      ? await Promise.all([
          this.readOptional('home scoring projection', () => this.sportsRead.getTeamScoringRecord(
            homeCompetitor.teamId,
            fixture.competitionId,
            seasonId,
          )),
          this.readOptional('away scoring projection', () => this.sportsRead.getTeamScoringRecord(
            awayCompetitor.teamId,
            fixture.competitionId,
            seasonId,
          )),
        ])
      : [null, null];

    const [homeStatistics, awayStatistics] = seasonId
      ? await Promise.all([
          this.readOptional('home team statistics aggregate', () => this.sportsRead.getTeamStatisticsAggregate(
            homeCompetitor.teamId,
            fixture.competitionId,
            seasonId,
            'HOME',
          )),
          this.readOptional('away team statistics aggregate', () => this.sportsRead.getTeamStatisticsAggregate(
            awayCompetitor.teamId,
            fixture.competitionId,
            seasonId,
            'AWAY',
          )),
        ])
      : [null, null];

    const [competitionScoring, standingsRows, headToHead, storedOdds] = await Promise.all([
      seasonId
        ? this.readOptional('competition scoring projection', () => this.sportsRead.getCompetitionScoringTotals(
            fixture.competitionId,
            seasonId,
          ))
        : Promise.resolve(null),
      seasonId
        ? this.readOptional('standings projection', () => this.sportsRead.getStandings(
            fixture.competitionId,
            seasonId,
          ))
        : Promise.resolve([]),
      this.readOptional('head-to-head projection', () => this.sportsRead.getHeadToHead(
        homeCompetitor.teamId,
        awayCompetitor.teamId,
        fixture.competitionId,
      )),
      this.readOptional('Grivit fixture prices', () => this.oddsService.getFixturePrices(fixture.id)),
    ]);

    const leagueFixtures = await this.loadLeagueHistory(
      fixture,
      PREDICTION_ENGINE_CONFIG.model.leagueMatches,
    );

    const teamHistory = [
      ...(homeData?.recentFixtures ?? []),
      ...(awayData?.recentFixtures ?? []),
    ];
    const history = uniqueFixtures([...teamHistory, ...leagueFixtures])
      .filter((row) => this.isCompletedBefore(row, kickoff))
      .sort((left, right) =>
        new Date(right.kickoffAt).getTime() - new Date(left.kickoffAt).getTime(),
      );

    // H2H projections may carry earlier meetings which no longer fall inside
    // the rolling team-history page. Add only verified dated score observations.
    for (const meeting of headToHead?.matches ?? []) {
      const meetingKickoff = asDate(meeting.kickoffAt);
      const homeScore = finite(meeting.homeScore);
      const awayScore = finite(meeting.awayScore);
      const homeTeamId = String(meeting.homeTeamId ?? '').trim();
      const awayTeamId = String(meeting.awayTeamId ?? '').trim();
      const meetingId = String(meeting.fixtureId ?? '').trim();

      if (
        !meetingKickoff
        || meetingKickoff.getTime() >= kickoff.getTime()
        || homeScore === undefined
        || awayScore === undefined
        || !homeTeamId
        || !awayTeamId
        || !meetingId
        || history.some((row) => String(row.id) === meetingId)
      ) continue;

      history.push({
        ...fixture,
        id: meetingId,
        espnEventId: meetingId,
        kickoffAt: meetingKickoff,
        status: { ...fixture.status, state: 'COMPLETED', isFinal: true },
        competitors: [
          { teamId: homeTeamId, homeAway: 'HOME', score: homeScore },
          { teamId: awayTeamId, homeAway: 'AWAY', score: awayScore },
        ],
        // H2H only carries full-time scores. Do not duplicate a current fixture's periods.
        periodScores: [],
        source: fixture.source,
      } as SportsFixtureRecord);
    }

    const verifiedHistory = uniqueFixtures(history)
      .filter((row) => this.isCompletedBefore(row, kickoff))
      .sort((left, right) =>
        new Date(right.kickoffAt).getTime() - new Date(left.kickoffAt).getTime(),
      );

    // The normalized Summary facts are the richer source for historical period
    // scores. Fetch them once for the bounded history set, then fall back to
    // scoreboard linescores for any fixture without Summary period facts.
    const historicalFacts = typeof (this.sportsRead as any).getMatchFactsForFixtures === 'function'
      ? await this.readOptional('historical Summary period facts', () =>
          (this.sportsRead as any).getMatchFactsForFixtures(
            verifiedHistory.map((row) => row.id),
          ),
        )
      : [];
    const factsByFixtureId = new Map<string, Record<string, any>>(
      (Array.isArray(historicalFacts) ? historicalFacts : []).flatMap((row: any) => {
        const id = String(row?.fixtureId ?? '').trim();
        return id ? [[id, row] as const] : [];
      }),
    );
    const historyWithSummaryPeriods = verifiedHistory.map((row) => {
      const factRows = factsByFixtureId.get(String(row.id))?.periodScores;
      const summaryPeriodScores = Array.isArray(factRows)
        ? factRows.flatMap((item: any) => {
            const teamId = String(item?.teamId ?? '').trim();
            const period = Number(item?.period);
            const score = Number(item?.score);
            const knownTeam = row.competitors.some((competitor) => competitor.teamId === teamId);
            return teamId && knownTeam && Number.isInteger(period) && period > 0
              && Number.isFinite(score) && score >= 0
              ? [{ teamId, period, score }]
              : [];
          })
        : [];
      return summaryPeriodScores.length
        ? { ...row, periodScores: summaryPeriodScores } as SportsFixtureRecord
        : row;
    });

    const core = this.toFixtureCore(fixture);
    const homeTeam = this.toTeamCore(
      homeData?.team ?? this.fixtureTeamSnapshot(homeCompetitor),
      homeCompetitor.teamId,
      'Home Team',
    );
    const awayTeam = this.toTeamCore(
      awayData?.team ?? this.fixtureTeamSnapshot(awayCompetitor),
      awayCompetitor.teamId,
      'Away Team',
    );

    const priceRows = (storedOdds ?? []).map((quote): StoredFixtureOdds => ({
      marketId: String(quote.marketId),
      selectionKey: String(quote.selectionKey),
      ...(quote.line !== undefined && quote.line !== null && Number.isFinite(Number(quote.line))
        ? { line: Number(quote.line) }
        : {}),
      decimalOdds: Number(quote.decimalOdds),
      predictionReady: quote.predictionReady === true,
      priceType: quote.priceType === 'PROVIDER' ? 'PROVIDER' : 'ESTIMATED',
      provider: quote.provider === 'ESPN' || quote.provider === 'THE_ODDS_API'
        ? quote.provider
        : null,
      bookmaker: typeof quote.bookmaker === 'string' ? quote.bookmaker : null,
      pricingSource: quote.pricingSource === 'GRIVIT_MODEL' ? 'GRIVIT_MODEL' : null,
      providerUpdatedAt: asDate(quote.providerUpdatedAt),
      updatedAt: asDate(quote.updatedAt),
      isFresh: quote.isFresh === true,
      fairOdds: finite(quote.fairOdds) ?? null,
      oddsBasis: [
        'BOOKMAKER_ONLY',
        'BOOKMAKER_PLUS_HISTORY',
        'HISTORICAL_ONLY',
        'PRIOR_ONLY',
      ].includes(String(quote.oddsBasis))
        ? quote.oddsBasis
        : null,
      oddsCalculationMethod: typeof quote.oddsCalculationMethod === 'string'
        ? quote.oddsCalculationMethod
        : null,
      dataQuality: finite(quote.dataQuality),
      sampleSize: finite(quote.sampleSize),
    }));

    const sourceUpdatedAt = this.latestDate([
      fixture.source?.providerUpdatedAt,
      fixture.source?.collectedAt,
      fixture.updatedAt,
      homeStatistics?.calculatedAt,
      awayStatistics?.calculatedAt,
      homeStatistics?.computedAt,
      awayStatistics?.computedAt,
    ]) ?? new Date(fixture.createdAt ?? kickoff);
    const sportsDataAgeHours = Math.max(
      0,
      (Date.now() - sourceUpdatedAt.getTime()) / 3_600_000,
    );

    const usableOdds = priceRows.some((quote) => {
      const isGrivitPrice = quote.pricingSource === 'GRIVIT_MODEL'
        || String(quote.bookmaker ?? '').trim().toLowerCase() === 'grivit';
      return quote.predictionReady
        && quote.isFresh
        && Number.isFinite(quote.decimalOdds)
        && quote.decimalOdds > 1
        && (quote.priceType === 'PROVIDER' || isGrivitPrice);
    });
    const completedHistoryHome = verifiedHistory.filter((item) =>
      item.competitors.some((team) => team.teamId === homeCompetitor.teamId),
    ).length;
    const completedHistoryAway = verifiedHistory.filter((item) =>
      item.competitors.some((team) => team.teamId === awayCompetitor.teamId),
    ).length;
    const usableH2H = (headToHead?.matches ?? []).some((item) => {
      const date = asDate(item.kickoffAt);
      return Boolean(date && date.getTime() < kickoff.getTime());
    }) || verifiedHistory.some((item) =>
      item.competitors.some((team) => team.teamId === homeCompetitor.teamId)
      && item.competitors.some((team) => team.teamId === awayCompetitor.teamId),
    );

    const homeForm = this.selectForm(homeData?.form ?? [], fixture);
    const awayForm = this.selectForm(awayData?.form ?? [], fixture);
    const standings = this.toStandingsSnapshot(
      standingsRows,
      fixture.competitionId,
      seasonId,
    );

    // Player props and event-only markets remain outside the supported catalogue.
    // Period scores come from Summary facts where available; aggregate statistics
    // are loaded independently above for the statistical market engines.
    await this.assertFixtureSourceRevision(canonicalFixtureId, fixtureSourceRevision);
    await this.assertSourceRevisionFingerprint(canonicalFixtureId, sourceRevisionFingerprint);

    return {
      fixture: core,
      fixtureSourceRevision,
      sourceRevisionFingerprint,
      summary: {
        source: 'NORMALIZED_SPORTS_DOMAIN',
        competition: competition?.displayName ?? competition?.name ?? null,
        season: fixture.seasonYear ?? null,
        neutralSite: fixture.neutralSite === true,
        homePeriods: [],
        awayPeriods: [],
      },
      summaryAvailable: true,
      standings,
      standingsFetchedAt: standings?.computedAt ?? null,
      storedOdds: priceRows,
      homeTeam,
      awayTeam,
      historicalFixtures: historyWithSummaryPeriods.slice(0, 240).map((row) => this.toFixtureCore(row)),
      leagueFixtures: leagueFixtures.map((row) => this.toFixtureCore(row)),
      homeForm,
      awayForm,
      homeAwayRecords: { home: homeAwayHome, away: awayAwayAway },
      scoringRecords: { home: scoringHome, away: scoringAway },
      competitionScoring: competitionScoring ?? null,
      teamStatisticsAggregates: {
        home: homeStatistics ?? null,
        away: awayStatistics ?? null,
      },
      headToHead: headToHead ?? null,
      currentMatchStatistics: [],
      currentTimeline: [],
      sportsMatch: {
        homeTeam: homeData?.team ?? null,
        awayTeam: awayData?.team ?? null,
      },
      loadedAt: new Date(),
      sourceUpdatedAt,
      sportsDataAgeHours,
      hasOdds: usableOdds,
      hasPickCenter: false,
      hasHeadToHead: usableH2H,
      hasLastFive:
        (homeForm?.results.length ?? completedHistoryHome) > 0
        && (awayForm?.results.length ?? completedHistoryAway) > 0,
      hasStandings: Boolean(standings?.entries.length),
      hasPlayerAppearanceEvidence: false,
    };
  }

  private async readOptional<T>(label: string, read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Optional prediction feature '${label}' is unavailable; remaining evidence will be used: ${message}`,
      );
      return null;
    }
  }

  private requirePreMatchKickoff(fixture: SportsFixtureRecord): Date {
    const kickoff = asDate(fixture.kickoffAt);
    if (!kickoff) {
      throw new UnprocessableEntityException('The Sports fixture has no valid kickoff time.');
    }

    const state = String(fixture.status?.state ?? 'UNKNOWN')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    const terminalStates = new Set([
      'COMPLETED', 'POSTPONED', 'CANCELLED', 'CANCELED', 'ABANDONED',
    ]);
    if (fixture.status?.isFinal === true || terminalStates.has(state)) {
      throw new UnprocessableEntityException(
        'Predictions are unavailable for a completed, postponed, cancelled, or abandoned fixture.',
      );
    }

    const inPlayStates = new Set([
      'LIVE', 'HALFTIME', 'EXTRA_TIME', 'PENALTIES',
      'IN_PROGRESS', 'INPLAY', 'IN_PLAY', 'PLAYING', 'SUSPENDED', 'INTERRUPTED',
    ]);
    if (inPlayStates.has(state) || kickoff.getTime() <= Date.now()) {
      throw new UnprocessableEntityException(
        'Predictions are frozen at kickoff. In-play and post-kickoff prediction generation or recalculation is disabled.',
      );
    }

    return kickoff;
  }

  private async loadLeagueHistory(
    fixture: SportsFixtureRecord,
    targetCount: number,
  ): Promise<SportsFixtureRecord[]> {
    const kickoff = asDate(fixture.kickoffAt);
    if (!kickoff) return [];

    const safeTargetCount = Math.max(40, Math.min(200, Math.floor(targetCount) || 120));
    const from = new Date(kickoff.getTime() - 180 * 24 * 60 * 60_000);
    const rows: SportsFixtureRecord[] = [];
    let cursor: string | undefined;

    // One bounded page normally supplies the entire competition baseline. A
    // second page is only consumed when Sports returns fewer rows and a cursor.
    for (let page = 0; page < 2 && rows.length < safeTargetCount; page += 1) {
      const result = await this.readOptional('competition fixture history', () =>
        this.sportsRead.getFixtures({
          competitionId: fixture.competitionId,
          state: 'COMPLETED',
          retainedOnly: true,
          from,
          to: kickoff,
          sortOrder: 'DESC',
          limit: safeTargetCount,
          ...(cursor ? { cursor } : {}),
        }),
      );

      if (!result) break;
      rows.push(...(result.items ?? []));
      cursor = result.nextCursor;
      if (!cursor || !result.items?.length) break;
    }

    return uniqueFixtures(rows)
      .filter((row) => this.isCompletedBefore(row, kickoff))
      .sort((left, right) =>
        new Date(right.kickoffAt).getTime() - new Date(left.kickoffAt).getTime(),
      )
      .slice(0, safeTargetCount);
  }

  private isCompletedBefore(fixture: SportsFixtureRecord, kickoff: Date): boolean {
    const date = asDate(fixture.kickoffAt);
    const home = fixture.competitors?.find((item) => item.homeAway === 'HOME');
    const away = fixture.competitors?.find((item) => item.homeAway === 'AWAY');
    const state = String(fixture.status?.state ?? '').trim().toUpperCase();
    const completed = fixture.status?.isFinal === true || state === 'COMPLETED';
    const cancelled = ['POSTPONED', 'CANCELLED', 'CANCELED', 'ABANDONED'].includes(state);

    return Boolean(
      !cancelled
      && completed
      && date
      && date.getTime() < kickoff.getTime()
      && home?.teamId
      && away?.teamId
      && home.teamId !== away.teamId
      && finite(home.score) !== undefined
      && finite(away.score) !== undefined,
    );
  }

  private toFixtureCore(row: SportsFixtureRecord): PredictionFixtureCore {
    const home = row.competitors?.find((item) => item.homeAway === 'HOME');
    const away = row.competitors?.find((item) => item.homeAway === 'AWAY');
    const kickoff = asDate(row.kickoffAt) ?? new Date(0);
    const collectedAt = asDate(row.source?.collectedAt)
      ?? asDate(row.updatedAt)
      ?? kickoff;
    const sourceUpdatedAt = asDate(row.source?.providerUpdatedAt) ?? collectedAt;
    const period = Number(row.status?.period);
    const normalizedState = String(row.status?.state ?? 'UNKNOWN')
      .toUpperCase()
      .replace(/[\s-]+/g, '_');

    return {
      eventId: String(row.id),
      leagueId: String(row.competitionId),
      seasonId: row.seasonId,
      season: Number(row.seasonYear ?? 0),
      fixtureDate: kickoff,
      retentionExpiresAt: asDate(row.retentionExpiresAt),
      live: [
        'LIVE', 'HALFTIME', 'EXTRA_TIME', 'PENALTIES', 'IN_PROGRESS',
        'INPLAY', 'IN_PLAY', 'PLAYING', 'SUSPENDED', 'INTERRUPTED',
      ].includes(normalizedState),
      completed: row.status?.state === 'COMPLETED' || row.status?.isFinal === true,
      status: row.status?.state ?? 'UNKNOWN',
      statusDetail: row.status?.description,
      statusShortDetail: row.status?.shortDescription,
      statusState: row.status?.state,
      ...(Number.isFinite(period) && period > 0 ? { period } : {}),
      clock: row.status?.clock,
      displayClock: row.status?.displayClock,
      homeTeamId: String(home?.teamId ?? ''),
      awayTeamId: String(away?.teamId ?? ''),
      homeScore: finite(home?.score),
      awayScore: finite(away?.score),
      neutralSite: row.neutralSite === true,
      periodScores: row.periodScores ?? [],
      collectedAt,
      sourceUpdatedAt,
      summaryCollectedAt: sourceUpdatedAt,
      payload: {
        status: row.status,
        source: row.source,
        periodScores: row.periodScores ?? [],
      },
    };
  }

  private fixtureTeamSnapshot(competitor: any): Record<string, any> {
    const rawPayload = asRecord(competitor?.rawPayload) ?? {};
    return asRecord(rawPayload.team) ?? rawPayload;
  }

  private toTeamCore(team: any, canonicalTeamId: string, fallbackName: string): PredictionTeamCore {
    return {
      // Fixture participant IDs remain authoritative. Display metadata can be
      // recovered from the team record or embedded scoreboard team snapshot.
      id: canonicalTeamId,
      name: String(team?.displayName ?? team?.name ?? team?.shortName ?? fallbackName),
      abbreviation: typeof team?.abbreviation === 'string' ? team.abbreviation : undefined,
      logo: typeof team?.logo === 'string' ? team.logo : undefined,
      country: typeof team?.country === 'string' ? team.country : undefined,
    };
  }

  /** Prefer the target season; use the latest same-competition rolling form when needed. */
  private selectForm(
    forms: SportsTeamFormRecord[],
    fixture: SportsFixtureRecord,
  ): SportsTeamFormRecord | null {
    const sameCompetition = forms.filter((item) =>
      !item.competitionId || item.competitionId === fixture.competitionId,
    );
    const exactSeason = fixture.seasonId
      ? sameCompetition.filter((item) => item.seasonId === fixture.seasonId)
      : sameCompetition;
    const candidates = exactSeason.length ? exactSeason : sameCompetition;

    return [...candidates].sort((left, right) =>
      new Date(right.computedAt).getTime() - new Date(left.computedAt).getTime(),
    )[0] ?? null;
  }

  private toStandingsSnapshot(
    value: unknown,
    competitionId: string,
    seasonId: string | undefined,
  ): PredictionStandingsSnapshot | null {
    if (!Array.isArray(value) || !seasonId) return null;

    const entries = value.flatMap((candidate): PredictionStandingEntry[] => {
      const row = asRecord(candidate);
      if (!row) return [];
      const metrics = asRecord(row.metrics) ?? {};
      const teamId = String(row.teamId ?? '').trim();
      if (!teamId) return [];

      const played = finite(row.played) ?? finite(metrics.played) ?? finite(row.sourceFixtureCount) ?? 0;
      const won = finite(row.won) ?? finite(metrics.won) ?? 0;
      const drawn = finite(row.drawn) ?? finite(metrics.drawn) ?? 0;
      const lost = finite(row.lost) ?? finite(metrics.lost) ?? 0;
      const goalsFor = finite(row.goalsFor) ?? finite(metrics.goalsFor) ?? 0;
      const goalsAgainst = finite(row.goalsAgainst) ?? finite(metrics.goalsAgainst) ?? 0;
      const goalDifferenceValue = Number(row.goalDifference ?? metrics.goalDifference);
      const goalDifference = Number.isFinite(goalDifferenceValue)
        ? goalDifferenceValue
        : goalsFor - goalsAgainst;
      const points = finite(row.points) ?? finite(metrics.points) ?? 0;
      const position = finite(row.position);

      return [{
        teamId,
        ...(position !== undefined ? { position } : {}),
        played,
        won,
        drawn,
        lost,
        goalsFor,
        goalsAgainst,
        goalDifference,
        points,
      }];
    });

    const computedAt = this.latestDate(value.map((candidate) => {
      const row = asRecord(candidate);
      return row?.calculatedAt ?? row?.computedAt;
    }));

    return { competitionId, seasonId, entries, computedAt };
  }

  private latestDate(values: unknown[]): Date | null {
    return values
      .map(asDate)
      .filter((item): item is Date => item !== null)
      .sort((left, right) => right.getTime() - left.getTime())[0] ?? null;
  }
}


