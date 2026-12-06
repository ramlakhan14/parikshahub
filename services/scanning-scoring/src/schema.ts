import { OUTBOX_MIGRATION_SQL } from '../../../packages/shared/src/index.js';

export const SCANNING_SCORING_MIGRATIONS = [
  {
    id: '001_scanning_scoring_init',
    sql: `
      ${OUTBOX_MIGRATION_SQL}

      CREATE TABLE IF NOT EXISTS upload_sessions (
        id TEXT PRIMARY KEY,
        hub_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        batch_key TEXT NOT NULL UNIQUE,
        total_chunks INT NOT NULL,
        received_chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
        status TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | COMMITTED
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS answer_sheets (
        id TEXT PRIMARY KEY,
        applicant_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        hub_id TEXT NOT NULL,
        image_key TEXT NOT NULL,
        image_sha256 TEXT NOT NULL,
        status TEXT NOT NULL, -- PENDING_INGEST | INGESTED | NEEDS_REVIEW | CORRUPT_QUARANTINED | ABSENT_ANOMALY | SCORED
        answers JSONB NULL,
        review_reason TEXT NULL,
        reviewed_by TEXT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (applicant_id, shift_id),
        UNIQUE (image_sha256)
      );

      CREATE TABLE IF NOT EXISTS scan_alerts (
        id TEXT PRIMARY KEY,
        sheet_id TEXT NULL,
        hub_id TEXT NOT NULL,
        severity TEXT NOT NULL, -- ERROR | WARN
        alert_type TEXT NOT NULL, -- CORRUPT_IMAGE | ABSENT_ANOMALY | UNREADABLE_OMR
        message TEXT NOT NULL,
        acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS attendance_records (
        applicant_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        status TEXT NOT NULL, -- PRESENT | ABSENT
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (applicant_id, shift_id)
      );

      CREATE TABLE IF NOT EXISTS answer_keys (
        id TEXT PRIMARY KEY,
        shift_id TEXT NOT NULL,
        key_version INT NOT NULL,
        label TEXT NOT NULL, -- PROVISIONAL | REVISED | FINAL
        entries JSONB NOT NULL, -- Array<{questionNo, correctOptions, isDropped}>
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (shift_id, key_version)
      );

      CREATE TABLE IF NOT EXISTS key_objections (
        id TEXT PRIMARY KEY,
        applicant_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        question_no INT NOT NULL,
        claimed_option TEXT NOT NULL,
        reason TEXT NOT NULL,
        payment_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | UPHELD | REJECTED
        resolution_note TEXT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (applicant_id, shift_id, question_no)
      );

      CREATE TABLE IF NOT EXISTS sheet_scores (
        id TEXT PRIMARY KEY,
        sheet_id TEXT NOT NULL,
        applicant_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        key_version INT NOT NULL,
        image_key TEXT NOT NULL,
        raw_score NUMERIC(8,2) NOT NULL,
        correct_count INT NOT NULL,
        wrong_count INT NOT NULL,
        blank_count INT NOT NULL,
        dropped_bonus_count INT NOT NULL DEFAULT 0,
        scored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (sheet_id, key_version)
      );

      CREATE TABLE IF NOT EXISTS scoring_runs (
        id TEXT PRIMARY KEY,
        key_version INT NOT NULL,
        status TEXT NOT NULL, -- RUNNING | COMPLETED | FAILED
        total_sheets INT NOT NULL DEFAULT 0,
        scored_sheets INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS normalisation_runs (
        norm_version INT PRIMARY KEY,
        key_version INT NOT NULL,
        params JSONB NOT NULL,
        override_shift_stats JSONB NULL, -- optional fault simulation / manual override
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS result_revisions (
        revision INT PRIMARY KEY,
        key_version INT NOT NULL,
        norm_version INT NOT NULL,
        reason TEXT NOT NULL,
        published_at TIMESTAMPTZ NOT NULL,
        merit_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS merit_list (
        applicant_id TEXT PRIMARY KEY,
        shift_id TEXT NOT NULL,
        dob TEXT NOT NULL,
        sheet_id TEXT NOT NULL,
        image_key TEXT NOT NULL,
        key_version INT NOT NULL,
        norm_version INT NOT NULL,
        revision INT NOT NULL,
        raw_score NUMERIC(8,2) NOT NULL,
        normalised_score NUMERIC(8,2) NOT NULL,
        correct_count INT NOT NULL,
        wrong_count INT NOT NULL,
        rank INT NOT NULL,
        selected_department_id TEXT NULL
      );

      CREATE TABLE IF NOT EXISTS scoring_history_log (
        seq SERIAL PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS scoring_applicants_meta (
        applicant_id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        dob TEXT NOT NULL
      );
    `,
  },
];
