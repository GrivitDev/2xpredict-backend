import { SportsMatchFactsSchema } from './match-facts.schema';
import { SportsMatchSummarySchema } from './match-summary.schema';

describe('Sports Summary / Facts storage contract', () => {
  it('retains the complete original ESPN Summary payload and revision metadata', () => {
    for (const path of ['rawPayload', 'payloadHash', 'revision', 'firstCollectedAt', 'lastCollectedAt']) {
      expect(SportsMatchSummarySchema.path(path)).toBeDefined();
    }
    expect(SportsMatchSummarySchema.path('rawPayload').options.required).toBe(true);
  });

  it('does not duplicate normalized facts or normalization metadata in raw Summary documents', () => {
    expect(SportsMatchSummarySchema.path('normalizedFacts')).toBeUndefined();
    expect(SportsMatchSummarySchema.path('normalization')).toBeUndefined();
  });

  it('stores canonical normalized facts in SportsMatchFacts only', () => {
    for (const path of [
      'normalizationHash', 'revision', 'matchResult', 'periodScores', 'teamStatistics',
      'playerAppearances', 'leaders', 'summaryEvents', 'sectionStatus',
    ]) {
      expect(SportsMatchFactsSchema.path(path)).toBeDefined();
    }
  });
});

