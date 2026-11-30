import { createHash } from 'node:crypto';

import type { SportsFixtureRecord } from '../interfaces/sports-domain.interface';
import type { SportsMatchFactsRecord, SportsNormalizedStatistic } from '../interfaces/sports-match-facts.interface';

export const SPORTS_INTELLIGENCE_LIMITS = {
  historicalLookbackDays: 5 * 365,
  bootstrapBatchSize: 200,
  recentFormLimit: 10,
  headToHeadRecentLimit: 20,
} as const;

export interface SportsIntelligenceMetricValue {
  key: string;
  providerKey: string;
  value: number;
  unit?: string;
}

export interface SportsIntelligenceTeamContribution {
  teamId: string;
  competitionId: string;
  seasonId?: string;
  kickoffAt: Date;
  side: 'HOME' | 'AWAY';
  teamIdentity?: Record<string, unknown>;
  hasScore: boolean;
  hasSummary: boolean;
  hasStatistics: boolean;
  goalsFor?: number;
  goalsAgainst?: number;
  result?: 'W' | 'D' | 'L';
  ownStatistics: Record<string, SportsIntelligenceMetricValue>;
  againstStatistics: Record<string, SportsIntelligenceMetricValue>;
}

export interface SportsIntelligenceHeadToHeadContribution {
  teamAId: string;
  teamBId: string;
  competitionId: string;
  kickoffAt: Date;
  homeTeamId: string;
  awayTeamId: string;
  homeScore: number;
  awayScore: number;
  teamAScore: number;
  teamBScore: number;
  teamAResult: 'W' | 'D' | 'L';
  teamStatistics: Array<{
    teamId: string;
    statistics: Array<{ key: string; providerKey: string; value: number }>;
  }>;
}

export interface SportsMatchIntelligenceContribution {
  fixtureId: string;
  sourceRevision: number;
  sourceHash: string;
  competitionId: string;
  seasonId?: string;
  kickoffAt: Date;
  hasScore: boolean;
  homeScore?: number;
  awayScore?: number;
  teamContributions: SportsIntelligenceTeamContribution[];
  headToHead?: SportsIntelligenceHeadToHeadContribution;
}

const asNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const asDate = (value: unknown): Date | undefined => {
  const date = value instanceof Date ? value : new Date(String(value ?? ''));
  return Number.isFinite(date.getTime()) ? date : undefined;
};

const safeKey = (value: string): string => {
  const parts = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  if (!parts.length) return 'unknown';
  return parts[0].toLowerCase() + parts.slice(1)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('');
};

/** Stable aliases keep the historical metric keys compatible with existing Sports reads. */
export const canonicalMetricKey = (statistic: SportsNormalizedStatistic): string | undefined => {
  if (typeof statistic.value !== 'number' || !Number.isFinite(statistic.value)) return undefined;
  const provider = String(statistic.providerKey ?? '').trim();
  const canonical = String(statistic.canonicalKey ?? '').trim();
  const base = safeKey(canonical || provider);
  if (!base || base === 'unknown') return undefined;
  const aliases: Record<string, string> = {
    shots: 'totalShots',
    corners: 'cornersFor',
    fouls: 'foulsCommitted',
    passes: 'totalPasses',
    crosses: 'totalCrosses',
    blocks: 'blockedShots',
  };
  return aliases[base] ?? base;
};

const statsByTeam = (facts?: SportsMatchFactsRecord | null): Map<string, Record<string, SportsIntelligenceMetricValue>> => {
  const result = new Map<string, Record<string, SportsIntelligenceMetricValue>>();
  for (const row of facts?.teamStatistics ?? []) {
    const teamId = String(row.teamId ?? '').trim();
    if (!teamId) continue;
    const metrics: Record<string, SportsIntelligenceMetricValue> = {};
    for (const stat of row.statistics ?? []) {
      const key = canonicalMetricKey(stat);
      if (!key || typeof stat.value !== 'number' || !Number.isFinite(stat.value)) continue;
      metrics[key] = {
        key,
        providerKey: String(stat.providerKey ?? key),
        value: stat.value,
        unit: stat.unit,
      };
    }
    result.set(teamId, metrics);
  }
  return result;
};

const againstKey = (ownKey: string): string => {
  const aliases: Record<string, string> = {
    totalShots: 'totalShotsAgainst',
    cornersFor: 'cornersAgainst',
    foulsCommitted: 'foulsAgainst',
    totalPasses: 'totalPassesAgainst',
    totalCrosses: 'totalCrossesAgainst',
  };
  return aliases[ownKey] ?? `${ownKey}Against`;
};

