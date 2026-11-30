import { SettlementProcessorService } from './settlement-processor.service';

const makeMatch = (state: 'COMPLETED' | 'LIVE' | 'SCHEDULED' = 'COMPLETED') => ({
  fixture: {
    id: 'fixture-1',
    espnEventId: 'espn-1',
    competitionId: 'competition-1',
    seasonId: 'season-1',
    seasonYear: 2026,
    status: { state, isFinal: state === 'COMPLETED' },
    completedAt: state === 'COMPLETED' ? new Date('2026-11-30T18:00:00.000Z') : undefined,
    competitors: [],
  },
  competition: { id: 'competition-1', slug: 'eng.1', name: 'Premier League' },
  season: null,
  homeTeam: null,
  awayTeam: null,
  timeline: [],
  latestOdds: null,
  matchSummary: null,
  matchFacts: null,
}) as any;

const makeFacts = () => ({
  eventId: 'fixture-1',
  leagueId: 'competition-1',
  homeTeamId: 'team-home',
  awayTeamId: 'team-away',
  homeTeamName: 'Home FC',
  awayTeamName: 'Away FC',
  isFinished: true,
  fixtureState: 'COMPLETED',
  firstHalfComplete: true,
  secondHalfComplete: true,
  homeGoals: 0,
  awayGoals: 0,
  periodScoresAvailable: false,
  goalEventsComplete: true,
  eventDetailsAvailable: false,
  timelineCoverageComplete: true,
  homeStats: { shots: 10 },
  awayStats: { shots: 8 },
  playerStats: {},
  playerNames: {},
  goals: [],
  cards: [],
  settlementBlockers: [],
  sourceDiagnostics: [],
  conflictingStats: [],
  sourceFingerprint: 'sports-source',
});

const createProcessor = (state: 'COMPLETED' | 'LIVE' | 'SCHEDULED' = 'COMPLETED') => {
  const match = makeMatch(state);
  const sportsRead = { getMatch: jest.fn().mockResolvedValue(match) };
  const factsService = { extract: jest.fn().mockReturnValue(makeFacts()) };
  const run = { _id: 'run-1' };
  const runModel = {
    findOneAndUpdate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(run) }),
    updateOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }) }),
  };
  const predictionSettlementService = { settleEvent: jest.fn().mockResolvedValue(undefined) };
  const betLabSettlementService = { settleEvent: jest.fn().mockResolvedValue(undefined) };
  const eventLog = { write: jest.fn().mockResolvedValue(undefined) };
  const queue = {
    assertProcessingLease: jest.fn().mockResolvedValue(undefined),
    ownsProcessingLease: jest.fn().mockResolvedValue(true),
  };

  const processor = new SettlementProcessorService(
    runModel as any,
    {} as any,
    sportsRead as any,
    factsService as any,
    predictionSettlementService as any,
    betLabSettlementService as any,
    eventLog as any,
    queue as any,
  );

  return { processor, sportsRead, factsService, predictionSettlementService, betLabSettlementService, queue };
};

describe('SettlementProcessorService canonical Sports processing', () => {
  const job = {
    eventId: 'fixture-1',
    jobKey: 'settle:fixture-1',
    sourceFingerprint: 'initial-source',
  } as any;

  it('asserts the processing lease and reads normalized Sports evidence before grading', async () => {
    const { processor, sportsRead, factsService, predictionSettlementService, betLabSettlementService, queue } = createProcessor();

    await processor.process(job);

    expect(queue.assertProcessingLease).toHaveBeenCalledWith(job);
    expect(sportsRead.getMatch).toHaveBeenCalledWith('fixture-1');
    expect(factsService.extract).toHaveBeenCalled();
    expect(predictionSettlementService.settleEvent).toHaveBeenCalled();
    expect(betLabSettlementService.settleEvent).toHaveBeenCalled();
  });

  it('does not invoke settlement grading for a scheduled fixture', async () => {
    const { processor, predictionSettlementService, betLabSettlementService } = createProcessor('SCHEDULED');

    await processor.process(job);

    expect(predictionSettlementService.settleEvent).not.toHaveBeenCalled();
    expect(betLabSettlementService.settleEvent).not.toHaveBeenCalled();
  });
});
