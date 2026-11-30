'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadMongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return '';
  const contents = fs.readFileSync(envPath, 'utf8');
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*MONGODB_URI\s*=\s*(.*)\s*$/);
    if (!match) continue;
    return match[1].replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return '';
}

const REQUIRED_COLLECTIONS = [
  'sports_leagues',
  'sports_fixtures',
  'sports_match_summaries',
  'sports_team_performance',
  'sports_head_to_head',
  'sports_collection_lane_jobs',
  'sports_canonical_bootstrap_states',
  'sports_match_intelligence_states',
  'sports_youtube_highlights',
  'sports_provider_rate_limits',
];

const INDEXES = [
  { collection: 'sports_leagues', key: { id: 1 }, name: 'uq_sports_leagues_id', unique: true, uniqueField: 'id' },
  { collection: 'sports_fixtures', key: { id: 1 }, name: 'uq_sports_fixtures_id', unique: true, uniqueField: 'id' },
  { collection: 'sports_fixtures', key: { competitionId: 1, kickoffAt: 1 }, name: 'ix_sports_fixtures_competition_kickoff' },
  { collection: 'sports_fixtures', key: { 'competitors.teamId': 1, kickoffAt: -1 }, name: 'ix_sports_fixtures_team_kickoff' },
  { collection: 'sports_match_summaries', key: { fixtureId: 1 }, name: 'uq_sports_match_summaries_fixture', unique: true, uniqueField: 'fixtureId' },
  { collection: 'sports_team_performance', key: { teamId: 1 }, name: 'uq_sports_team_performance_team', unique: true, uniqueField: 'teamId' },
  { collection: 'sports_head_to_head', key: { id: 1 }, name: 'uq_sports_head_to_head_id', unique: true, uniqueField: 'id' },
  { collection: 'sports_collection_lane_jobs', key: { jobKey: 1 }, name: 'uq_sports_collection_lane_job_key', unique: true, uniqueField: 'jobKey' },
  {
    collection: 'sports_collection_lane_jobs',
    key: { status: 1, provider: 1, scheduledFor: 1, priority: -1, createdAt: 1 },
    name: 'ix_sports_lane_jobs_provider_due_priority',
  },
  {
    collection: 'sports_collection_lane_jobs',
    key: { status: 1, lane: 1, scheduledFor: 1, priority: -1 },
    name: 'ix_sports_lane_jobs_lane_due_priority',
  },
  {
    collection: 'sports_collection_lane_jobs',
    key: { status: 1, leaseExpiresAt: 1 },
    name: 'ix_sports_lane_jobs_expired_lease',
  },
  {
    collection: 'sports_collection_lane_jobs',
    key: { 'scope.fixtureId': 1, lane: 1, 'scope.operation': 1, status: 1 },
    name: 'ix_sports_lane_jobs_fixture_operation',
  },
  {
    collection: 'sports_collection_lane_jobs',
    key: { 'scope.leagueId': 1, lane: 1, 'scope.calendarDate': 1, status: 1 },
    name: 'ix_sports_lane_jobs_league_date',
  },
  { collection: 'sports_canonical_bootstrap_states', key: { key: 1 }, name: 'uq_sports_canonical_bootstrap_key', unique: true, uniqueField: 'key' },
  { collection: 'sports_match_intelligence_states', key: { key: 1 }, name: 'uq_sports_match_intelligence_key', unique: true, uniqueField: 'key' },
  { collection: 'sports_youtube_highlights', key: { fixtureId: 1 }, name: 'uq_sports_youtube_highlight_fixture', unique: true, uniqueField: 'fixtureId' },
  { collection: 'sports_provider_rate_limits', key: { provider: 1, endpoint: 1 }, name: 'uq_sports_provider_rate_limit_provider_endpoint', unique: true },
];

function sameKey(left, right) {
  const a = Object.entries(left || {});
  const b = Object.entries(right || {});
  return a.length === b.length && b.every(([field, direction]) => left[field] === direction);
}

async function hasDuplicateStringValues(collection, field) {
  const rows = await collection.aggregate([
    { $match: { [field]: { $type: 'string' } } },
    { $group: { _id: `$${field}`, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 10 },
  ]).toArray();
  return rows;
}

async function main() {
  const uri = loadMongoUri();
  if (!uri) throw new Error('MONGODB_URI was not found in the process environment or backend .env file.');

  const mongoose = require('mongoose');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15_000 });
  const db = mongoose.connection.db;
  if (!db) throw new Error('Mongoose connected without a database handle.');

  const failures = [];
  const results = [];
  try {
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name));
    for (const collectionName of REQUIRED_COLLECTIONS) {
      if (existing.has(collectionName)) continue;
      await db.createCollection(collectionName);
      existing.add(collectionName);
      console.log(`Created empty collection: ${collectionName}`);
    }

    for (const spec of INDEXES) {
      const collection = db.collection(spec.collection);
      const currentIndexes = await collection.listIndexes().toArray();
      const equivalent = currentIndexes.find((index) => sameKey(index.key, spec.key));

      if (equivalent && (!spec.unique || equivalent.unique === true)) {
        results.push({ collection: spec.collection, index: spec.name, status: 'ALREADY_PRESENT' });
        continue;
      }

      if (equivalent && spec.unique && equivalent.unique !== true) {
        failures.push({
          collection: spec.collection,
          index: spec.name,
          error: `A non-unique index already exists for ${JSON.stringify(spec.key)}. It was not dropped or replaced automatically.`,
        });
        continue;
      }

      if (spec.unique && spec.uniqueField) {
        const duplicates = await hasDuplicateStringValues(collection, spec.uniqueField);
        if (duplicates.length) {
          failures.push({
            collection: spec.collection,
            index: spec.name,
            error: `Duplicate ${spec.uniqueField} values prevent a safe unique index. Sample duplicates: ${JSON.stringify(duplicates)}`,
          });
          continue;
        }
      }

      const options = { name: spec.name };
      if (spec.unique) {
        // Match the canonical Mongoose schema's unique index exactly.
        // If malformed/null identities exist, MongoDB refuses the index and
        // the migration reports the failure without removing any data.
        options.unique = true;
      }

      try {
        await collection.createIndex(spec.key, options);
        results.push({ collection: spec.collection, index: spec.name, status: 'CREATED' });
      } catch (error) {
        failures.push({
          collection: spec.collection,
          index: spec.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } finally {
    await mongoose.disconnect();
  }

  console.log('\nIndex migration results:');
  for (const result of results) console.log(`${result.status}: ${result.collection}.${result.index}`);
  for (const failure of failures) console.error(`FAILED: ${failure.collection}.${failure.index}: ${failure.error}`);
  console.log(`\nCreated/already present: ${results.length}; failed: ${failures.length}`);

  if (failures.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
