import { createHash } from 'node:crypto';

export interface PredictionSourceFixtureLike {
  id: string;
  competitionId?: string;
  seasonId?: string;
  competitors?: Array<{ teamId?: string }>;
}

export interface PredictionSourceRevisionReader {
  getCurrentRevisions(entity: 'FIXTURE', entityIds: string[]): Promise<Map<string, number>>;
}

export interface PredictionSourceRevisionSnapshot {
  fixtureSourceRevision: number;
  fingerprint: string;
}

const uniqueIds = (values: Array<string | undefined | null>): string[] =>
  [...new Set(values.map((value) => String(value ?? '').trim()).filter(Boolean))].sort();

/**
 * Creates a deterministic source fingerprint from the canonical Sports
 * generation. Fixture revisions include the persisted fixture, league,
 * Summary and normalized match-facts snapshots. Team roster, lineup and
 * provider-event revisions are intentionally absent from the new architecture.
 */
export async function getPredictionSourceRevisionSnapshots(
  fixtures: PredictionSourceFixtureLike[],
  revisions: PredictionSourceRevisionReader,
): Promise<Map<string, PredictionSourceRevisionSnapshot>> {
  const uniqueFixturesById = new Map<string, PredictionSourceFixtureLike>();
  for (const fixture of fixtures) {
    const id = String(fixture?.id ?? '').trim();
    if (id) uniqueFixturesById.set(id, fixture);
  }

  const rows = [...uniqueFixturesById.values()];
  const fixtureIds = uniqueIds(rows.map((fixture) => fixture.id));
  const fixtureRevisions = fixtureIds.length
    ? await revisions.getCurrentRevisions('FIXTURE', fixtureIds)
    : new Map<string, number>();

  const snapshots = new Map<string, PredictionSourceRevisionSnapshot>();
  for (const fixture of rows) {
    const fixtureId = String(fixture.id);
    const fixtureSourceRevision = Number(fixtureRevisions.get(fixtureId) ?? 0);
    const sourceState = {
      fixture: [fixtureId, fixtureSourceRevision],
      competitionId: String(fixture.competitionId ?? ''),
      seasonId: String(fixture.seasonId ?? ''),
      participatingTeams: uniqueIds((fixture.competitors ?? []).map((item) => item.teamId)),
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(sourceState))
      .digest('hex');
    snapshots.set(fixtureId, { fixtureSourceRevision, fingerprint });
  }
  return snapshots;
}
