import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { SportsLeague } from '../schemas/domain/league.schema';
import { SportsFixture } from '../schemas/domain/fixture.schema';
import { SportsMatchFacts } from '../schemas/domain/match-facts.schema';
import { SportsMatchSummary } from '../schemas/domain/match-summary.schema';
import { SportsTeamPerformance } from '../schemas/domain/team-performance.schema';
import { SportsHeadToHead } from '../schemas/derived/head-to-head.schema';
import { SportsOfficialStandings } from '../schemas/derived/official-standings.schema';
import { SportsTeamForm } from '../schemas/derived/team-form.schema';
import { SportsTeamHomeAwayRecordModel } from '../schemas/derived/team-home-away-record.schema';
import { SportsTeamScoringRecordModel } from '../schemas/derived/team-scoring-record.schema';
import { SportsTeamStatisticsAggregate } from '../schemas/derived/team-statistics-aggregate.schema';
import { SportsCompetitionScoringTotals } from '../schemas/derived/competition-scoring-totals.schema';
import { SportsPlayerEventTotals } from '../schemas/derived/player-event-totals.schema';

type Query = Record<string, any>;

@Injectable()
export class SportsDomainReadService {
  constructor(
    @InjectModel(SportsLeague.name) private readonly leagueModel: Model<any>,
    @InjectModel(SportsFixture.name) private readonly fixtureModel: Model<any>,
    @InjectModel(SportsMatchFacts.name) private readonly factsModel: Model<any>,
    @InjectModel(SportsMatchSummary.name) private readonly summaryModel: Model<any>,
    @InjectModel(SportsTeamPerformance.name) private readonly performanceModel: Model<any>,
    @InjectModel(SportsHeadToHead.name) private readonly headToHeadModel: Model<any>,
    @InjectModel(SportsOfficialStandings.name) private readonly standingsModel: Model<any>,
    @InjectModel(SportsTeamForm.name) private readonly teamFormModel: Model<any>,
    @InjectModel(SportsTeamHomeAwayRecordModel.name) private readonly homeAwayModel: Model<any>,
    @InjectModel(SportsTeamScoringRecordModel.name) private readonly teamScoringModel: Model<any>,
    @InjectModel(SportsTeamStatisticsAggregate.name) private readonly teamStatisticsModel: Model<any>,
    @InjectModel(SportsCompetitionScoringTotals.name) private readonly competitionScoringModel: Model<any>,
    @InjectModel(SportsPlayerEventTotals.name) private readonly playerTotalsModel: Model<any>,
  ) {}

  async countCompetitions(query: Query = {}): Promise<number> {
    return this.leagueModel.countDocuments(this.leagueFilter(query)).exec();
  }

  async getCompetitions(query: Query = {}): Promise<any[]> {
    const rows = await this.leagueModel.find(this.leagueFilter(query))
      .sort({ name: 1, id: 1 }).limit(this.limit(query.limit, 250, 1000))
      .select('-_id -rawPayload').lean().exec();
    return rows.map((row: any) => this.toCompetition(row));
  }

  async getCompetition(id: string): Promise<any | null> {
    const row = await this.leagueModel.findOne({ $or: [{ id }, { espnId: id }, { slug: id }] })
      .select('-_id -rawPayload').lean().exec();
    return row ? this.toCompetition(row) : null;
  }

  async getCompetitionsByIdentifiers(ids: string[]): Promise<any[]> {
    const values = this.identifiers(ids);
    if (!values.length) return [];
    const rows = await this.leagueModel.find({ $or: [{ id: { $in: values } }, { espnId: { $in: values } }, { slug: { $in: values } }] })
      .select('-_id -rawPayload').lean().exec();
    return rows.map((row: any) => this.toCompetition(row));
  }

  /** Minimal batch projection for queue prioritisation; avoids loading season arrays. */
  async getCompetitionRegionsByIdentifiers(
    ids: string[],
  ): Promise<Array<{ id: string; region?: string }>> {
    const values = this.identifiers(ids);
    if (!values.length) return [];
    return this.leagueModel.find({
      $or: [
        { id: { $in: values } },
        { espnId: { $in: values } },
        { slug: { $in: values } },
      ],
    }).select('id region').lean().exec();
  }

  async getSeasons(competitionId?: string): Promise<any[]> {
    const filter = competitionId ? { id: competitionId } : {};
    const leagues = await this.leagueModel.find(filter).select('id seasons').lean().exec();
    return leagues.flatMap((league: any) => (league.seasons ?? []).map((season: any) => ({
      ...season, competitionId: league.id, espnId: season.espnId ?? season.id,
    }))).sort((a: any, b: any) => Number(b.year) - Number(a.year));
  }

