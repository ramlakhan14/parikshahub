import { OUTBOX_MIGRATION_SQL } from '../../../packages/shared/src/index.js';

export const PAYMENT_MIGRATIONS = [
  {
    id: '001_payment_init',
    sql: `
      ${OUTBOX_MIGRATION_SQL}

      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        applicant_id TEXT NOT NULL,
        purpose TEXT NOT NULL, -- 'EXAM_FEE' | 'OBJECTION_FEE'
        reference_id TEXT NOT NULL, -- 'EXAM' or objectionId
        amount_inr INT NOT NULL,
        status TEXT NOT NULL, -- 'WAIVED' | 'INITIATED' | 'PAID' | 'FAILED' | 'REFUNDED'
        gateway_txn_id TEXT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (applicant_id, purpose, reference_id)
      );

      CREATE TABLE IF NOT EXISTS payment_callbacks (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL,
        gateway_txn_id TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL, -- 'CALLBACK' | 'STATUS_POLL'
        raw_payload JSONB NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS refunds (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL UNIQUE,
        applicant_id TEXT NOT NULL,
        objection_id TEXT NOT NULL UNIQUE,
        amount_inr INT NOT NULL,
        status TEXT NOT NULL, -- 'COMPLETED'
        gateway_refund_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
];
