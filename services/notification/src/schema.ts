import { OUTBOX_MIGRATION_SQL } from '../../../packages/shared/src/index.js';

export const NOTIFICATION_MIGRATIONS = [
  {
    id: '001_notification_init',
    sql: `
      ${OUTBOX_MIGRATION_SQL}

      CREATE TABLE IF NOT EXISTS notification_recipients (
        applicant_id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notification_departments (
        department_id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        webhook_url TEXT NOT NULL,
        webhook_secret TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candidate_notifications (
        id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        event_type TEXT NOT NULL, -- 'CENTRE_REASSIGNED' | 'RESULT_PUBLISHED' | 'RESULT_REVISED'
        revision_id TEXT NOT NULL,
        channel TEXT NOT NULL, -- 'SMS' | 'WHATSAPP'
        message TEXT NOT NULL,
        status TEXT NOT NULL, -- 'QUEUED' | 'SENT' | 'DELIVERED' | 'DROPPED_SUSPECTED' | 'FAILED'
        vendor_msg_id TEXT NULL,
        sent_at TIMESTAMPTZ NULL,
        delivered_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (candidate_id, event_type, revision_id, channel)
      );

      CREATE TABLE IF NOT EXISTS department_deliveries (
        id TEXT PRIMARY KEY,
        department_id TEXT NOT NULL,
        revision INT NOT NULL,
        event_id TEXT NOT NULL,
        payload JSONB NOT NULL,
        payload_raw TEXT NOT NULL,
        signature TEXT NOT NULL,
        status TEXT NOT NULL, -- 'PENDING' | 'DELIVERED' | 'RETRYING' | 'DLQ'
        attempts INT NOT NULL DEFAULT 0,
        last_error TEXT NULL,
        next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        delivered_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (department_id, revision)
      );
    `,
  },
];