  async getSeason(seasonId: string): Promise<any | null> {
    const row = await this.leagueModel.findOne({ 'seasons.id': seasonId })
      .select('id seasons').lean().exec();
    const season = row?.seasons?.find((item: any) => item.id === seasonId);
    return season ? { ...season, competitionId: row.id, espnId: season.espnId ?? season.id } : null;
  }

  async getTeams(query: Query = {}): Promise<any[]> {
    const filter: Query = {};
    if (query.leagueId) filter.competitionId = String(query.leagueId).trim();
    if (query.country) filter['competitors.teamIdentity.country'] = new RegExp(this.escape(query.country), 'i');
    if (query.search?.trim()) {
      const re = new RegExp(this.escape(query.search.trim()), 'i');
      filter.$or = ['competitors.teamIdentity.name', 'competitors.teamIdentity.displayName',
        'competitors.teamIdentity.shortName', 'competitors.teamIdentity.abbreviation'].map((field) => ({ [field]: re }));
    }
    const fixtures = await this.fixtureModel.find(filter).sort({ kickoffAt: -1 })
      .limit(500).select('competitionId competitors source createdAt updatedAt').lean().exec();
    const map = new Map<string, any>();
    for (const fixture of fixtures) for (const competitor of fixture.competitors ?? []) {
      const identity = competitor.teamIdentity ?? {};
      if (!competitor.teamId) continue;
      const old = map.get(competitor.teamId) ?? {};
      map.set(competitor.teamId, {
        id: competitor.teamId, espnId: identity.espnId ?? competitor.espnCompetitorId ?? competitor.teamId,
        leagueIds: [...new Set([...(old.leagueIds ?? []), fixture.competitionId])],
        name: identity.name ?? identity.displayName ?? old.name ?? competitor.teamId,
        displayName: identity.displayName ?? identity.name ?? old.displayName,
        shortName: identity.shortName ?? old.shortName, abbreviation: identity.abbreviation ?? old.abbreviation,
        slug: identity.slug ?? old.slug, logo: identity.logo ?? old.logo, country: identity.country ?? old.country,
        location: identity.location ?? old.location, primaryColor: identity.primaryColor ?? old.primaryColor,
        alternateColor: identity.alternateColor ?? old.alternateColor,
        identitySource: 'FIXTURE_SNAPSHOT',
        source: fixture.source, createdAt: fixture.createdAt, updatedAt: fixture.updatedAt,
      });
    }
    const values = [...map.values()];
    return values.filter((team) => !query.search || [team.name, team.displayName, team.abbreviation].some((v) => String(v ?? '').toLowerCase().includes(String(query.search).toLowerCase())))
      .filter((team) => !query.country || String(team.country ?? '').toLowerCase().includes(String(query.country).toLowerCase()))
      .slice(0, this.limit(query.limit, 250, 1000));
  }

  async getTeam(teamId: string): Promise<any | null> {
    return (await this.getTeamsByIdentifiers([teamId]))[0] ?? null;
  }

  async getTeamsByIdentifiers(ids: string[]): Promise<any[]> {
    const values = this.identifiers(ids);
    if (!values.length) return [];
    const fixtures = await this.fixtureModel.find({ 'competitors.teamId': { $in: values } })
      .sort({ kickoffAt: -1 }).limit(1000).select('competitionId competitors source createdAt updatedAt').lean().exec();
    const map = new Map<string, any>();
    for (const fixture of fixtures) for (const competitor of fixture.competitors ?? []) {
      if (!values.includes(String(competitor.teamId))) continue;
      const identity = competitor.teamIdentity ?? {};
      if (!map.has(competitor.teamId)) map.set(competitor.teamId, {
        id: competitor.teamId, espnId: identity.espnId ?? competitor.espnCompetitorId ?? competitor.teamId,
        leagueIds: [fixture.competitionId], name: identity.name ?? identity.displayName ?? competitor.teamId,
        displayName: identity.displayName ?? identity.name, shortName: identity.shortName,
        abbreviation: identity.abbreviation, slug: identity.slug, logo: identity.logo,
        country: identity.country, location: identity.location, primaryColor: identity.primaryColor,
        alternateColor: identity.alternateColor, identitySource: 'FIXTURE_SNAPSHOT',
        source: fixture.source, createdAt: fixture.createdAt, updatedAt: fixture.updatedAt,
      });
      else {
        const item = map.get(competitor.teamId);
        if (!item.leagueIds.includes(fixture.competitionId)) item.leagueIds.push(fixture.competitionId);
      }
    }
    return values.map((id) => map.get(id)).filter(Boolean);
  }

