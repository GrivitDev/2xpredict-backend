'use strict';

/**
 * 2xPredict Stage 11 — MongoDB performance and index audit.
 *
 * Default mode is read-only. Pass --apply to add only the three reviewed,
 * non-unique compound indexes listed below. This script never drops indexes,
 * modifies documents, deletes collections, or changes collection validators.
 */

const path = require('node:path');

try {
  require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
} catch (_error) {
  // dotenv is supplied by the NestJS configuration stack. MONGODB_URI may also
  // be injected directly by the host process; failure to load .env is harmless.
}

const { MongoClient } = require('mongodb');

const APPLY = process.argv.includes('--apply');
const URI = process.env.MONGODB_URI;
const DATABASE_NAME = process.env.MONGODB_DB_NAME || undefined;

const COLLECTIONS = [
  'sports_fixtures',
  'sports_teams',
  'sports_match_summaries',
  'sports_queue_jobs',
  'sports_data_change_events',
  'sports_collection_states',
  'sports_team_forms',
  'sports_team_scoring_records',
  'sports_competition_scoring_totals',
  'sports_fixture_odds',
  'sports_fixture_odds_history',
  'sports_news_articles',
  'sports_youtube_highlights',
  'predictions_engine_queue',
  'predictions_engine_markets',
  'predictions_engine_market_history',
  'settlement_jobs',
  'settlement_runs',
  'bet_lab_tickets',
  'bet_lab_wallets',
  'bet_lab_wallet_ledgers',
];

const INDEX_RECOMMENDATIONS = [
  {
    collection: 'sports_queue_jobs',
    name: 'idx_sports_queue_active_competition_day',
    key: {
      type: 1,
      'scope.competitionId': 1,
      'scope.calendarDate': 1,
      status: 1,
    },
    reason:
      'Matches SportsQueueService.hasActiveJob(type, competitionId, calendarDate, active status).',
  },
  {
    collection: 'settlement_jobs',
    name: 'idx_settlement_event_active_latest',
    key: { eventId: 1, status: 1, updatedAt: -1 },
    reason:
      'Matches the settlement trigger lookup by eventId and active status, sorted by latest updatedAt.',
  },
  {
    collection: 'bet_lab_tickets',
    name: 'idx_bet_lab_ticket_leg_event_status',
    key: { 'legs.eventId': 1, status: 1 },
    reason:
      'Matches SettlementQueueService checking whether an active ticket contains a leg for a fixture.',
  },
];

const EXPLAIN_PROBES = [
  {
    collection: 'sports_queue_jobs',
    label: 'Sports active competition/day queue lookup',
    filter: {
      type: 'MATCH_SUMMARY_COLLECTION',
      'scope.competitionId': '__stage11_probe__',
      'scope.calendarDate': '20000101',
      status: { $in: ['PENDING', 'PROCESSING'] },
    },
    sort: {},
  },
  {
    collection: 'settlement_jobs',
    label: 'Latest active settlement job per fixture',
    filter: {
      eventId: '__stage11_probe__',
      status: { $in: ['QUEUED', 'RETRY', 'PARTIAL', 'PROCESSING'] },
    },
    sort: { updatedAt: -1 },
  },
  {
    collection: 'bet_lab_tickets',
    label: 'Active Bet Lab ticket containing a fixture leg',
    filter: {
      status: { $in: ['OPEN', 'PENDING_SETTLEMENT'] },
      legs: { $elemMatch: { eventId: '__stage11_probe__' } },
    },
    sort: {},
  },
];

function formatBytes(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number)) return 'n/a';
  if (number >= 1024 ** 3) return `${(number / (1024 ** 3)).toFixed(2)} GB`;
  if (number >= 1024 ** 2) return `${(number / (1024 ** 2)).toFixed(2)} MB`;
  if (number >= 1024) return `${(number / 1024).toFixed(2)} KB`;
  return `${number.toFixed(0)} B`;
}

function sameKeyPattern(left, right) {
  const leftEntries = Object.entries(left || {});
  const rightEntries = Object.entries(right || {});
  return leftEntries.length === rightEntries.length && leftEntries.every(
    ([field, direction], index) =>
      rightEntries[index] &&
      rightEntries[index][0] === field &&
      rightEntries[index][1] === direction,
  );
}

function keyPatternStartsWith(shorter, longer) {
  const a = Object.entries(shorter || {});
  const b = Object.entries(longer || {});
  if (!a.length || a.length >= b.length) return false;
  return a.every(([field, direction], index) =>
    b[index] && b[index][0] === field && b[index][1] === direction,
  );
}

