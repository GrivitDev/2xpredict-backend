// Stage 3.2: supports referral history sorting and user referral-stat aggregation.
// Safe to run repeatedly; it creates the same named index if it does not exist.
db.referrals.createIndex(
  { referrerId: 1, createdAt: -1 },
  { name: 'referral_referrer_created_at' },
);