  async getFixture(id: string): Promise<any | null> {
    return this.fixtureModel.findOne({ $or: [{ id }, { espnEventId: id }] })
      .select('-_id -rawPayload -competitors.rawPayload').lean().exec();
  }

  async getFixturesByIdentifiers(ids: string[]): Promise<any[]> {
    const values = this.identifiers(ids);
    if (!values.length) return [];
    return this.fixtureModel.find({ $or: [{ id: { $in: values } }, { espnEventId: { $in: values } }] })
      .select('-_id -rawPayload -competitors.rawPayload').lean().exec();
  }

  private fixtureFilter(query: Query): Query {
    const filter: Query = {};
    if (query.competitionId) filter.competitionId = query.competitionId;
    if (query.seasonId) filter.seasonId = query.seasonId;
    if (query.state) filter['status.state'] = query.state;
    if (query.teamId) filter['competitors.teamId'] = query.teamId;
    if (query.from || query.to) filter.kickoffAt = {
      ...(query.from ? { $gte: query.from } : {}), ...(query.to ? { $lte: query.to } : {}),
    };
    if (query.retainedOnly) filter.$or = [
      { retentionExpiresAt: { $gt: new Date() } },
      { retentionExpiresAt: { $exists: false } }, { retentionExpiresAt: null },
    ];
    return filter;
  }

  async countFixtures(query: Query = {}): Promise<number> {
    return this.fixtureModel.countDocuments(this.fixtureFilter(query)).exec();
  }

  async getFixtures(query: Query = {}): Promise<any> {
    const limit = this.limit(query.limit, 100, 500);
    const direction = query.sortOrder === 'ASC' ? 1 : -1;
    const filter = this.fixtureFilter(query);
    if (query.cursor) {
      const cursor = this.decodeCursor(query.cursor);
      if (!cursor) throw new Error('Invalid fixture cursor.');
      const op = direction === 1 ? '$gt' : '$lt';
      filter.$and = [...(filter.$and ?? []), { $or: [
        { kickoffAt: { [op]: cursor.kickoffAt } },
        { kickoffAt: cursor.kickoffAt, id: { [op]: cursor.id } },
      ] }];
    }
    const rows = await this.fixtureModel.find(filter).sort({ kickoffAt: direction, id: direction })
      .limit(limit + 1).select('-_id -rawPayload -competitors.rawPayload').lean().exec();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    return { items, nextCursor: hasMore && last ? this.encodeCursor({ kickoffAt: new Date(last.kickoffAt).toISOString(), id: last.id }) : undefined };
  }

  /**
   * Builds the response context from already-loaded fixture documents.
   * Keeping this separate lets getMatch reuse its fixture read instead of
   * issuing the same fixture query a second time.
   */
  private async buildFixtureContexts(fixtures: any[]): Promise<any[]> {
    if (!fixtures.length) return [];

    const competitionIds = this.identifiers(fixtures.map((f: any) => f.competitionId));
    const teamIds = this.identifiers(fixtures.flatMap((f: any) => (f.competitors ?? []).map((c: any) => c.teamId)));

    const [leagues, teams] = await Promise.all([
      competitionIds.length
        ? this.leagueModel.find({ id: { $in: competitionIds } }).select('-_id -rawPayload').lean().exec()
        : Promise.resolve([]),
      this.getTeamsByIdentifiers(teamIds),
    ]);

    const leagueMap = new Map(leagues.map((row: any) => [row.id, this.toCompetition(row)]));
    const teamMap = new Map(teams.map((row: any) => [row.id, row]));
    const leagueById = new Map(leagues.map((row: any) => [row.id, row]));

    return fixtures.map((fixture: any) => {
      const competitors = fixture.competitors ?? [];
      const home = competitors.find((c: any) => c.homeAway === 'HOME');
      const away = competitors.find((c: any) => c.homeAway === 'AWAY');
      const season = leagueById.get(fixture.competitionId)?.seasons?.find((s: any) => s.id === fixture.seasonId);

      return {
        fixture,
        competition: leagueMap.get(fixture.competitionId) ?? null,
        season: season ? { ...season, competitionId: fixture.competitionId } : null,
        homeTeam: this.teamReadModel(home, teamMap.get(home?.teamId)),
        awayTeam: this.teamReadModel(away, teamMap.get(away?.teamId)),
      };
    });
  }

  async getFixtureContexts(ids: string[]): Promise<any[]> {
    const fixtures = await this.getFixturesByIdentifiers(ids);
    return this.buildFixtureContexts(fixtures);
  }