function getPlanSummary(explain) {
  const winning = explain?.queryPlanner?.winningPlan || {};
  const stages = new Set();
  const indexes = new Set();

  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 30) return;
    if (typeof node.stage === 'string') stages.add(node.stage);
    if (typeof node.indexName === 'string') indexes.add(node.indexName);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'inputStage' || key === 'inputStages' || key === 'children' || key === 'queryPlan' || key === 'shards') {
        if (Array.isArray(value)) value.forEach((child) => visit(child, depth + 1));
        else visit(value, depth + 1);
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Winning-plan wrappers differ slightly across MongoDB versions.
        if (value.stage || value.inputStage || value.inputStages || value.queryPlan) {
          visit(value, depth + 1);
        }
      }
    }
  };

  visit(winning);
  return {
    stages: [...stages],
    indexes: [...indexes],
    nReturned: explain?.executionStats?.nReturned ?? null,
    totalKeysExamined: explain?.executionStats?.totalKeysExamined ?? null,
    totalDocsExamined: explain?.executionStats?.totalDocsExamined ?? null,
    executionTimeMillis: explain?.executionStats?.executionTimeMillis ?? null,
  };
}

async function collectionExists(db, name) {
  const rows = await db.listCollections({ name }, { nameOnly: true }).toArray();
  return rows.length > 0;
}

async function listIndexes(collection) {
  try {
    return await collection.listIndexes().toArray();
  } catch (error) {
    if (error && (error.codeName === 'NamespaceNotFound' || error.code === 26)) return [];
    throw error;
  }
}

async function reportCollection(db, name) {
  const collection = db.collection(name);
  if (!(await collectionExists(db, name))) {
    console.log(`\n[COLLECTION] ${name}: not present (not created by this audit)`);
    return;
  }

  console.log(`\n[COLLECTION] ${name}`);
  try {
    const stats = await db.command({ collStats: name, scale: 1 });
    console.log(`  documents: ${stats.count ?? 'n/a'}`);
    console.log(`  logical data: ${formatBytes(stats.size)}`);
    console.log(`  storage: ${formatBytes(stats.storageSize)}`);
    console.log(`  indexes: ${stats.nindexes ?? 'n/a'}`);
    console.log(`  index storage: ${formatBytes(stats.totalIndexSize)}`);
    console.log(`  average document: ${formatBytes(stats.avgObjSize)}`);
    if (stats.indexSizes && Object.keys(stats.indexSizes).length) {
      for (const [indexName, size] of Object.entries(stats.indexSizes)) {
        console.log(`    index-size ${indexName}: ${formatBytes(size)}`);
      }
    }
  } catch (error) {
    console.log(`  collStats unavailable: ${error.message}`);
  }

  const indexes = await listIndexes(collection);
  console.log(`  index definitions (${indexes.length}):`);
  for (const index of indexes) {
    const flags = [
      index.unique ? 'unique' : null,
      index.sparse ? 'sparse' : null,
      index.expireAfterSeconds !== undefined ? `TTL ${index.expireAfterSeconds}s` : null,
      index.hidden ? 'hidden' : null,
    ].filter(Boolean).join(', ');
    console.log(`    ${index.name}: ${JSON.stringify(index.key)}${flags ? ` [${flags}]` : ''}`);
  }

  try {
    const accessRows = await collection.aggregate([{ $indexStats: {} }]).toArray();
    const accessByName = new Map(accessRows.map((row) => [row.name, row.accesses || {}]));
    console.log('  index access counters (since the timestamp shown; zero is not proof of an unused index):');
    for (const index of indexes) {
      const access = accessByName.get(index.name);
      if (!access) continue;
      console.log(`    ${index.name}: ops=${access.ops ?? 'n/a'}, since=${access.since ? new Date(access.since).toISOString() : 'n/a'}`);
    }
  } catch (error) {
    console.log(`  $indexStats unavailable: ${error.message}`);
  }

  // Identify only simple prefix overlaps. These are review candidates, not drop instructions.
  const overlaps = [];
  for (let i = 0; i < indexes.length; i += 1) {
    for (let j = 0; j < indexes.length; j += 1) {
      if (i === j) continue;
      const shortIndex = indexes[i];
      const longIndex = indexes[j];
      if (shortIndex.name === '_id_' || longIndex.name === '_id_') continue;
      if (shortIndex.unique || shortIndex.sparse || shortIndex.partialFilterExpression || shortIndex.expireAfterSeconds !== undefined) continue;
      if (longIndex.sparse || longIndex.partialFilterExpression || longIndex.expireAfterSeconds !== undefined) continue;
      const shortCollation = JSON.stringify(shortIndex.collation || null);
      const longCollation = JSON.stringify(longIndex.collation || null);
      if (shortCollation !== longCollation) continue;
      if (keyPatternStartsWith(shortIndex.key, longIndex.key)) {
        overlaps.push(`${shortIndex.name} is a non-unique prefix of ${longIndex.name}`);
      }
    }
  }
  if (overlaps.length) {
    console.log('  possible index-prefix overlaps (investigate $indexStats and query plans; never drop automatically):');
    for (const overlap of [...new Set(overlaps)]) console.log(`    ${overlap}`);
  }
}

