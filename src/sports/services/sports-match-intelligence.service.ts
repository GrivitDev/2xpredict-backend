import {
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomUUID } from 'node:crypto';

import { SportsFixture } from '../schemas/domain/fixture.schema';
import { SportsMatchSummary } from '../schemas/domain/match-summary.schema';
import { SportsMatchFacts } from '../schemas/domain/match-facts.schema';
import { SportsLeague } from '../schemas/domain/league.schema';
import { SportsTeamPerformance } from '../schemas/domain/team-performance.schema';
import { SportsHeadToHead } from '../schemas/derived/head-to-head.schema';
import { SportsTeamForm } from '../schemas/derived/team-form.schema';
import { SportsTeamHomeAwayRecordModel } from '../schemas/derived/team-home-away-record.schema';
import { SportsTeamScoringRecordModel } from '../schemas/derived/team-scoring-record.schema';
import { SportsTeamStatisticsAggregate } from '../schemas/derived/team-statistics-aggregate.schema';
import { SportsCompetitionScoringTotals } from '../schemas/derived/competition-scoring-totals.schema';
import { SportsMatchIntelligenceState } from '../schemas/operations/sports-match-intelligence-state.schema';
import { SportsMatchIntelligenceFixture } from '../schemas/operations/sports-match-intelligence-fixture.schema';
import {
  SPORTS_INTELLIGENCE_LIMITS,
  buildMatchIntelligenceContribution,
  fixtureRevisionMarker,
  hashIntelligenceContribution,
  sportsIntelligenceIsFinal,
  toFormResult,
  type SportsIntelligenceHeadToHeadContribution,
  type SportsIntelligenceTeamContribution,
  type SportsMatchIntelligenceContribution,
} from '../utils/sports-match-intelligence.utils';

const STATE_KEY = 'sports-match-intelligence-v1';
const LEASE_MS = 10 * 60_000;
const MAX_RECENT_FAILURE_MESSAGE = 1_000;
const CAS_ATTEMPTS = 12;
const H2H_DETAIL_LIMIT = SPORTS_INTELLIGENCE_LIMITS.headToHeadRecentLimit;

type IntelligenceState = {
  key: string;
  status: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  phase: 'TEAM_PERFORMANCE' | 'HEAD_TO_HEAD' | 'COMPLETE';
  resetDone?: boolean;
  historicalCursorKickoffAt?: Date;
  historicalCursorFixtureId?: string;
  historicalTotal?: number;
  historicalProcessed?: number;
  teamsTotal?: number;
  teamsProcessed?: number;
  headToHeadPairsProcessed?: number;
  startedAt?: Date;
  completedAt?: Date;
  heartbeatAt?: Date;
  lastError?: string;
  leaseOwner?: string;
  leaseExpiresAt?: Date;
  pendingFixtureIds?: string[];
};

type MetricSample = { value: number; providerKey: string; unit?: string };
type MetricSampleMap = Record<string, Record<string, MetricSample>>;
type NumericSampleMap = Record<string, Record<string, number>>;

const asRecord = (value: unknown): Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : {};

const toNumber = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? {})) as T;

const sum = (rows: unknown[], field: string): number =>
  rows.reduce<number>((total, row) => total + toNumber(asRecord(row)[field]), 0);

const dateSortDesc = (a: Record<string, any>, b: Record<string, any>): number =>
  new Date(b.kickoffAt).getTime() - new Date(a.kickoffAt).getTime()
  || String(b.fixtureId).localeCompare(String(a.fixtureId));

function withFixtureSample(
  previous: MetricSampleMap,
  fixtureId: string,
  oldValues: Record<string, { value: number; providerKey: string; unit?: string }>,
  newValues: Record<string, { value: number; providerKey: string; unit?: string }>,
): MetricSampleMap {
  const next = clone(previous);
  for (const key of new Set([...Object.keys(oldValues), ...Object.keys(newValues)])) {
    next[key] ??= {};
    delete next[key][fixtureId];
    const value = newValues[key];
    if (value && Number.isFinite(value.value)) next[key][fixtureId] = value;
    if (!Object.keys(next[key]).length) delete next[key];
  }
  return next;
}

function withNumericFixtureSample(
  previous: NumericSampleMap,
  fixtureId: string,
  oldValues: Record<string, number>,
  newValues: Record<string, number>,
): NumericSampleMap {
  const next = clone(previous);
  for (const key of new Set([...Object.keys(oldValues), ...Object.keys(newValues)])) {
    next[key] ??= {};
    delete next[key][fixtureId];
    const value = newValues[key];
    if (typeof value === 'number' && Number.isFinite(value)) next[key][fixtureId] = value;
    if (!Object.keys(next[key]).length) delete next[key];
  }
  return next;
}

function aggregateNumericSamples(samples: NumericSampleMap): Record<string, any> {
  const output: Record<string, any> = {};
  for (const [key, row] of Object.entries(samples)) {
    const values = Object.values(row).filter(Number.isFinite).sort((a, b) => a - b);
    if (!values.length) continue;
    const total = values.reduce((a, b) => a + b, 0);
    const average = total / values.length;
    const variance = values.length > 1
      ? values.reduce((acc, value) => acc + ((value - average) ** 2), 0) / (values.length - 1)
      : null;
    output[key] = {
      sampleCount: values.length,
      total,
      average,
      variance,
      minimum: values[0],
      maximum: values[values.length - 1],
    };
  }
  return output;
}

