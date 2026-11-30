import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash } from 'node:crypto';
import { Model } from 'mongoose';

import { SportsFixture } from '../schemas/domain/fixture.schema';
import { SportsLeague } from '../schemas/domain/league.schema';
import { SportsMatchSummary } from '../schemas/domain/match-summary.schema';
import { SportsMatchFacts } from '../schemas/domain/match-facts.schema';

/**
 * Read-only revision boundary for consumers of the canonical Sports model.
 *
 * Revisions are derived from the persisted canonical fixture, league catalogue,
 * latest Summary snapshot and normalized match facts. There is deliberately no
 * generic Sports event bus or legacy queue dependency.
 */
@Injectable()
export class SportsCanonicalRevisionService {
  constructor(
    @InjectModel(SportsFixture.name) private readonly fixtureModel: Model<any>,
    @InjectModel(SportsLeague.name) private readonly leagueModel: Model<any>,
    @InjectModel(SportsMatchSummary.name) private readonly summaryModel: Model<any>,
    @InjectModel(SportsMatchFacts.name) private readonly factsModel: Model<any>,
  ) {}

  async getCurrentRevision(entity: 'FIXTURE', entityId: string): Promise<number> {
    const id = String(entityId ?? '').trim();
    if (!id) return 0;
    const revisions = await this.getCurrentRevisions(entity, [id]);
    return Number(revisions.get(id) ?? 0);
  }

  async getCurrentRevisions(
    entity: 'FIXTURE',
    entityIds: string[],
  ): Promise<Map<string, number>> {
    const ids = [...new Set(entityIds.map((value) => String(value ?? '').trim()).filter(Boolean))];
    const result = new Map<string, number>(ids.map((id) => [id, 0]));
    if (!ids.length) return result;

    const [fixtures, summaries, facts] = await Promise.all([
      this.fixtureModel.find({ $or: [{ id: { $in: ids } }, { espnEventId: { $in: ids } }] })
        .select('id espnEventId competitionId updatedAt source').lean().exec(),
      this.summaryModel.find({ $or: [{ fixtureId: { $in: ids } }, { espnEventId: { $in: ids } }] })
        .select('fixtureId espnEventId competitionId revision payloadHash updatedAt lastCollectedAt').lean().exec(),
      this.factsModel.find({ $or: [{ fixtureId: { $in: ids } }, { espnEventId: { $in: ids } }] })
        .select('fixtureId espnEventId revision sourceRevision normalizationHash updatedAt normalizedAt').lean().exec(),
    ]);

    const fixtureById = new Map<string, any>();
    for (const row of fixtures as any[]) {
      fixtureById.set(String(row.id), row);
      fixtureById.set(String(row.espnEventId), row);
    }
    const summaryById = new Map<string, any>();
    for (const row of summaries as any[]) {
      summaryById.set(String(row.fixtureId), row);
      summaryById.set(String(row.espnEventId), row);
    }
    const factsById = new Map<string, any>();
    for (const row of facts as any[]) {
      factsById.set(String(row.fixtureId), row);
      factsById.set(String(row.espnEventId), row);
    }

    const competitionIds = [...new Set((fixtures as any[]).map((row) => String(row.competitionId ?? '')).filter(Boolean))];
    const leagues = competitionIds.length
      ? await this.leagueModel.find({ id: { $in: competitionIds } }).select('id updatedAt source').lean().exec()
      : [];
    const leagueById = new Map((leagues as any[]).map((row) => [String(row.id), row]));

    for (const id of ids) {
      const fixture = fixtureById.get(id);
      if (!fixture) continue;
      const summary = summaryById.get(String(fixture.id)) ?? summaryById.get(id);
      const matchFacts = factsById.get(String(fixture.id)) ?? factsById.get(id);
      const league = leagueById.get(String(fixture.competitionId));
      const revisionState = {
        fixtureUpdatedAt: this.dateValue(fixture.updatedAt),
        fixtureCollectedAt: this.dateValue(fixture.source?.collectedAt),
        fixtureProviderUpdatedAt: this.dateValue(fixture.source?.providerUpdatedAt),
        leagueUpdatedAt: this.dateValue(league?.updatedAt),
        leagueCollectedAt: this.dateValue(league?.source?.collectedAt),
        summaryRevision: Number(summary?.revision ?? 0),
        summaryHash: String(summary?.payloadHash ?? ''),
        summaryUpdatedAt: this.dateValue(summary?.updatedAt ?? summary?.lastCollectedAt),
        factsRevision: Number(matchFacts?.revision ?? 0),
        factsSourceRevision: Number(matchFacts?.sourceRevision ?? 0),
        factsHash: String(matchFacts?.normalizationHash ?? ''),
        factsUpdatedAt: this.dateValue(matchFacts?.updatedAt ?? matchFacts?.normalizedAt),
      };
      const digest = createHash('sha256').update(JSON.stringify(revisionState)).digest('hex');
      result.set(id, Number.parseInt(digest.slice(0, 12), 16));
    }
    return result;
  }

  private dateValue(value: unknown): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
}