async function runExplainProbes(db, label) {
  console.log(`\n[QUERY PLAN PROBES — ${label}]`);
  for (const probe of EXPLAIN_PROBES) {
    if (!(await collectionExists(db, probe.collection))) {
      console.log(`  ${probe.label}: collection absent; skipped`);
      continue;
    }
    try {
      let cursor = db.collection(probe.collection).find(probe.filter, { projection: { _id: 1 } });
      if (Object.keys(probe.sort).length) cursor = cursor.sort(probe.sort);
      cursor = cursor.limit(1);
      const explain = await cursor.explain('executionStats');
      const summary = getPlanSummary(explain);
      console.log(`  ${probe.label}: ${JSON.stringify(summary)}`);
    } catch (error) {
      console.log(`  ${probe.label}: explain unavailable: ${error.message}`);
    }
  }
}

async function ensureRecommendedIndexes(db) {
  console.log('\n[INDEX MIGRATION]');
  for (const recommendation of INDEX_RECOMMENDATIONS) {
    const exists = await collectionExists(db, recommendation.collection);
    if (!exists) {
      console.log(`  SKIP ${recommendation.collection}.${recommendation.name}: collection does not exist yet.`);
      continue;
    }

    const collection = db.collection(recommendation.collection);
    const indexes = await listIndexes(collection);
    const nameCollision = indexes.find((index) => index.name === recommendation.name);
    if (nameCollision && !sameKeyPattern(nameCollision.key, recommendation.key)) {
      throw new Error(
        `Index name collision on ${recommendation.collection}.${recommendation.name}: existing key ${JSON.stringify(nameCollision.key)} differs from proposed ${JSON.stringify(recommendation.key)}. Resolve manually; no changes were made to this index.`,
      );
    }

    const sameKeys = indexes.find((index) => sameKeyPattern(index.key, recommendation.key));
    if (sameKeys) {
      console.log(`  EXISTS ${recommendation.collection}.${sameKeys.name}: key pattern already present.`);
      continue;
    }

    if (!APPLY) {
      console.log(`  WOULD CREATE ${recommendation.collection}.${recommendation.name}: ${JSON.stringify(recommendation.key)}`);
      console.log(`    reason: ${recommendation.reason}`);
      continue;
    }

    await collection.createIndex(recommendation.key, { name: recommendation.name });
    console.log(`  CREATED ${recommendation.collection}.${recommendation.name}`);
  }
}

async function main() {
  if (!URI) {
    throw new Error(
      'MONGODB_URI is not set. Set it in backend/.env or the process environment before running this script.',
    );
  }

  console.log('2xPredict Stage 11 — MongoDB Database Audit');
  console.log(`mode: ${APPLY ? 'APPLY ADDITIVE INDEXES' : 'READ-ONLY AUDIT / DRY RUN'}`);
  console.log('safety: no records, collections, or existing indexes will be deleted or modified');

  const client = new MongoClient(URI, {
    serverSelectionTimeoutMS: 15_000,
    connectTimeoutMS: 15_000,
    appName: '2xPredict-Stage11-DatabaseAudit',
  });

  try {
    await client.connect();
    const db = client.db(DATABASE_NAME);
    const serverInfo = await db.admin().command({ buildInfo: 1 });
    console.log(`database: ${db.databaseName}`);
    console.log(`MongoDB server version: ${serverInfo.version || 'unknown'}`);

    try {
      const stats = await db.command({ dbStats: 1, scale: 1 });
      console.log(`database collections: ${stats.collections ?? 'n/a'}`);
      console.log(`database data: ${formatBytes(stats.dataSize)}`);
      console.log(`database storage: ${formatBytes(stats.storageSize)}`);
      console.log(`database indexes: ${stats.indexes ?? 'n/a'}`);
      console.log(`database index storage: ${formatBytes(stats.indexSize)}`);
    } catch (error) {
      console.log(`database-wide stats unavailable: ${error.message}`);
    }

    await runExplainProbes(db, 'BEFORE INDEX MIGRATION');
    await ensureRecommendedIndexes(db);

    if (APPLY) {
      await runExplainProbes(db, 'AFTER INDEX MIGRATION');
    }

    for (const name of COLLECTIONS) {
      await reportCollection(db, name);
    }

    console.log('\n[IMPORTANT] Index access counters are cumulative only since MongoDB began tracking them (often server start).');
    console.log('[IMPORTANT] Use this report to decide whether any existing index can be retired; this script never drops an index.');
    console.log('[DONE] Stage 11 audit completed.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(`[FAILED] ${error && error.message ? error.message : String(error)}`);
  process.exitCode = 1;
});
