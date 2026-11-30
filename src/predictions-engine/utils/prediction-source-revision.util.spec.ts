import { getPredictionSourceRevisionSnapshots } from './prediction-source-revision.util';
import type { PredictionSourceFixtureLike } from './prediction-source-revision.util';

describe('getPredictionSourceRevisionSnapshots', () => {
  const fixture: PredictionSourceFixtureLike = {
    id: 'fixture-1',
    competitionId: 'competition-1',
    seasonId: 'season-1',
    competitors: [{ teamId: 'team-home' }, { teamId: 'team-away' }],
  };

  it('creates a deterministic fingerprint from the canonical Sports fixture revision', async () => {
    const revisions = {
      getCurrentRevisions: jest.fn(async (_entity: 'FIXTURE', ids: string[]) =>
        new Map<string, number>(ids.map((id): [string, number] => [id, 3])),
      ),
    };

    const [first] = await Promise.all([
      getPredictionSourceRevisionSnapshots([fixture], revisions),
      getPredictionSourceRevisionSnapshots([{
        ...fixture,
        competitors: [...(fixture.competitors ?? [])].reverse(),
      }], revisions),
    ]);
    const second = await getPredictionSourceRevisionSnapshots([{
      ...fixture,
      competitors: [...(fixture.competitors ?? [])].reverse(),
    }], revisions);

    expect(first.get('fixture-1')?.fixtureSourceRevision).toBe(3);
    expect(first.get('fixture-1')?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(first.get('fixture-1')?.fingerprint).toBe(second.get('fixture-1')?.fingerprint);
    expect(revisions.getCurrentRevisions).toHaveBeenCalledWith('FIXTURE', ['fixture-1']);
  });

  it('changes the fingerprint when the canonical fixture revision advances', async () => {
    let fixtureRevision = 12;
    const revisions = {
      getCurrentRevisions: jest.fn(async (_entity: 'FIXTURE', ids: string[]) =>
        new Map<string, number>(ids.map((id): [string, number] => [id, fixtureRevision])),
      ),
    };

    const before = (await getPredictionSourceRevisionSnapshots([fixture], revisions)).get('fixture-1');
    fixtureRevision = 13;
    const after = (await getPredictionSourceRevisionSnapshots([fixture], revisions)).get('fixture-1');

    expect(after?.fixtureSourceRevision).not.toBe(before?.fixtureSourceRevision);
    expect(after?.fingerprint).not.toBe(before?.fingerprint);
  });
});