  async getMatch(id: string): Promise<any | null> {
    const fixture = await this.getFixture(id);
    if (!fixture) return null;

    // Run independent reads concurrently and reuse the already-loaded fixture.
    const [context, facts, summary] = await Promise.all([
      this.buildFixtureContexts([fixture]),
      this.factsModel.findOne({ fixtureId: fixture.id }).select('-_id').lean().exec(),
      this.summaryModel.findOne({ fixtureId: fixture.id })
        .select('fixtureId espnEventId payloadHash revision endpoint firstCollectedAt lastCollectedAt')
        .lean().exec(),
    ]);

    return {
      ...(context[0] ?? { fixture, competition: null, season: null, homeTeam: null, awayTeam: null }),
      timeline: [],
      latestOdds: null,
      matchFacts: facts ?? null,
      matchSummary: summary ?? null,
    };
  }

  /**
   * Bounded batch read of normalized Summary facts for historical fixtures.
   * Prediction consumes period-score facts from this projection without making
   * one database request per historical match or loading the raw Summary blob.
   */
  async getMatchFactsForFixtures(fixtureIds: string[]): Promise<Array<Record<string, any>>> {
    const ids = this.identifiers(fixtureIds).slice(0, 300);
    if (!ids.length) return [];
    return this.factsModel
      .find({ fixtureId: { $in: ids } })
      .select('fixtureId periodScores sectionStatus revision normalizedAt')
      .lean()
      .exec();
  }

  async getTeamData(
    teamId: string,
    limit = 10,
    competitionId?: string,
    seasonId?: string,
  ): Promise<any> {
    const boundedLimit = this.limit(limit, 10, 50);
    const [team, performance, fixtures] = await Promise.all([
      this.getTeam(teamId),
      this.performanceModel.findOne({ teamId }).lean().exec(),
      this.fixtureModel.find({ 'competitors.teamId': teamId, ...(competitionId ? { competitionId } : {}), ...(seasonId ? { seasonId } : {}) })
        .sort({ kickoffAt: -1 }).limit(boundedLimit).select('-_id -rawPayload').lean().exec(),
    ]);
    return { team, form: performance?.form?.last10 ?? performance?.form?.last5 ?? [], recentFixtures: fixtures };
  }

  async getTeamForm(teamId: string, competitionId?: string, seasonId?: string): Promise<any[]> {
    const filter: Query = { teamId };
    if (competitionId) filter.competitionId = competitionId;
    if (seasonId) filter.seasonId = seasonId;
    const row = await this.teamFormModel.findOne(filter).sort({ computedAt: -1 })
      .lean().exec();
    return Array.isArray(row?.results) ? row.results : [];
  }

  async getTeamScoringRecord(
    teamId: string,
    competitionId: string,
    seasonId: string,
    scope?: 'HOME' | 'AWAY',
  ): Promise<any> {
    const filter = { teamId, competitionId, seasonId };
    const scoring = await this.teamScoringModel.findOne(filter).lean().exec();
    if (!scoring || !scope) return scoring;

    // Odds requests the team's historical scoring from the venue relevant to
    // the upcoming fixture. The separate home/away projection is the canonical
    // source for that split, while the scoring row retains season-wide metrics.
    const venueRecord = await this.homeAwayModel.findOne(filter).lean().exec();
    const split = scope === 'HOME' ? venueRecord?.home : venueRecord?.away;
    const fixturesPlayed = Math.max(0, Number(split?.played ?? 0));
    const goalsFor = Math.max(0, Number(split?.goalsFor ?? 0));
    const goalsAgainst = Math.max(0, Number(split?.goalsAgainst ?? 0));
    return {
      ...scoring,
      scope,
      fixturesPlayed,
      goalsFor,
      goalsAgainst,
      averageGoalsFor: fixturesPlayed ? goalsFor / fixturesPlayed : 0,
      averageGoalsAgainst: fixturesPlayed ? goalsAgainst / fixturesPlayed : 0,
      venueRecord: split ?? null,
    };
  }

  async getTeamHomeAwayRecord(teamId: string, competitionId: string, seasonId: string): Promise<any> {
    return this.homeAwayModel.findOne({ teamId, competitionId, seasonId }).lean().exec();
  }

  async getCompetitionScoringTotals(competitionId: string, seasonId: string): Promise<any> {
    return this.competitionScoringModel.findOne({ competitionId, seasonId }).lean().exec();
  }

