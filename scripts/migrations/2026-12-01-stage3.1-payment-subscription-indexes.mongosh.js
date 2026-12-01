// Stage 3.1 — payment and subscription query indexes.
// Run once against the 2xPredict database with mongosh.
// These names match the corresponding Mongoose schema index definitions.

db.payments.createIndex(
  { userId: 1, type: 1, createdAt: -1 },
  { name: 'idx_payment_user_type_created' },
);

db.payments.createIndex(
  { userId: 1, status: 1, createdAt: -1 },
  { name: 'idx_payment_user_status_created' },
);

db.payments.createIndex(
  { status: 1, type: 1, createdAt: -1 },
  { name: 'idx_payment_status_type_created' },
);

db.subscriptions.createIndex(
  { userId: 1, isActive: 1, startDate: -1, expiryDate: 1 },
  { name: 'idx_subscription_user_entitlement' },
);

db.subscriptions.createIndex(
  { isActive: 1, startDate: 1, expiryDate: 1 },
  { name: 'idx_subscription_entitlement_window' },
);

print('Stage 3.1 payment and subscription indexes ensured.');