const stableJson = (value: unknown): string => {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

export const hashIntelligenceContribution = (value: unknown): string =>
  createHash('sha256').update(stableJson(value)).digest('hex');

/**
 * Creates the only input needed for incremental team, competition and H2H
 * projections. It reads the canonical normalized facts collection, never the
 * raw Summary document's embedded fields.
 */
export const buildMatchIntelligenceContribution = (
  fixture: SportsFixtureRecord & { updatedAt?: Date },
  facts: SportsMatchFactsRecord | null,
  summary: { payloadHash?: string; revision?: number; lastCollectedAt?: Date } | null,
): SportsMatchIntelligenceContribution | null => {
  const final = fixture.status?.isFinal === true || fixture.status?.state === 'COMPLETED';
  if (!final) return null;
  const home = fixture.competitors?.find((item) => item.homeAway === 'HOME');
  const away = fixture.competitors?.find((item) => item.homeAway === 'AWAY');
  const homeTeamId = String(home?.teamId ?? '').trim();
  const awayTeamId = String(away?.teamId ?? '').trim();
  const kickoffAt = asDate(fixture.kickoffAt);
  if (!homeTeamId || !awayTeamId || homeTeamId === awayTeamId || !kickoffAt) return null;

  const factsHome = asNumber(facts?.matchResult?.homeScore);
  const factsAway = asNumber(facts?.matchResult?.awayScore);
  const homeScore = factsHome ?? asNumber(home?.score);
  const awayScore = factsAway ?? asNumber(away?.score);
  const hasScore = homeScore !== undefined && awayScore !== undefined;
  const statistics = statsByTeam(facts);
  const homeStats = statistics.get(homeTeamId) ?? {};
  const awayStats = statistics.get(awayTeamId) ?? {};
  const seasonId = fixture.seasonId ? String(fixture.seasonId) : undefined;
  const competitionId = String(fixture.competitionId);
  const teamContributions: SportsIntelligenceTeamContribution[] = [
    {
      teamId: homeTeamId,
      competitionId,
      seasonId,
      kickoffAt,
      side: 'HOME',
      teamIdentity: home?.teamIdentity as unknown as Record<string, unknown> | undefined,
      hasScore,
      hasSummary: Boolean(summary?.payloadHash),
      hasStatistics: Object.keys(homeStats).length > 0,
      ...(hasScore ? {
        goalsFor: homeScore,
        goalsAgainst: awayScore,
        result: homeScore! > awayScore! ? 'W' : homeScore! < awayScore! ? 'L' : 'D',
      } : {}),
      ownStatistics: homeStats,
      againstStatistics: Object.fromEntries(Object.values(awayStats).map((metric) => [againstKey(metric.key), {
        ...metric,
        key: againstKey(metric.key),
      }])),
    },
    {
      teamId: awayTeamId,
      competitionId,
      seasonId,
      kickoffAt,
      side: 'AWAY',
      teamIdentity: away?.teamIdentity as unknown as Record<string, unknown> | undefined,
      hasScore,
      hasSummary: Boolean(summary?.payloadHash),
      hasStatistics: Object.keys(awayStats).length > 0,
      ...(hasScore ? {
        goalsFor: awayScore,
        goalsAgainst: homeScore,
        result: awayScore! > homeScore! ? 'W' : awayScore! < homeScore! ? 'L' : 'D',
      } : {}),
      ownStatistics: awayStats,
      againstStatistics: Object.fromEntries(Object.values(homeStats).map((metric) => [againstKey(metric.key), {
        ...metric,
        key: againstKey(metric.key),
      }])),
    },
  ];

  const [teamAId, teamBId] = [homeTeamId, awayTeamId].sort((a, b) => a.localeCompare(b));
  let headToHead: SportsIntelligenceHeadToHeadContribution | undefined;
  if (hasScore) {
    const teamAScore = teamAId === homeTeamId ? homeScore! : awayScore!;
    const teamBScore = teamBId === awayTeamId ? awayScore! : homeScore!;
    const teamAResult = teamAScore > teamBScore ? 'W' : teamAScore < teamBScore ? 'L' : 'D';
    headToHead = {
      teamAId,
      teamBId,
      competitionId,
      kickoffAt,
      homeTeamId,
      awayTeamId,
      homeScore: homeScore!,
      awayScore: awayScore!,
      teamAScore,
      teamBScore,
      teamAResult,
      teamStatistics: [teamAId, teamBId].map((teamId) => ({
        teamId,
        statistics: Object.values(statistics.get(teamId) ?? {}).map((item) => ({
          key: item.key,
          providerKey: item.providerKey,
          value: item.value,
        })),
      })),
    };
  }

  const sourceRevision = Math.max(
    1,
    Number(facts?.revision ?? 0),
    Number(summary?.revision ?? 0),
    Number(asDate(fixture.updatedAt)?.getTime() ?? 0),
    Number(asDate((facts as any)?.updatedAt)?.getTime() ?? 0),
    Number(asDate((facts as any)?.sourceCollectedAt)?.getTime() ?? 0),
    Number(asDate(summary?.lastCollectedAt)?.getTime() ?? 0),
  );
  const sourceHash = hashIntelligenceContribution({
    fixtureId: fixture.id,
    competitionId,
    seasonId,
    kickoffAt,
    status: fixture.status,
    homeTeamId,
    awayTeamId,
    homeScore: hasScore ? homeScore : null,
    awayScore: hasScore ? awayScore : null,
    factsHash: facts?.normalizationHash ?? null,
    factsRevision: facts?.revision ?? null,
    summaryHash: summary?.payloadHash ?? null,
    summaryRevision: summary?.revision ?? null,
    teamContributions,
  });
  return {
    fixtureId: String(fixture.id),
    sourceRevision,
    sourceHash,
    competitionId,
    seasonId,
    kickoffAt,
    hasScore,
    ...(hasScore ? { homeScore, awayScore } : {}),
    teamContributions,
    headToHead,
  };
};

export const fixtureRevisionMarker = (fixtureId: string): string =>
  createHash('sha256').update(String(fixtureId)).digest('hex').slice(0, 32);

export const toFormResult = (
  contribution: SportsIntelligenceTeamContribution,
  fixtureId: string,
) => ({
  fixtureId,
  kickoffAt: contribution.kickoffAt,
  result: contribution.result,
  goalsFor: contribution.goalsFor,
  goalsAgainst: contribution.goalsAgainst,
  homeAway: contribution.side,
});

export const sportsIntelligenceIsFinal = (fixture: SportsFixtureRecord): boolean =>
  fixture.status?.isFinal === true || fixture.status?.state === 'COMPLETED';