  async getTeamStatisticsAggregate(
    teamId: string,
    competitionId: string,
    seasonId: string,
    scope?: 'HOME' | 'AWAY',
  ): Promise<any> {
    const aggregate = await this.teamStatisticsModel.findOne({ teamId, competitionId, seasonId }).lean().exec();
    if (!aggregate || !scope) return aggregate;
    const selected = scope === 'HOME' ? aggregate.homeStatistics : aggregate.awayStatistics;
    return {
      ...aggregate,
      scope,
      statistics: Array.isArray(selected) ? selected : [],
      selectedStatistics: Array.isArray(selected) ? selected : [],
    };
  }

  async getHeadToHead(teamAId: string, teamBId: string, competitionId?: string): Promise<any> {
    const pair = [String(teamAId ?? '').trim(), String(teamBId ?? '').trim()].sort((a, b) => a.localeCompare(b));
    if (!pair[0] || !pair[1] || pair[0] === pair[1]) return null;
    const id = competitionId?.trim()
      ? `h2h:competition:${competitionId.trim()}:${pair[0]}:${pair[1]}`
      : `h2h:global:${pair[0]}:${pair[1]}`;
    return this.headToHeadModel.findOne({ id }).lean().exec();
  }

  async getPlayerEventTotals(playerId: string, competitionId: string, seasonId: string): Promise<any> {
    return this.playerTotalsModel.findOne({ playerId, competitionId, seasonId }).lean().exec();
  }

  async getStandings(competitionId: string, seasonId: string): Promise<any> {
    return this.standingsModel.findOne({ competitionId, seasonId, status: 'AVAILABLE', isComplete: true }).lean().exec();
  }

  async getMatchTimeline(_fixtureId: string): Promise<any[]> { return []; }
  async getMatchOdds(_fixtureId: string): Promise<any | null> { return null; }
  async getMatchOddsHistory(_fixtureId: string, _limit = 20): Promise<any[]> { return []; }

  private leagueFilter(query: Query): Query {
    const filter: Query = {};
    if (query.activeOnly !== undefined) filter.isActive = query.activeOnly;
    if (query.region) filter.region = query.region;
    if (query.type) filter.type = query.type;
    if (query.search?.trim()) filter.$or = [
      { name: new RegExp(this.escape(query.search), 'i') },
      { displayName: new RegExp(this.escape(query.search), 'i') },
      { abbreviation: new RegExp(this.escape(query.search), 'i') },
    ];
    return filter;
  }

  private toCompetition(row: any): any {
    const current = (row.seasons ?? []).find((s: any) => s.isCurrent) ?? (row.seasons ?? []).slice().sort((a: any, b: any) => Number(b.year) - Number(a.year))[0];
    return {
      ...row, currentSeasonId: current?.id, currentSeasonYear: current?.year,
      currentSeasonStartDate: current?.startDate, currentSeasonEndDate: current?.endDate,
    };
  }

  private teamReadModel(competitor: any, team: any): any {
    if (!competitor) return null;
    const identity = competitor.teamIdentity ?? {};
    const base = team ?? {};
    const merged = {
      ...base, id: competitor.teamId,
      espnId: base.espnId ?? identity.espnId ?? competitor.espnCompetitorId ?? competitor.teamId,
      name: base.name ?? identity.name ?? identity.displayName ?? competitor.teamId,
      displayName: base.displayName ?? identity.displayName ?? identity.name,
      shortName: base.shortName ?? identity.shortName, abbreviation: base.abbreviation ?? identity.abbreviation,
      logo: base.logo ?? identity.logo, country: base.country ?? identity.country,
      location: base.location ?? identity.location, slug: base.slug ?? identity.slug,
      primaryColor: base.primaryColor ?? identity.primaryColor, alternateColor: base.alternateColor ?? identity.alternateColor,
      identitySource: 'FIXTURE_SNAPSHOT', missingFields: ['name', 'logo'].filter((key) => !((base as any)[key] ?? (identity as any)[key])),
    };
    return merged;
  }

  private identifiers(values: unknown[]): string[] {
    return [...new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean))];
  }

  private limit(value: unknown, fallback: number, max: number): number {
    const parsed = Number(value ?? fallback);
    return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
  }

  private escape(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private encodeCursor(value: { kickoffAt: string; id: string }): string {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
  }

  private decodeCursor(value: string): { kickoffAt: Date; id: string } | null {
    try {
      const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      const kickoffAt = new Date(parsed.kickoffAt);
      if (!Number.isFinite(kickoffAt.getTime()) || typeof parsed.id !== 'string') return null;
      return { kickoffAt, id: parsed.id };
    } catch {
      return null;
    }
  }
}

