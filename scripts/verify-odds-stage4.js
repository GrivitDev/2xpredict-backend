#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = process.cwd();
const ts = require(require.resolve('typescript', {
  paths: [root, path.join(root, 'backend')],
}));
const oddsRoot = path.join(root, 'backend', 'src', 'odds');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), '2xp-odds-stage4-'));

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function compile(relativePath) {
  const absolutePath = path.join(root, relativePath);
  const source = fs.readFileSync(absolutePath, 'utf8');
  const result = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      experimentalDecorators: true,
      emitDecoratorMetadata: false,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
    fileName: absolutePath,
  });
  const errors = (result.diagnostics || []).filter(
    (item) => item.category === ts.DiagnosticCategory.Error,
  );
  assert.equal(
    errors.length,
    0,
    `${relativePath}: ${errors.map((item) => ts.flattenDiagnosticMessageText(item.messageText, '\n')).join('\n')}`,
  );

  const outputPath = path.join(
    tempRoot,
    path.relative(root, absolutePath).replace(/\.ts$/, '.js'),
  );
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, result.outputText);
  return outputPath;
}

function createFixtureMatch() {
  const now = new Date('2026-11-30T12:00:00.000Z');
  const kickoffAt = new Date(now.getTime() + 5 * 24 * 60 * 60_000);
  return {
    fixture: {
      id: 'stage4-fixture',
      competitionId: 'stage4-competition',
      kickoffAt,
      updatedAt: now,
      source: { collectedAt: now, providerUpdatedAt: now },
      status: { state: 'SCHEDULED', isFinal: false },
      retentionExpiresAt: null,
      competitors: [
        { teamId: 'team-home', homeAway: 'HOME', score: null },
        { teamId: 'team-away', homeAway: 'AWAY', score: null },
      ],
    },
    homeTeam: { displayName: 'Home FC' },
    awayTeam: { displayName: 'Away FC' },
    latestOdds: null,
  };
}

function createPersistenceService(OddsService, engine, match, existingCount = 0, currentCount = 0) {
  const batches = [];
  const countResults = [existingCount, currentCount];
  let countCalls = 0;
  const service = Object.create(OddsService.prototype);
  service.logger = { warn() {}, log() {}, error() {}, debug() {} };
  service.oddsModel = {
    countDocuments: () => {
      countCalls += 1;
      return { exec: async () => countResults.shift() ?? 0 };
    },
  };
  service.sportsRead = {
    getMatch: async () => match,
    getTeamData: async () => null,
    getHeadToHead: async () => null,
  };
  service.sportsRevisions = { getCurrentRevision: async () => 7 };
  service.sportsReadiness = { getFixtureReadiness: async () => null };
  service.pricingEngine = engine;
  service.assertFixtureSourceRevisionUnchanged = async () => undefined;
  service.archiveSupersededPriceRows = async () => undefined;
  service.writePriceDocuments = async (documents) => batches.push(documents);
  return { service, batches, get countCalls() { return countCalls; } };
}

