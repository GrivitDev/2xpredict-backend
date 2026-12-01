/**
 * Stage 3.3 indexes for advertisement analytics and public highlight reads.
 * Run with mongosh against the 2xPredict database.
 * All operations are idempotent because createIndex reuses matching definitions.
 */

const adsEvents = db.getCollection('ads_events');
adsEvents.createIndex(
  { createdAt: -1, type: 1 },
  { name: 'ad_events_created_type' },
);

const highlights = db.getCollection('sports_youtube_highlights');
highlights.createIndex(
  { status: 1, publishedAt: -1, _id: -1 },
  { name: 'status_1_publishedAt_-1__id_-1' },
);
highlights.createIndex(
  { competitionId: 1, status: 1, publishedAt: -1, _id: -1 },
  { name: 'competitionId_1_status_1_publishedAt_-1__id_-1' },
);

print('Stage 3.3 content and analytics indexes ensured.');