function aggregateMetricSamples(samples: MetricSampleMap): Array<Record<string, any>> {
  const output: Array<Record<string, any>> = [];
  for (const [key, row] of Object.entries(samples)) {
    const values = Object.values(row).filter((item) => Number.isFinite(item.value));
    if (!values.length) continue;
    const numbers = values.map((item) => item.value).sort((a, b) => a - b);
    const total = numbers.reduce((a, b) => a + b, 0);
    const average = total / numbers.length;
    const variance = numbers.length > 1
      ? numbers.reduce((acc, value) => acc + ((value - average) ** 2), 0) / (numbers.length - 1)
      : null;
    const first = values[0];
    output.push({
      key,
      name: first.providerKey || key,
      unit: first.unit,
      sampleSize: numbers.length,
      total,
      average,
      variance,
      minimum: numbers[0],
      maximum: numbers[numbers.length - 1],
    });
  }
  return output.sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

function applyTeamMatchCounters(
  current: Record<string, any>,
  oldValue?: SportsIntelligenceTeamContribution,
  newValue?: SportsIntelligenceTeamContribution,
): Record<string, number> {
  const fields = ['played', 'withScore', 'won', 'drawn', 'lost', 'goalsFor', 'goalsAgainst'] as const;
  const output: Record<string, number> = {};
  const base = asRecord(current);
  for (const field of fields) {
    const oldAmount = field === 'played' ? (oldValue ? 1 : 0)
      : field === 'withScore' ? (oldValue?.hasScore ? 1 : 0)
      : field === 'won' ? (oldValue?.result === 'W' ? 1 : 0)
      : field === 'drawn' ? (oldValue?.result === 'D' ? 1 : 0)
      : field === 'lost' ? (oldValue?.result === 'L' ? 1 : 0)
      : toNumber(oldValue?.[field as 'goalsFor' | 'goalsAgainst']);
    const newAmount = field === 'played' ? (newValue ? 1 : 0)
      : field === 'withScore' ? (newValue?.hasScore ? 1 : 0)
      : field === 'won' ? (newValue?.result === 'W' ? 1 : 0)
      : field === 'drawn' ? (newValue?.result === 'D' ? 1 : 0)
      : field === 'lost' ? (newValue?.result === 'L' ? 1 : 0)
      : toNumber(newValue?.[field as 'goalsFor' | 'goalsAgainst']);
    output[field] = Math.max(0, toNumber(base[field]) - oldAmount + newAmount);
  }
  return output;
}

function applyHomeAwayCounters(
  current: Record<string, any>,
  oldValue?: SportsIntelligenceTeamContribution,
  newValue?: SportsIntelligenceTeamContribution,
): Record<string, number> {
  const fields = ['played', 'won', 'drawn', 'lost', 'goalsFor', 'goalsAgainst'] as const;
  const output: Record<string, number> = {};
  for (const field of fields) {
    const oldAmount = !oldValue || !oldValue.hasScore ? 0
      : field === 'played' ? 1
      : field === 'won' ? Number(oldValue.result === 'W')
      : field === 'drawn' ? Number(oldValue.result === 'D')
      : field === 'lost' ? Number(oldValue.result === 'L')
      : toNumber(oldValue[field as 'goalsFor' | 'goalsAgainst']);
    const newAmount = !newValue || !newValue.hasScore ? 0
      : field === 'played' ? 1
      : field === 'won' ? Number(newValue.result === 'W')
      : field === 'drawn' ? Number(newValue.result === 'D')
      : field === 'lost' ? Number(newValue.result === 'L')
      : toNumber(newValue[field as 'goalsFor' | 'goalsAgainst']);
    output[field] = Math.max(0, toNumber(current[field]) - oldAmount + newAmount);
  }
  return output;
}

function splitMetricSamples(
  contributions: SportsIntelligenceTeamContribution[],
  fixtureId: string,
): MetricSampleMap {
  const output: MetricSampleMap = {};
  for (const contribution of contributions) {
    for (const [key, metric] of Object.entries(contribution.ownStatistics ?? {})) {
      output[key] ??= {};
      output[key][fixtureId] = {
        value: metric.value,
        providerKey: metric.providerKey,
        unit: metric.unit,
      };
    }
  }
  return output;
}

function contributionByTeam(
  contribution?: SportsMatchIntelligenceContribution | null,
): Map<string, SportsIntelligenceTeamContribution> {
  return new Map((contribution?.teamContributions ?? []).map((row) => [row.teamId, row]));
}

function seasonKey(value?: string): string {
  return String(value || 'unknown-season');
}

@Injectable()
export class SportsMatchIntelligenceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SportsMatchIntelligenceService.name);
  private readonly instanceId = `sports-intelligence:${process.env.HOSTNAME ?? 'node'}:${randomUUID()}`;
  private running = false;
  private stopped = false;
  private recoveryTimer?: ReturnType<typeof setInterval>;

  constructor(
    @InjectModel(SportsFixture.name) private readonly fixtureModel: Model<any>,
    @InjectModel(SportsLeague.name) private readonly leagueModel: Model<any>,
    @InjectModel(SportsMatchSummary.name) private readonly summaryModel: Model<any>,
    @InjectModel(SportsMatchFacts.name) private readonly factsModel: Model<any>,
    @InjectModel(SportsTeamPerformance.name) private readonly teamPerformanceModel: Model<any>,
    @InjectModel(SportsHeadToHead.name) private readonly headToHeadModel: Model<any>,
    @InjectModel(SportsTeamForm.name) private readonly teamFormModel: Model<any>,
    @InjectModel(SportsTeamHomeAwayRecordModel.name) private readonly homeAwayModel: Model<any>,
    @InjectModel(SportsTeamScoringRecordModel.name) private readonly teamScoringModel: Model<any>,
    @InjectModel(SportsTeamStatisticsAggregate.name) private readonly teamStatisticsModel: Model<any>,
    @InjectModel(SportsCompetitionScoringTotals.name) private readonly competitionScoringModel: Model<any>,
    @InjectModel(SportsMatchIntelligenceState.name) private readonly stateModel: Model<any>,
    @InjectModel(SportsMatchIntelligenceFixture.name) private readonly fixtureLedgerModel: Model<any>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.recoveryTimer = setInterval(() => void this.recoverExpiredRun(), 30_000);
    this.recoveryTimer.unref?.();
    await this.recoverExpiredRun();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
  }

  async getStatus(): Promise<Record<string, unknown>> {
    const [state, teamProfiles, globalPairs, scopedPairs, ledgerCount, completedFixtures, normalizedFacts] = await Promise.all([
      this.stateModel.findOne({ key: STATE_KEY }).select('-_id').lean().exec() as Promise<IntelligenceState | null>,
      this.teamPerformanceModel.countDocuments({}).exec(),
      this.headToHeadModel.countDocuments({ id: /^h2h:global:/ }).exec(),
      this.headToHeadModel.countDocuments({ id: /^h2h:competition:/ }).exec(),
      this.fixtureLedgerModel.countDocuments({ status: 'APPLIED' }).exec(),
      this.fixtureModel.countDocuments({ $or: [{ 'status.isFinal': true }, { 'status.state': 'COMPLETED' }] }).exec(),
      this.factsModel.countDocuments({}).exec(),
    ]);
    return {
      status: state?.status ?? 'NOT_STARTED',
      phase: state?.phase ?? 'TEAM_PERFORMANCE',
      progress: {
        historicalProcessed: state?.historicalProcessed ?? 0,
        historicalTotal: state?.historicalTotal ?? 0,
        teamsProcessed: state?.teamsProcessed ?? 0,
        teamsTotal: state?.teamsTotal ?? 0,
        headToHeadPairsProcessed: state?.headToHeadPairsProcessed ?? 0,
        pendingFixtureUpdates: state?.pendingFixtureIds?.length ?? 0,
      },
      counts: {
        teamProfiles,
        globalHeadToHeadPairs: globalPairs,
        competitionHeadToHeadPairs: scopedPairs,
        appliedFixtureContributions: ledgerCount,
        completedFixtures,
        normalizedFacts,
      },
      lookbackDays: SPORTS_INTELLIGENCE_LIMITS.historicalLookbackDays,
      startedAt: state?.startedAt ?? null,
      completedAt: state?.completedAt ?? null,
      heartbeatAt: state?.heartbeatAt ?? null,
      lastError: state?.lastError ?? null,
    };
  }

  async startFullRebuild(): Promise<Record<string, unknown>> {
    await this.ensureState();
    const now = new Date();
    const claimed = await this.stateModel.findOneAndUpdate(
      {
        key: STATE_KEY,
        $or: [
          { status: { $ne: 'RUNNING' } },
          { leaseExpiresAt: { $lte: now } },
          { leaseExpiresAt: { $exists: false } },
        ],
      },
      {
        $set: {
          status: 'RUNNING', phase: 'TEAM_PERFORMANCE', resetDone: false,
          historicalCursorKickoffAt: null, historicalCursorFixtureId: null,
          historicalTotal: 0, historicalProcessed: 0,
          teamsTotal: 0, teamsProcessed: 0, headToHeadPairsProcessed: 0,
          pendingFixtureIds: [], startedAt: now, completedAt: null,
          heartbeatAt: now, lastError: null, leaseOwner: this.instanceId,
          leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
        },
      },
      { returnDocument: 'after' },
    ).lean().exec();
    if (!claimed) throw new ConflictException('A Sports match-intelligence rebuild is already running.');
    void this.runFullRebuild();
    return this.getStatus();
  }

  async resumeFullRebuild(): Promise<Record<string, unknown>> {
    await this.ensureState();
    const now = new Date();
    const claimed = await this.stateModel.findOneAndUpdate(
      {
        key: STATE_KEY,
        status: { $in: ['RUNNING', 'FAILED'] },
        $or: [
          { status: 'FAILED' }, { leaseExpiresAt: { $lte: now } },
          { leaseExpiresAt: null }, { leaseExpiresAt: { $exists: false } },
          { leaseOwner: this.instanceId },
        ],
      },
      {
        $set: {
          status: 'RUNNING', heartbeatAt: now, lastError: null,
          leaseOwner: this.instanceId, leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
        },
      },
      { returnDocument: 'after' },
    ).lean().exec();
    if (!claimed) throw new ConflictException('There is no resumable interrupted Sports match-intelligence rebuild.');
    void this.runFullRebuild();
    return this.getStatus();
  }

  /** Bounded, one-time baseline; subsequent completed matches use fixture deltas only. */
  async rebuildHistoricalIntelligence(): Promise<Record<string, unknown>> {
    await this.ensureState();
    const now = new Date();
    const claimed = await this.stateModel.findOneAndUpdate(
      { key: STATE_KEY, $or: [{ status: { $ne: 'RUNNING' } }, { leaseExpiresAt: { $lte: now } }, { leaseExpiresAt: { $exists: false } }] },
      { $set: {
        status: 'RUNNING', phase: 'TEAM_PERFORMANCE', resetDone: false,
        historicalCursorKickoffAt: null, historicalCursorFixtureId: null,
        historicalTotal: 0, historicalProcessed: 0, teamsTotal: 0, teamsProcessed: 0,
        headToHeadPairsProcessed: 0, pendingFixtureIds: [], startedAt: now,
        completedAt: null, heartbeatAt: now, lastError: null, leaseOwner: this.instanceId,
        leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
      } },
      { returnDocument: 'after' },
    ).lean().exec();
    if (!claimed) throw new ConflictException('A Sports match-intelligence rebuild is already running.');
    await this.runFullRebuild();
    const report = await this.getStatus();
    if (report.status !== 'COMPLETED') {
      throw new Error(`Sports historical intelligence baseline did not complete: ${String(report.lastError ?? report.status)}`);
    }
    return report;
  }

  /** Applies a single completed fixture revision to its affected projections only. */
  async rebuildForFixture(fixtureId: string): Promise<Record<string, unknown>> {
    const id = String(fixtureId ?? '').trim();
    if (!id) return { skipped: 'FIXTURE_ID_REQUIRED' };
    const state = await this.stateModel.findOne({ key: STATE_KEY }).select('status').lean().exec() as IntelligenceState | null;
    if (state?.status === 'RUNNING') {
      await this.stateModel.updateOne({ key: STATE_KEY }, { $addToSet: { pendingFixtureIds: id } }).exec();
      return { fixtureId: id, deferred: true, reason: 'HISTORICAL_REBUILD_IN_PROGRESS' };
    }
    try {
      return await this.applyFixtureRevision(id);
    } catch (error) {
      const message = this.errorMessage(error).slice(0, MAX_RECENT_FAILURE_MESSAGE);
      await this.ensureState();
      await this.stateModel.updateOne(
        { key: STATE_KEY },
        { $addToSet: { pendingFixtureIds: id }, $set: { lastError: message } },
        { upsert: true },
      ).exec();
      this.logger.warn(`Queued an incremental Sports intelligence retry for ${id}: ${message}`);
      return { fixtureId: id, deferred: true, reason: 'INTELLIGENCE_UPDATE_RETRY_QUEUED', lastError: message };
    }
  }

  async getTeamPerformance(teamId: string): Promise<Record<string, unknown> | null> {
    const id = String(teamId ?? '').trim();
    if (!id) return null;
    return this.teamPerformanceModel.findOne({ teamId: id }).select('-_id -__v').lean().exec();
  }

  async getHeadToHead(teamAId: string, teamBId: string, competitionId?: string): Promise<Record<string, unknown> | null> {
    const ids = [String(teamAId ?? '').trim(), String(teamBId ?? '').trim()].sort();
    if (!ids[0] || !ids[1] || ids[0] === ids[1]) return null;
    const id = competitionId?.trim()
      ? `h2h:competition:${competitionId.trim()}:${ids[0]}:${ids[1]}`
      : `h2h:global:${ids[0]}:${ids[1]}`;
    return this.headToHeadModel.findOne({ id }).select('-_id -__v').lean().exec();
  }

  private async ensureState(): Promise<void> {
    await this.stateModel.updateOne(
      { key: STATE_KEY },
      { $setOnInsert: { key: STATE_KEY, status: 'IDLE', phase: 'TEAM_PERFORMANCE', pendingFixtureIds: [] } },
      { upsert: true },
    ).exec();
  }

  private async recoverExpiredRun(): Promise<void> {
    if (this.stopped || this.running) return;
    const state = await this.stateModel.findOne({ key: STATE_KEY })
      .select('status phase leaseExpiresAt pendingFixtureIds')
      .lean().exec() as IntelligenceState | null;
    if (!state) return;
    if (state.status === 'RUNNING') {
      const expiresAt = state.leaseExpiresAt ? new Date(state.leaseExpiresAt).getTime() : 0;
      if (expiresAt > Date.now()) return;
      try { await this.resumeFullRebuild(); }
      catch (error) { this.logger.warn(`Could not recover interrupted Sports intelligence rebuild: ${this.errorMessage(error)}`); }
      return;
    }
    const pending = [...new Set((state.pendingFixtureIds ?? []).map(String).filter(Boolean))];
    if (!pending.length || !['IDLE', 'COMPLETED', 'FAILED'].includes(String(state.status))) return;
    for (const fixtureId of pending.slice(0, SPORTS_INTELLIGENCE_LIMITS.bootstrapBatchSize)) {
      try {
        await this.applyFixtureRevision(fixtureId);
        await this.stateModel.updateOne({ key: STATE_KEY }, { $pull: { pendingFixtureIds: fixtureId } }).exec();
      } catch (error) {
        this.logger.warn(`Incremental intelligence retry failed for ${fixtureId}: ${this.errorMessage(error)}`);
      }
    }
  }

  private async runFullRebuild(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let state = await this.stateModel.findOne({ key: STATE_KEY, leaseOwner: this.instanceId }).lean().exec() as IntelligenceState | null;
      if (!state) return;
      const activeLeagues = await this.leagueModel.find({ isActive: true })
        .select('id slug').lean().exec() as Array<{ id: string; slug?: string }>;
      if (!activeLeagues.length) {
        throw new Error('No leagues with an active season were found; historical aggregates were not reset.');
      }
      if (!state.resetDone) {
        await this.clearDerivedProjections();
        await this.checkpoint({ resetDone: true });
      }

      const cutoff = new Date(Date.now() - SPORTS_INTELLIGENCE_LIMITS.historicalLookbackDays * 24 * 60 * 60_000);
      const competitionIds = activeLeagues.map((row) => String(row.id)).filter(Boolean);
      const completionFilter: Record<string, any> = {
        kickoffAt: { $gte: cutoff },
        competitionId: { $in: competitionIds },
        $or: [{ 'status.isFinal': true }, { 'status.state': 'COMPLETED' }],
      };
      const total = await this.fixtureModel.countDocuments(completionFilter).exec();
      await this.checkpoint({ historicalTotal: total });

      let processed = Number(state.historicalProcessed ?? 0);
      while (!this.stopped) {
        const current = await this.stateModel.findOne({ key: STATE_KEY, leaseOwner: this.instanceId }).lean().exec() as IntelligenceState | null;
        if (!current) throw new Error('Sports intelligence rebuild lease was lost.');
        const cursorKickoff = current.historicalCursorKickoffAt ? new Date(current.historicalCursorKickoffAt) : null;
        const cursorId = String(current.historicalCursorFixtureId ?? '');
        const query: Record<string, any> = { ...completionFilter };
        if (cursorKickoff && cursorId) {
          query.$and = [
            { $or: [{ kickoffAt: { $gt: cursorKickoff } }, { kickoffAt: cursorKickoff, id: { $gt: cursorId } }] },
          ];
        }
        const fixtures = await this.fixtureModel.find(query)
          .select('id espnEventId competitionId seasonId seasonYear kickoffAt completedAt status competitors periodScores updatedAt')
          .sort({ kickoffAt: 1, id: 1 })
          .limit(SPORTS_INTELLIGENCE_LIMITS.bootstrapBatchSize)
          .lean().exec() as Array<Record<string, any>>;
        if (!fixtures.length) break;

        const ids = fixtures.map((row) => String(row.id));
        const [factRows, summaryRows] = await Promise.all([
          this.factsModel.find({ fixtureId: { $in: ids } }).lean().exec() as Promise<Array<Record<string, any>>>,
          this.summaryModel.find({ fixtureId: { $in: ids } }).select('fixtureId payloadHash revision lastCollectedAt').lean().exec() as Promise<Array<Record<string, any>>>,
        ]);
        const factsByFixture = new Map(factRows.map((row) => [String(row.fixtureId), row]));
        const summariesByFixture = new Map(summaryRows.map((row) => [String(row.fixtureId), row]));

        for (const fixture of fixtures) {
          if (this.stopped) throw new Error('Sports intelligence rebuild was interrupted by application shutdown.');
          const fixtureId = String(fixture.id);
          await this.applyFixtureRevision(fixtureId, fixture, factsByFixture.get(fixtureId) ?? null, summariesByFixture.get(fixtureId) ?? null);
          processed += 1;
          await this.checkpoint({
            historicalProcessed: processed,
            historicalCursorKickoffAt: fixture.kickoffAt,
            historicalCursorFixtureId: fixtureId,
          });
        }
        state = current;
      }
      await this.checkpoint({ phase: 'HEAD_TO_HEAD', teamsTotal: await this.teamPerformanceModel.countDocuments({}).exec() });
      await this.drainPendingFixtureUpdates();
      this.logger.log(`Incremental Sports intelligence baseline completed for ${processed} fixtures within ${SPORTS_INTELLIGENCE_LIMITS.historicalLookbackDays} days.`);
    } catch (error) {
      const message = this.errorMessage(error).slice(0, MAX_RECENT_FAILURE_MESSAGE);
      await this.stateModel.updateOne(
        { key: STATE_KEY, leaseOwner: this.instanceId },
        { $set: { status: 'FAILED', lastError: message, heartbeatAt: new Date(), leaseOwner: null, leaseExpiresAt: null } },
      ).exec();
      this.logger.error(`Sports match-intelligence baseline failed: ${message}`);
    } finally {
      this.running = false;
    }
  }

  private async clearDerivedProjections(): Promise<void> {
    await Promise.all([
      this.teamPerformanceModel.deleteMany({}).exec(),
      this.headToHeadModel.deleteMany({}).exec(),
      this.teamFormModel.deleteMany({}).exec(),
      this.homeAwayModel.deleteMany({}).exec(),
      this.teamScoringModel.deleteMany({}).exec(),
      this.teamStatisticsModel.deleteMany({}).exec(),
      this.competitionScoringModel.deleteMany({}).exec(),
      this.fixtureLedgerModel.deleteMany({}).exec(),
    ]);
  }

  private async checkpoint(fields: Record<string, unknown>): Promise<void> {
    const now = new Date();
    const result = await this.stateModel.updateOne(
      { key: STATE_KEY, leaseOwner: this.instanceId, status: 'RUNNING' },
      { $set: { ...fields, heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + LEASE_MS) } },
    ).exec();
    if (Number(result.matchedCount ?? 0) === 0) throw new Error('Sports intelligence rebuild lease was lost.');
  }

  private async drainPendingFixtureUpdates(): Promise<void> {
    while (!this.stopped) {
      const claimed = await this.stateModel.findOneAndUpdate(
        { key: STATE_KEY, status: 'RUNNING', leaseOwner: this.instanceId, pendingFixtureIds: { $ne: [] } },
        { $set: { pendingFixtureIds: [], heartbeatAt: new Date(), leaseExpiresAt: new Date(Date.now() + LEASE_MS) } },
        { new: false },
      ).select('pendingFixtureIds').lean().exec() as { pendingFixtureIds?: string[] } | null;
      const ids = [...new Set((claimed?.pendingFixtureIds ?? []).map(String).filter(Boolean))];
      if (ids.length) {
        for (const fixtureId of ids) {
          if (this.stopped) throw new Error('Sports intelligence rebuild stopped while draining pending updates.');
          await this.applyFixtureRevision(fixtureId);
          await this.checkpoint({});
        }
        continue;
      }
      const completed = await this.stateModel.updateOne(
        { key: STATE_KEY, status: 'RUNNING', leaseOwner: this.instanceId, $or: [{ pendingFixtureIds: { $size: 0 } }, { pendingFixtureIds: { $exists: false } }] },
        { $set: { status: 'COMPLETED', phase: 'COMPLETE', completedAt: new Date(), heartbeatAt: new Date(), leaseOwner: null, leaseExpiresAt: null, lastError: null } },
      ).exec();
      if (Number(completed.matchedCount ?? 0) > 0) return;
      const current = await this.stateModel.findOne({ key: STATE_KEY }).select('status leaseOwner').lean().exec() as IntelligenceState | null;
      if (current?.status !== 'RUNNING' || current.leaseOwner !== this.instanceId) throw new Error('Sports intelligence rebuild lease was lost before completion.');
    }
  }

  private async applyFixtureRevision(
    fixtureId: string,
    fixtureInput?: Record<string, any> | null,
    factsInput?: Record<string, any> | null,
    summaryInput?: Record<string, any> | null,
  ): Promise<Record<string, unknown>> {
    const fixture = fixtureInput ?? await this.fixtureModel.findOne({ id: fixtureId })
      .select('id espnEventId competitionId seasonId seasonYear kickoffAt completedAt status competitors periodScores updatedAt')
      .lean().exec() as Record<string, any> | null;
    if (!fixture) return { fixtureId, skipped: 'FIXTURE_NOT_FOUND' };

    const [facts, summary, existingLedger] = await Promise.all([
      factsInput === undefined
        ? this.factsModel.findOne({ fixtureId }).lean().exec() as Promise<Record<string, any> | null>
        : Promise.resolve(factsInput),
      summaryInput === undefined
        ? this.summaryModel.findOne({ fixtureId }).select('payloadHash revision lastCollectedAt').lean().exec() as Promise<Record<string, any> | null>
        : Promise.resolve(summaryInput),
      this.fixtureLedgerModel.findOne({ fixtureId }).lean().exec() as Promise<Record<string, any> | null>,
    ]);
    const nextContribution = sportsIntelligenceIsFinal(fixture as any)
      ? buildMatchIntelligenceContribution(fixture as any, facts as any, summary as any)
      : null;
    const previousContribution = existingLedger?.contribution && Object.keys(asRecord(existingLedger.contribution)).length
      ? existingLedger.contribution as SportsMatchIntelligenceContribution
      : null;
    if (!nextContribution && !previousContribution) return { fixtureId, skipped: 'NO_FINAL_CONTRIBUTION' };

    const nextHash = nextContribution?.sourceHash
      ?? hashIntelligenceContribution({ fixtureId, status: fixture.status, removedContribution: existingLedger?.sourceHash ?? null });
    if (nextContribution && existingLedger?.status === 'APPLIED' && existingLedger?.sourceHash === nextHash) {
      return { fixtureId, changed: false, sourceHash: nextHash };
    }
    const nextRevision = nextContribution?.sourceRevision
      ?? Math.max(1, Number(existingLedger?.sourceRevision ?? 0) + 1);

    // Create a neutral ledger row once, then obtain an atomic fixture-level lease.
    // The previous contribution remains untouched until every aggregate delta succeeds.
    try {
      await this.fixtureLedgerModel.updateOne(
        { fixtureId },
        { $setOnInsert: {
          fixtureId,
          sourceRevision: 1,
          sourceHash: '',
          contribution: {},
          status: 'FAILED',
        } },
        { upsert: true, setDefaultsOnInsert: true },
      ).exec();
    } catch (error) {
      if (Number((error as any)?.code) !== 11000) throw error;
    }

    const now = new Date();
    const fixtureLeaseOwner = `${this.instanceId}:${randomUUID()}`;
    const claimed = await this.fixtureLedgerModel.findOneAndUpdate(
      {
        fixtureId,
        $or: [
          { status: { $ne: 'PROCESSING' } },
          { leaseExpiresAt: { $lte: now } },
          { leaseExpiresAt: { $exists: false } },
        ],
      },
      { $set: {
        status: 'PROCESSING',
        leaseOwner: fixtureLeaseOwner,
        leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
      } },
      { returnDocument: 'after' },
    ).lean().exec() as Record<string, any> | null;

    if (!claimed) {
      await this.ensureState();
      await this.stateModel.updateOne(
        { key: STATE_KEY },
        { $addToSet: { pendingFixtureIds: fixtureId } },
        { upsert: true },
      ).exec();
      return { fixtureId, deferred: true, reason: 'FIXTURE_INTELLIGENCE_LEASE_HELD' };
    }

    const claimedPrevious = claimed.contribution && Object.keys(asRecord(claimed.contribution)).length
      ? claimed.contribution as SportsMatchIntelligenceContribution
      : null;
    try {
      await this.applyProjectionDeltas(fixtureId, claimedPrevious, nextContribution, nextHash, nextRevision);
      await this.fixtureLedgerModel.updateOne(
        { fixtureId, status: 'PROCESSING', leaseOwner: fixtureLeaseOwner },
        { $set: {
          sourceRevision: nextRevision,
          sourceHash: nextHash,
          contribution: nextContribution ?? {},
          status: 'APPLIED',
          appliedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: null,
        } },
      ).exec();
      return {
        fixtureId,
        changed: true,
        sourceHash: nextHash,
        normalizedStatistics: nextContribution?.teamContributions.reduce((count, team) => count + Object.keys(team.ownStatistics).length, 0) ?? 0,
        competitionId: nextContribution?.competitionId ?? null,
      };
    } catch (error) {
      await this.fixtureLedgerModel.updateOne(
        { fixtureId, status: 'PROCESSING', leaseOwner: fixtureLeaseOwner },
        { $set: {
          status: 'FAILED',
          lastError: this.errorMessage(error).slice(0, MAX_RECENT_FAILURE_MESSAGE),
          leaseOwner: null,
          leaseExpiresAt: null,
        } },
      ).exec();
      throw error;
    }
  }

  private async applyProjectionDeltas(
    fixtureId: string,
    oldContribution: SportsMatchIntelligenceContribution | null,
    newContribution: SportsMatchIntelligenceContribution | null,
    receiptHash: string,
    sourceRevision: number,
  ): Promise<void> {
    const oldTeams = contributionByTeam(oldContribution);
    const newTeams = contributionByTeam(newContribution);
    const teamIds = new Set([...oldTeams.keys(), ...newTeams.keys()]);
    for (const teamId of teamIds) {
      const oldTeam = oldTeams.get(teamId);
      const newTeam = newTeams.get(teamId);
      await this.applyTeamPerformance(teamId, fixtureId, newTeam, receiptHash, sourceRevision);
      const compKeys = new Set([
        oldTeam ? JSON.stringify([oldTeam.competitionId, seasonKey(oldTeam.seasonId)]) : '',
        newTeam ? JSON.stringify([newTeam.competitionId, seasonKey(newTeam.seasonId)]) : '',
      ].filter(Boolean));
      for (const scopeKey of compKeys) {
        const [competitionId, seasonId] = JSON.parse(scopeKey) as [string, string];
        const oldScoped = oldTeam?.competitionId === competitionId && seasonKey(oldTeam.seasonId) === seasonId ? oldTeam : undefined;
        const newScoped = newTeam?.competitionId === competitionId && seasonKey(newTeam.seasonId) === seasonId ? newTeam : undefined;
        await this.applyTeamScoring(teamId, competitionId, seasonId, fixtureId, newScoped, receiptHash, sourceRevision);
        await this.applyTeamHomeAway(teamId, competitionId, seasonId, fixtureId, newScoped, receiptHash, sourceRevision);
        await this.applyTeamStatistics(teamId, competitionId, seasonId, fixtureId, newScoped, receiptHash, sourceRevision);
        await this.applyTeamForm(teamId, competitionId, seasonId, fixtureId, newScoped, 5, receiptHash, sourceRevision);
        await this.applyTeamForm(teamId, competitionId, seasonId, fixtureId, newScoped, 10, receiptHash, sourceRevision);
      }
    }

    const oldCompKey = oldContribution?.competitionId && oldContribution?.seasonId
      ? JSON.stringify([oldContribution.competitionId, oldContribution.seasonId]) : '';
    const newCompKey = newContribution?.competitionId && newContribution?.seasonId
      ? JSON.stringify([newContribution.competitionId, newContribution.seasonId]) : '';
    for (const key of new Set([oldCompKey, newCompKey].filter(Boolean))) {
      const [competitionId, seasonId] = JSON.parse(key) as [string, string];
      await this.applyCompetitionScoring(
        competitionId,
        seasonId,
        fixtureId,
        newContribution?.competitionId === competitionId && newContribution?.seasonId === seasonId ? newContribution : undefined,
        receiptHash,
        sourceRevision,
      );
    }

    const oldH2H = oldContribution?.headToHead;
    const newH2H = newContribution?.headToHead;
    const oldPair = oldH2H ? JSON.stringify([oldH2H.teamAId, oldH2H.teamBId]) : '';
    const newPair = newH2H ? JSON.stringify([newH2H.teamAId, newH2H.teamBId]) : '';
    for (const pairKey of new Set([oldPair, newPair].filter(Boolean))) {
      const useOld = oldPair === pairKey ? oldH2H : undefined;
      const useNew = newPair === pairKey ? newH2H : undefined;
      const [teamAId, teamBId] = JSON.parse(pairKey) as [string, string];
      await this.applyHeadToHead(`h2h:global:${teamAId}:${teamBId}`, teamAId, teamBId, undefined, fixtureId, useNew, receiptHash, sourceRevision);
      const competitions = new Set([useOld?.competitionId, useNew?.competitionId].filter(Boolean) as string[]);
      for (const competitionId of competitions) {
        const oldScoped = useOld?.competitionId === competitionId ? useOld : undefined;
        const newScoped = useNew?.competitionId === competitionId ? useNew : undefined;
        await this.applyHeadToHead(`h2h:competition:${competitionId}:${teamAId}:${teamBId}`, teamAId, teamBId, competitionId, fixtureId, newScoped, receiptHash, sourceRevision);
      }
    }
  }

  private async mutateAggregate(
    model: Model<any>,
    id: string,
    fixtureId: string,
    receiptHash: string,
    sourceRevision: number,
    mutator: (current: Record<string, any>, appliedContribution: unknown) => Record<string, any>,
    initial: Record<string, any>,
    nextContribution: unknown,
    keyField = 'id',
  ): Promise<boolean> {
    const marker = fixtureRevisionMarker(fixtureId);
    const markerPath = `appliedRevisions.${marker}`;
    const now = new Date();
    await model.updateOne(
      { [keyField]: id },
      { $setOnInsert: { [keyField]: id, appliedRevisions: {}, aggregateRevision: 0, sourceRevision: 0, computedAt: now, ...initial } },
      { upsert: true, setDefaultsOnInsert: true },
    ).exec();

    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const current = await model.findOne({ [keyField]: id }).lean().exec() as Record<string, any> | null;
      if (!current) continue;
      const existingReceipt = asRecord(asRecord(current.appliedRevisions)[marker]);
      if (existingReceipt.sourceHash === receiptHash) return false;
      // A worker whose fixture lease expired must not overwrite a newer revision.
      if (Number(existingReceipt.sourceRevision ?? 0) > sourceRevision) return false;
      const aggregateRevision = Number(current.aggregateRevision ?? 0);
      const next = mutator(current, existingReceipt.contribution);
      const updateSet: Record<string, unknown> = {
        ...next,
        [markerPath]: { sourceRevision, sourceHash: receiptHash, contribution: nextContribution ?? null },
        aggregateRevision: aggregateRevision + 1,
        sourceRevision: Math.max(Number(current.sourceRevision ?? 0) + 1, sourceRevision),
        computedAt: now,
      };
      const versionOr = aggregateRevision === 0
        ? [{ aggregateRevision: 0 }, { aggregateRevision: { $exists: false } }]
        : [{ aggregateRevision }];
      const updated = await model.updateOne(
        {
          [keyField]: id,
          [`${markerPath}.sourceHash`]: { $ne: receiptHash },
          $or: versionOr,
        },
        { $set: updateSet },
        { runValidators: true },
      ).exec();
      if (Number(updated.modifiedCount ?? 0) > 0) return true;
      const refreshed = await model.findOne({ [keyField]: id }).select(markerPath).lean().exec() as Record<string, any> | null;
      if (asRecord(asRecord(refreshed?.appliedRevisions)[marker]).sourceHash === receiptHash) return false;
    }
    throw new Error(`Could not apply idempotent aggregate update for ${id} after ${CAS_ATTEMPTS} compare-and-set attempts.`);
  }

  private async applyTeamPerformance(
    teamId: string,
    fixtureId: string,
    newTeam: SportsIntelligenceTeamContribution | undefined,
    receiptHash: string,
    sourceRevision: number,
  ): Promise<void> {
    const newStats = { ...(newTeam?.ownStatistics ?? {}), ...(newTeam?.againstStatistics ?? {}) };
    await this.mutateAggregate(
      this.teamPerformanceModel,
      teamId,
      fixtureId,
      receiptHash,
      sourceRevision,
      (current, appliedContribution) => {
        const appliedTeam = appliedContribution && Object.keys(asRecord(appliedContribution)).length
          ? appliedContribution as SportsIntelligenceTeamContribution : undefined;
        const appliedStats = { ...(appliedTeam?.ownStatistics ?? {}), ...(appliedTeam?.againstStatistics ?? {}) };
        const samples = withNumericFixtureSample(
          asRecord(current.metricSamples) as NumericSampleMap,
          fixtureId,
          Object.fromEntries(Object.entries(appliedStats).map(([key, item]) => [key, item.value])),
          Object.fromEntries(Object.entries(newStats).map(([key, item]) => [key, item.value])),
        );
        const matches = applyTeamMatchCounters(current.matches, appliedTeam, newTeam);
        const coverage = asRecord(current.coverage);
        const oldCoverage = {
          fixturesPlayed: appliedTeam ? 1 : 0,
          fixturesWithScore: appliedTeam?.hasScore ? 1 : 0,
          fixturesWithSummary: appliedTeam?.hasSummary ? 1 : 0,
          fixturesWithStatistics: appliedTeam?.hasStatistics ? 1 : 0,
        };
        const newCoverage = {
          fixturesPlayed: newTeam ? 1 : 0,
          fixturesWithScore: newTeam?.hasScore ? 1 : 0,
          fixturesWithSummary: newTeam?.hasSummary ? 1 : 0,
          fixturesWithStatistics: newTeam?.hasStatistics ? 1 : 0,
        };
        const nextCoverage: Record<string, any> = {};
        for (const key of Object.keys(oldCoverage)) {
          nextCoverage[key] = Math.max(0, toNumber(coverage[key]) - oldCoverage[key as keyof typeof oldCoverage] + newCoverage[key as keyof typeof newCoverage]);
        }
        const formRows = [...(Array.isArray(current.recentResults) ? current.recentResults : [])]
          .filter((row: any) => String(row.fixtureId) !== fixtureId);
        if (newTeam?.hasScore && newTeam.result) formRows.push(toFormResult(newTeam, fixtureId));
        formRows.sort(dateSortDesc);
        nextCoverage.lastFixtureAt = newTeam?.kickoffAt ?? coverage.lastFixtureAt;
        return {
          teamIdentity: newTeam?.teamIdentity ?? current.teamIdentity,
          matches,
          form: { last5: formRows.slice(0, 5), last10: formRows.slice(0, 10) },
          recentResults: formRows.slice(0, 10),
          metrics: aggregateNumericSamples(samples),
          metricSamples: samples,
          coverage: nextCoverage,
          sourceHash: hashIntelligenceContribution({ teamId, matches, coverage: nextCoverage, metrics: samples }),
        };
      },
      {
        teamIdentity: undefined,
        matches: { played: 0, withScore: 0, won: 0, drawn: 0, lost: 0, goalsFor: 0, goalsAgainst: 0 },
        form: { last5: [], last10: [] },
        recentResults: [], metrics: {}, metricSamples: {},
        teamId,
        coverage: { fixturesPlayed: 0, fixturesWithScore: 0, fixturesWithSummary: 0, fixturesWithStatistics: 0 },
      },
      newTeam ?? null,
      'teamId',
    );
  }

  private async applyTeamScoring(
    teamId: string, competitionId: string, seasonId: string, fixtureId: string,
    newTeam: SportsIntelligenceTeamContribution | undefined,
    receiptHash: string, sourceRevision: number,
  ): Promise<void> {
    const id = `team-scoring:${teamId}:${competitionId}:${seasonId}`;
    await this.mutateAggregate(this.teamScoringModel, id, fixtureId, receiptHash, sourceRevision, (current, appliedContribution) => {
      const appliedTeam = appliedContribution && Object.keys(asRecord(appliedContribution)).length
        ? appliedContribution as SportsIntelligenceTeamContribution : undefined;
      const oldValid = Boolean(appliedTeam?.hasScore);
      const newValid = Boolean(newTeam?.hasScore);
      const played = Math.max(0, toNumber(current.fixturesPlayed) - Number(oldValid) + Number(newValid));
      const goalsFor = Math.max(0, toNumber(current.goalsFor) - (oldValid ? toNumber(appliedTeam?.goalsFor) : 0) + (newValid ? toNumber(newTeam?.goalsFor) : 0));
      const goalsAgainst = Math.max(0, toNumber(current.goalsAgainst) - (oldValid ? toNumber(appliedTeam?.goalsAgainst) : 0) + (newValid ? toNumber(newTeam?.goalsAgainst) : 0));
      const cleanSheets = Math.max(0, toNumber(current.cleanSheets) - Number(oldValid && appliedTeam?.goalsAgainst === 0) + Number(newValid && newTeam?.goalsAgainst === 0));
      const failedToScore = Math.max(0, toNumber(current.failedToScore) - Number(oldValid && appliedTeam?.goalsFor === 0) + Number(newValid && newTeam?.goalsFor === 0));
      const wins = Math.max(0, toNumber(current.metrics?.wins) - Number(oldValid && appliedTeam?.result === 'W') + Number(newValid && newTeam?.result === 'W'));
      const draws = Math.max(0, toNumber(current.metrics?.draws) - Number(oldValid && appliedTeam?.result === 'D') + Number(newValid && newTeam?.result === 'D'));
      const losses = Math.max(0, toNumber(current.metrics?.losses) - Number(oldValid && appliedTeam?.result === 'L') + Number(newValid && newTeam?.result === 'L'));
      return {
        teamId, competitionId, seasonId,
        fixturesPlayed: played, goalsFor, goalsAgainst,
        averageGoalsFor: played ? goalsFor / played : 0,
        averageGoalsAgainst: played ? goalsAgainst / played : 0,
        cleanSheets, failedToScore,
        metrics: {
          wins, draws, losses,
          winRate: played ? wins / played : 0,
          drawRate: played ? draws / played : 0,
          lossRate: played ? losses / played : 0,
          latestFixtureAt: newTeam?.kickoffAt ?? current.metrics?.latestFixtureAt,
        },
      };
    }, {
      teamId, competitionId, seasonId, fixturesPlayed: 0, goalsFor: 0, goalsAgainst: 0,
      averageGoalsFor: 0, averageGoalsAgainst: 0, cleanSheets: 0, failedToScore: 0,
      metrics: {},
    }, newTeam ?? null);
  }

  private async applyTeamHomeAway(
    teamId: string, competitionId: string, seasonId: string, fixtureId: string,
    newTeam: SportsIntelligenceTeamContribution | undefined,
    receiptHash: string, sourceRevision: number,
  ): Promise<void> {
    const id = `team-home-away:${teamId}:${competitionId}:${seasonId}`;
    await this.mutateAggregate(this.homeAwayModel, id, fixtureId, receiptHash, sourceRevision, (current, appliedContribution) => {
      const appliedTeam = appliedContribution && Object.keys(asRecord(appliedContribution)).length
        ? appliedContribution as SportsIntelligenceTeamContribution : undefined;
      const oldSide = appliedTeam?.side === 'HOME' ? 'home' : 'away';
      const newSide = newTeam?.side === 'HOME' ? 'home' : 'away';
      const home = applyHomeAwayCounters(current.home, appliedTeam && oldSide === 'home' ? appliedTeam : undefined, newTeam && newSide === 'home' ? newTeam : undefined);
      const away = applyHomeAwayCounters(current.away, appliedTeam && oldSide === 'away' ? appliedTeam : undefined, newTeam && newSide === 'away' ? newTeam : undefined);
      const recentHome = [...(Array.isArray(current.recentHomeMatches) ? current.recentHomeMatches : [])].filter((row: any) => String(row.fixtureId) !== fixtureId);
      const recentAway = [...(Array.isArray(current.recentAwayMatches) ? current.recentAwayMatches : [])].filter((row: any) => String(row.fixtureId) !== fixtureId);
      if (newTeam?.hasScore && newTeam.result) {
        (newTeam.side === 'HOME' ? recentHome : recentAway).push(toFormResult(newTeam, fixtureId));
      }
      recentHome.sort(dateSortDesc);
      recentAway.sort(dateSortDesc);
      const toSummary = (rows: any[], limit: number) => {
        const selected = rows.slice(0, limit);
        return {
          played: selected.length,
          won: selected.filter((row) => row.result === 'W').length,
          drawn: selected.filter((row) => row.result === 'D').length,
          lost: selected.filter((row) => row.result === 'L').length,
          goalsFor: sum(selected, 'goalsFor'),
          goalsAgainst: sum(selected, 'goalsAgainst'),
        };
      };
      return {
        teamId, competitionId, seasonId, home, away,
        recentHomeMatches: recentHome.slice(0, 10),
        recentAwayMatches: recentAway.slice(0, 10),
        last5Home: toSummary(recentHome, 5),
        last10Home: toSummary(recentHome, 10),
        last5Away: toSummary(recentAway, 5),
        last10Away: toSummary(recentAway, 10),
        metrics: { totalPlayed: home.played + away.played },
      };
    }, {
      teamId, competitionId, seasonId,
      home: { played: 0, won: 0, drawn: 0, lost: 0, goalsFor: 0, goalsAgainst: 0 },
      away: { played: 0, won: 0, drawn: 0, lost: 0, goalsFor: 0, goalsAgainst: 0 },
      recentHomeMatches: [], recentAwayMatches: [], metrics: {},
    }, newTeam ?? null);
  }

  private async applyTeamStatistics(
    teamId: string, competitionId: string, seasonId: string, fixtureId: string,
    newTeam: SportsIntelligenceTeamContribution | undefined,
    receiptHash: string, sourceRevision: number,
  ): Promise<void> {
    const id = `team-statistics:${teamId}:${competitionId}:${seasonId}`;
    const newValues = newTeam?.ownStatistics ?? {};
    await this.mutateAggregate(this.teamStatisticsModel, id, fixtureId, receiptHash, sourceRevision, (current, appliedContribution) => {
      const appliedTeam = appliedContribution && Object.keys(asRecord(appliedContribution)).length
        ? appliedContribution as SportsIntelligenceTeamContribution : undefined;
      const appliedValues = appliedTeam?.ownStatistics ?? {};
      const allSamples = withFixtureSample(asRecord(current.statisticSamples) as MetricSampleMap, fixtureId, appliedValues, newValues);
      const homeSamples = withFixtureSample(
        asRecord(current.homeStatisticSamples) as MetricSampleMap,
        fixtureId,
        appliedTeam?.side === 'HOME' ? appliedValues : {},
        newTeam?.side === 'HOME' ? newValues : {},
      );
      const awaySamples = withFixtureSample(
        asRecord(current.awayStatisticSamples) as MetricSampleMap,
        fixtureId,
        appliedTeam?.side === 'AWAY' ? appliedValues : {},
        newTeam?.side === 'AWAY' ? newValues : {},
      );
      const played = Math.max(0, toNumber(current.fixturesPlayed) - Number(Boolean(appliedTeam)) + Number(Boolean(newTeam)));
      const withStats = Math.max(0, toNumber(current.fixturesWithStatistics) - Number(Boolean(appliedTeam && Object.keys(appliedValues).length)) + Number(Boolean(newTeam && Object.keys(newValues).length)));
      const coverageByStatistic: Record<string, any> = {};
      for (const [key, row] of Object.entries(allSamples)) {
        const sampleSize = Object.keys(row).length;
        coverageByStatistic[key] = { sampleSize, fixturesPlayed: played, percentage: played ? sampleSize / played * 100 : null };
      }
      return {
        teamId, competitionId, seasonId,
        fixturesPlayed: played,
        fixturesWithStatistics: withStats,
        statistics: aggregateMetricSamples(allSamples),
        homeStatistics: aggregateMetricSamples(homeSamples),
        awayStatistics: aggregateMetricSamples(awaySamples),
        statisticSamples: allSamples,
        homeStatisticSamples: homeSamples,
        awayStatisticSamples: awaySamples,
        coverageByStatistic,
      };
    }, {
      teamId, competitionId, seasonId, fixturesPlayed: 0, fixturesWithStatistics: 0,
      statistics: [], homeStatistics: [], awayStatistics: [],
      statisticSamples: {}, homeStatisticSamples: {}, awayStatisticSamples: {}, coverageByStatistic: {},
    }, newTeam ?? null);
  }

  private async applyTeamForm(
    teamId: string, competitionId: string, seasonId: string, fixtureId: string,
    newTeam: SportsIntelligenceTeamContribution | undefined,
    lastN: 5 | 10, receiptHash: string, sourceRevision: number,
  ): Promise<void> {
    const id = `team-form:${teamId}:${competitionId}:${seasonId}:${lastN}`;
    await this.mutateAggregate(this.teamFormModel, id, fixtureId, receiptHash, sourceRevision, (current) => {
      const results = [...(Array.isArray(current.results) ? current.results : [])].filter((row: any) => String(row.fixtureId) !== fixtureId);
      if (newTeam?.hasScore && newTeam.result) results.push(toFormResult(newTeam, fixtureId));
      results.sort(dateSortDesc);
      return { id, teamId, competitionId, seasonId, lastN, results: results.slice(0, lastN) };
    }, { id, teamId, competitionId, seasonId, lastN, results: [] }, newTeam ?? null);
  }

  private async applyCompetitionScoring(
    competitionId: string, seasonId: string, fixtureId: string,
    newContribution: SportsMatchIntelligenceContribution | undefined,
    receiptHash: string, sourceRevision: number,
  ): Promise<void> {
    const id = `competition-scoring:${competitionId}:${seasonId}`;
    await this.mutateAggregate(this.competitionScoringModel, id, fixtureId, receiptHash, sourceRevision, (current, appliedContribution) => {
      const appliedMatch = appliedContribution && Object.keys(asRecord(appliedContribution)).length
        ? appliedContribution as SportsMatchIntelligenceContribution : undefined;
      const oldValid = Boolean(appliedMatch?.hasScore);
      const newValid = Boolean(newContribution?.hasScore);
      const oldHome = toNumber(appliedMatch?.homeScore);
      const oldAway = toNumber(appliedMatch?.awayScore);
      const newHome = toNumber(newContribution?.homeScore);
      const newAway = toNumber(newContribution?.awayScore);
      const fixturesPlayed = Math.max(0, toNumber(current.fixturesPlayed) - Number(oldValid) + Number(newValid));
      const homeGoals = Math.max(0, toNumber(current.homeGoals) - (oldValid ? oldHome : 0) + (newValid ? newHome : 0));
      const awayGoals = Math.max(0, toNumber(current.awayGoals) - (oldValid ? oldAway : 0) + (newValid ? newAway : 0));
      const goals = homeGoals + awayGoals;
      const counts = (field: string, predicate: (home: number, away: number) => boolean) =>
        Math.max(0, toNumber(current[field]) - Number(oldValid && predicate(oldHome, oldAway)) + Number(newValid && predicate(newHome, newAway)));
      const eventSamples: MetricSampleMap = asRecord(current.eventMetricSamples) as MetricSampleMap;
      const oldEventValues: Record<string, any> = {};
      const newEventValues: Record<string, any> = {};
      const teamRowsOld = appliedMatch?.teamContributions ?? [];
      const teamRowsNew = newContribution?.teamContributions ?? [];
      for (const row of teamRowsOld) for (const [key, metric] of Object.entries(row.ownStatistics)) {
        oldEventValues[key] = { value: toNumber(oldEventValues[key]?.value) + metric.value, providerKey: metric.providerKey, unit: metric.unit };
      }
      for (const row of teamRowsNew) for (const [key, metric] of Object.entries(row.ownStatistics)) {
        newEventValues[key] = { value: toNumber(newEventValues[key]?.value) + metric.value, providerKey: metric.providerKey, unit: metric.unit };
      }
      const nextEventSamples = withFixtureSample(eventSamples, fixtureId, oldEventValues, newEventValues);
      const eventMetrics = Object.fromEntries(aggregateMetricSamples(nextEventSamples).map((row) => [String(row.key), row]));
      return {
        competitionId, seasonId,
        fixturesPlayed,
        totalGoals: goals,
        homeGoals, awayGoals,
        averageGoalsPerFixture: fixturesPlayed ? goals / fixturesPlayed : 0,
        bothTeamsScoredCount: counts('bothTeamsScoredCount', (h, a) => h > 0 && a > 0),
        over15Count: counts('over15Count', (h, a) => h + a >= 2),
        over25Count: counts('over25Count', (h, a) => h + a >= 3),
        over35Count: counts('over35Count', (h, a) => h + a >= 4),
        under25Count: counts('under25Count', (h, a) => h + a <= 2),
        cleanSheetCount: counts('cleanSheetCount', (h, a) => h === 0 || a === 0),
        bttsRate: fixturesPlayed ? counts('bothTeamsScoredCount', (h, a) => h > 0 && a > 0) / fixturesPlayed : null,
        over15Rate: fixturesPlayed ? counts('over15Count', (h, a) => h + a >= 2) / fixturesPlayed : null,
        over25Rate: fixturesPlayed ? counts('over25Count', (h, a) => h + a >= 3) / fixturesPlayed : null,
        over35Rate: fixturesPlayed ? counts('over35Count', (h, a) => h + a >= 4) / fixturesPlayed : null,
        under25Rate: fixturesPlayed ? counts('under25Count', (h, a) => h + a <= 2) / fixturesPlayed : null,
        cleanSheetRate: fixturesPlayed ? counts('cleanSheetCount', (h, a) => h === 0 || a === 0) / fixturesPlayed : null,
        eventMetricSamples: nextEventSamples,
        eventMetrics,
      };
    }, {
      competitionId, seasonId, fixturesPlayed: 0, totalGoals: 0, homeGoals: 0, awayGoals: 0,
      averageGoalsPerFixture: 0, bothTeamsScoredCount: 0, over15Count: 0, over25Count: 0,
      over35Count: 0, under25Count: 0, cleanSheetCount: 0, eventMetricSamples: {}, eventMetrics: {},
    }, newContribution ?? null);
  }

  private async applyHeadToHead(
    id: string, teamAId: string, teamBId: string, competitionId: string | undefined,
    fixtureId: string, newMatch: SportsIntelligenceHeadToHeadContribution | undefined,
    receiptHash: string, sourceRevision: number,
  ): Promise<void> {
    await this.mutateAggregate(this.headToHeadModel, id, fixtureId, receiptHash, sourceRevision, (current, appliedContribution) => {
      const appliedMatch = appliedContribution && Object.keys(asRecord(appliedContribution)).length
        ? appliedContribution as SportsIntelligenceHeadToHeadContribution : undefined;
      const rows = [...(Array.isArray(current.matches) ? current.matches : [])]
        .filter((row: any) => String(row.fixtureId) !== fixtureId);
      if (newMatch) {
        rows.push({
          fixtureId,
          competitionId: newMatch.competitionId,
          kickoffAt: newMatch.kickoffAt,
          homeTeamId: newMatch.homeTeamId,
          awayTeamId: newMatch.awayTeamId,
          homeScore: newMatch.homeScore,
          awayScore: newMatch.awayScore,
          teamAScore: newMatch.teamAScore,
          teamBScore: newMatch.teamBScore,
          teamAResult: newMatch.teamAResult,
          teamStatistics: newMatch.teamStatistics,
        });
      }
      rows.sort(dateSortDesc);
      const oldResult = appliedMatch?.teamAResult;
      const newResult = newMatch?.teamAResult;
      const matchesPlayed = Math.max(0, toNumber(current.metrics?.matchesPlayed) - Number(Boolean(appliedMatch)) + Number(Boolean(newMatch)));
      const teamAWins = Math.max(0, toNumber(current.metrics?.teamAWins) - Number(oldResult === 'W') + Number(newResult === 'W'));
      const draws = Math.max(0, toNumber(current.metrics?.draws) - Number(oldResult === 'D') + Number(newResult === 'D'));
      const teamBWins = Math.max(0, toNumber(current.metrics?.teamBWins) - Number(oldResult === 'L') + Number(newResult === 'L'));
      const teamAGoals = Math.max(0, toNumber(current.metrics?.teamAGoals) - toNumber(appliedMatch?.teamAScore) + toNumber(newMatch?.teamAScore));
      const teamBGoals = Math.max(0, toNumber(current.metrics?.teamBGoals) - toNumber(appliedMatch?.teamBScore) + toNumber(newMatch?.teamBScore));
      return {
        id, teamAId, teamBId, ...(competitionId ? { competitionId } : { competitionId: null }),
        matches: rows.slice(0, H2H_DETAIL_LIMIT),
        metrics: { matchesPlayed, teamAWins, draws, teamBWins, teamAGoals, teamBGoals },
        sourceHash: hashIntelligenceContribution({ id, matchesPlayed, teamAWins, draws, teamBWins, teamAGoals, teamBGoals, recent: rows.slice(0, H2H_DETAIL_LIMIT) }),
      };
    }, {
      id, teamAId, teamBId, ...(competitionId ? { competitionId } : { competitionId: null }),
      matches: [], metrics: { matchesPlayed: 0, teamAWins: 0, draws: 0, teamBWins: 0, teamAGoals: 0, teamBGoals: 0 },
    }, newMatch ?? null);
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