async function main() {
  const sourceFiles = [
    'backend/src/odds/catalog/football-market-catalog.ts',
    'backend/src/odds/config/odds.config.ts',
    'backend/src/odds/services/odds-pricing-engine.service.ts',
    'backend/src/odds/utils/odds-provider-alignment.util.ts',
    'backend/src/odds/services/odds.service.ts',
    'backend/src/odds/schemas/fixture-odds.schema.ts',
    'backend/src/odds/schemas/fixture-odds-checkpoint.schema.ts',
    'backend/src/odds/schemas/fixture-odds-history.schema.ts',
  ];
  const outputFiles = new Map(sourceFiles.map((file) => [file, compile(file)]));

  const nestStub = path.join(tempRoot, 'node_modules', '@nestjs', 'common');
  fs.mkdirSync(nestStub, { recursive: true });
  fs.writeFileSync(
    path.join(nestStub, 'index.js'),
    [
      'exports.Injectable = () => (target) => target;',
      'exports.Logger = class { warn() {} log() {} error() {} debug() {} };',
    ].join('\n'),
  );

  const mongooseStub = path.join(tempRoot, 'node_modules', '@nestjs', 'mongoose');
  fs.mkdirSync(mongooseStub, { recursive: true });
  fs.writeFileSync(
    path.join(mongooseStub, 'index.js'),
    [
      'exports.InjectModel = () => () => undefined;',
      'exports.Prop = () => () => undefined;',
      'exports.Schema = () => (target) => target;',
      'exports.SchemaFactory = { createForClass: () => ({ index() {} }) };',
    ].join('\n'),
  );

  const {
    FOOTBALL_MARKET_CATALOG,
    ACTIVE_FOOTBALL_MARKET_IDS,
    expandCanonicalSelections,
  } = require(outputFiles.get(sourceFiles[0]));
  const {
    ODDS_CONFIG,
    getGrivitCheckpointAt,
    getGrivitCheckpointSchedule,
  } = require(outputFiles.get(sourceFiles[1]));
  const { OddsPricingEngineService } = require(outputFiles.get(sourceFiles[2]));
  const { alignFairProbability } = require(outputFiles.get(sourceFiles[3]));
  const { OddsService } = require(outputFiles.get(sourceFiles[4]));

  const expectedSelections = FOOTBALL_MARKET_CATALOG.reduce(
    (total, market) => total + expandCanonicalSelections(market).length,
    0,
  );
  assert.equal(FOOTBALL_MARKET_CATALOG.length, 51);
  assert.equal(ACTIVE_FOOTBALL_MARKET_IDS.length, 51);
  assert.equal(new Set(ACTIVE_FOOTBALL_MARKET_IDS).size, 51);
  assert.equal(new Set(FOOTBALL_MARKET_CATALOG.map((market) => market.id)).size, 51);
  assert.equal(expectedSelections, 392);
  assert.ok(FOOTBALL_MARKET_CATALOG.every((market) => market.pricingEnabled === true));
  assert.ok(FOOTBALL_MARKET_CATALOG.every((market) => market.family !== 'PLAYER' && market.family !== 'EVENTS'));

  const engine = new OddsPricingEngineService();
  const makeContext = (overrides = {}) => ({
    match: {
      fixture: {
        id: 'stage4-fixture',
        competitionId: 'stage4-competition',
        competitors: [
          { teamId: 'team-home', homeAway: 'HOME' },
          { teamId: 'team-away', homeAway: 'AWAY' },
        ],
      },
      homeTeam: { displayName: 'Home FC' },
      awayTeam: { displayName: 'Away FC' },
    },
    homeScoring: null,
    awayScoring: null,
    homeAwayRecord: null,
    awayAwayRecord: null,
    competitionScoring: null,
    homeStatistics: null,
    awayStatistics: null,
    homeTeamData: null,
    awayTeamData: null,
    headToHead: null,
    readiness: {
      fixtureEligible: true,
      scoreMatrix: { ready: false },
      periodMatrix: { ready: false },
      teamStatistics: {},
    },
    ...overrides,
  });

  const verifyPrices = (label, prices) => {
    const coverage = engine.getCalculationCoverage(prices);
    assert.equal(prices.length, expectedSelections, `${label}: row count`);
    assert.equal(coverage.complete, true, `${label}: coverage complete`);
    assert.equal(coverage.expectedMarkets, 51);
    assert.equal(coverage.fullyPricedMarkets, 51);
    assert.equal(coverage.expectedSelections, 392);
    assert.equal(coverage.pricedSelections, 392);
    assert.equal(coverage.missingSelections, 0);
    assert.equal(coverage.duplicatePriceRows, 0);
    assert.equal(coverage.unexpectedPriceRows, 0);
    assert.ok(prices.every((price) =>
      Number.isFinite(price.fairProbability)
      && price.fairProbability > 0
      && price.fairProbability < 1
      && Number.isFinite(price.fairOdds)
      && price.fairOdds > 1
      && Number.isFinite(price.dataQuality)
      && price.dataQuality >= 0
      && price.dataQuality <= 1
      && Number.isFinite(price.sampleSize)
      && price.sampleSize >= 0
      && price.predictionReady === true,
    ), `${label}: each row must be a usable finite price`);
    return coverage;
  };

  const priorPrices = engine.calculate(makeContext());
  const priorCoverage = verifyPrices('prior-only scenario', priorPrices);
  assert.ok(priorPrices.every((price) => price.oddsBasis === 'PRIOR_ONLY'));

  const aggregate = (sampleSize, values) => ({
    fixturesWithStatistics: sampleSize,
    statistics: values.map(([key, name, average]) => ({ key, name, average, sampleSize })),
  });
  const sparsePrices = engine.calculate(makeContext({
    homeScoring: { fixturesPlayed: 2, averageGoalsFor: 1.8, averageGoalsAgainst: 1.1 },
    awayScoring: { fixturesPlayed: 2, averageGoalsFor: 1.3, averageGoalsAgainst: 1.5 },
    homeStatistics: aggregate(2, [
      ['wonCorners', 'Corners', 6.5],
      ['totalShots', 'Shots', 13],
      ['shotsOnTarget', 'Shots on Target', 4.6],
    ]),
    awayStatistics: aggregate(1, [
      ['wonCorners', 'Corners', 4.5],
      ['totalShots', 'Shots', 10.5],
    ]),
  }));
  const sparseCoverage = verifyPrices('sparse historical scenario', sparsePrices);
  assert.ok(sparsePrices.some((price) => price.marketId === 'MATCH_RESULT' && price.sampleSize === 2));
  assert.ok(sparsePrices.some((price) => price.marketId === 'TOTAL_CORNERS_OVER_UNDER' && price.oddsBasis === 'HISTORICAL_ONLY'));
  assert.ok(sparsePrices.some((price) => price.marketId === 'TOTAL_RED_CARDS_OVER_UNDER' && price.oddsBasis === 'PRIOR_ONLY'));

  const probabilityInvariantMarkets = [
    'MATCH_RESULT', 'HALF_TIME_RESULT', 'SECOND_HALF_RESULT', 'HALF_TIME_FULL_TIME',
    'CORRECT_SCORE', 'HALF_TIME_CORRECT_SCORE', 'EXACT_TOTAL_GOALS', 'TOTAL_GOALS_RANGE',
    'WINNING_MARGIN', 'MOST_GOALS_HALF', 'TOTAL_CORNERS_ODD_EVEN', 'CORNER_MATCH_RESULT',
  ];
  for (const marketId of probabilityInvariantMarkets) {
    const sum = priorPrices
      .filter((price) => price.marketId === marketId)
      .reduce((total, price) => total + price.fairProbability, 0);
    assert.ok(Math.abs(sum - 1) <= 0.0001, `${marketId} probability sum: ${sum}`);
  }

  const aligned = alignFairProbability(0.40, 0.65, 2, {
    ...ODDS_CONFIG.providerAlignment,
    probabilityFloor: ODDS_CONFIG.modelProbabilityFloor,
    probabilityCeiling: ODDS_CONFIG.modelProbabilityCeiling,
  });
  assert.equal(aligned.aligned, true);
  assert.equal(aligned.bookmakerCount, 2);
  assert.equal(aligned.weight, 0.45);
  assert.ok(aligned.fairProbability > 0.40 && aligned.fairProbability < 0.65);

  const withoutProvider = alignFairProbability(0.40, null, 0, {
    ...ODDS_CONFIG.providerAlignment,
    probabilityFloor: ODDS_CONFIG.modelProbabilityFloor,
    probabilityCeiling: ODDS_CONFIG.modelProbabilityCeiling,
  });
  assert.equal(withoutProvider.aligned, false);
  assert.equal(withoutProvider.weight, 0);
  assert.equal(withoutProvider.fairProbability, 0.40);

  assert.equal(ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff, 80);
  const kickoff = new Date('2026-12-01T12:00:00.000Z');
  assert.equal(getGrivitCheckpointAt(kickoff).toISOString(), '2026-11-28T04:00:00.000Z');
  assert.equal(
    getGrivitCheckpointSchedule(kickoff, new Date('2026-11-27T12:00:00.000Z')).toISOString(),
    '2026-11-28T04:00:00.000Z',
  );

  // Exercise the real OddsService calculation/persistence path with only the
  // database and Sports read boundaries replaced by deterministic test doubles.
  const match = createFixtureMatch();
  const persistence = createPersistenceService(OddsService, engine, match);
  const checkpointAt = new Date(
    match.fixture.kickoffAt.getTime()
      - ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff * 60 * 60_000,
  );
  const persistedCount = await persistence.service.calculateFixturePrices(
    match.fixture.id,
    'stage4-checkpoint',
    checkpointAt,
    match.fixture.kickoffAt,
  );
  const persistedRows = persistence.batches.flat();
  assert.equal(persistedCount, 392);
  assert.equal(persistedRows.length, 392);
  assert.equal(new Set(persistedRows.map((row) => `${row.marketId}:${row.selectionKey}:${row.line ?? '-'}`)).size, 392);
  assert.ok(persistedRows.every((row) => row.bookmaker === 'Grivit'));
  assert.ok(persistedRows.every((row) => row.pricingSource === 'GRIVIT_MODEL'));
  assert.ok(persistedRows.every((row) => row.priceType === 'ESTIMATED'));
  assert.ok(persistedRows.every((row) => row.predictionReady === true));
  assert.ok(persistedRows.every((row) => row.oddsBasis === 'PRIOR_ONLY'));
  assert.ok(persistedRows.every((row) => row.externalBookmakerCount === 0 && row.providerAlignmentWeight === 0));
  assert.ok(persistedRows.every((row) => Number.isFinite(row.decimalOdds) && row.decimalOdds >= 1.01));
  assert.ok(persistedRows.every((row) => row.checkpointId === 'stage4-checkpoint'));

  const idempotent = createPersistenceService(OddsService, engine, match, 392, 392);
  const idempotentCount = await idempotent.service.calculateFixturePrices(
    match.fixture.id,
    'stage4-checkpoint',
    checkpointAt,
    match.fixture.kickoffAt,
  );
  assert.equal(idempotentCount, 392);
  assert.equal(idempotent.countCalls, 2);
  assert.equal(idempotent.batches.length, 0, 'a complete identical snapshot must not be rewritten');

  const oddsServiceSource = read('backend/src/odds/services/odds.service.ts');
  const oddsWorkerSource = read('backend/src/odds/services/odds-worker.service.ts');
  const oddsModuleSource = read('backend/src/odds/odds.module.ts');
  const oddsSchemaSource = read('backend/src/odds/schemas/fixture-odds.schema.ts');
  const checkpointSchemaSource = read('backend/src/odds/schemas/fixture-odds-checkpoint.schema.ts');
  assert.ok(oddsServiceSource.includes('alignFairProbability'));
  assert.ok(oddsServiceSource.includes('archiveSupersededPriceRows'));
  assert.ok(oddsServiceSource.includes('writePriceDocuments'));
  assert.ok(oddsServiceSource.includes('getCurrentRevision'));
  assert.ok(oddsWorkerSource.includes('getGrivitCheckpointSchedule'));
  assert.ok(oddsWorkerSource.includes('enqueueIfMissing'));
  assert.ok(oddsModuleSource.includes('FixtureOddsCheckpointSchema'));
  assert.ok(oddsModuleSource.includes('FixtureOddsHistorySchema'));
  assert.ok(oddsSchemaSource.includes('uniq_fixture_market_selection_line'));
  assert.ok(checkpointSchemaSource.includes('uniq_fixture_odds_checkpoint_event'));

  // Syntax-check every TypeScript file in the final cumulative Odds delivery.
  const stageFiles = [];
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && full.endsWith('.ts')) stageFiles.push(full);
    }
  };
  walk(oddsRoot);
  for (const file of stageFiles) compile(path.relative(root, file));

  console.log(JSON.stringify({
    status: 'PASS',
    catalogueMarkets: FOOTBALL_MARKET_CATALOG.length,
    activeMarkets: ACTIVE_FOOTBALL_MARKET_IDS.length,
    expectedSelections,
    priorOnlySelections: priorCoverage.pricedSelections,
    sparseHistorySelections: sparseCoverage.pricedSelections,
    persistedSelections: persistedRows.length,
    idempotentSnapshotRewrites: idempotent.batches.length,
    probabilityInvariantMarkets: probabilityInvariantMarkets.length,
    providerAlignment: aligned.aligned,
    checkpointHoursBeforeKickoff: ODDS_CONFIG.pricingCheckpointHoursBeforeKickoff,
    typescriptFilesSyntaxChecked: stageFiles.length,
  }, null, 2));
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
