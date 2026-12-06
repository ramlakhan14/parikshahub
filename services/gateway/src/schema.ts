import { OUTBOX_MIGRATION_SQL } from '../../../packages/shared/src/index.js';

export const READMODEL_MIGRATIONS = [
  {
    id: '001_readmodel_init',
    sql: `
      ${OUTBOX_MIGRATION_SQL}

      CREATE TABLE IF NOT EXISTS qr_cards_readmodel (
        card_token TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        applicant_id TEXT NOT NULL,
        revision INT NOT NULL,
        centre_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        seat_number INT NOT NULL,
        photo_version INT NOT NULL,
        status TEXT NOT NULL, -- VALID | INVALID
        invalidation_reason TEXT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS result_revisions_readmodel (
        revision INT PRIMARY KEY,
        key_version INT NOT NULL,
        norm_version INT NOT NULL,
        reason TEXT NOT NULL,
        published_at TIMESTAMPTZ NOT NULL,
        merit_hash TEXT NOT NULL,
        normalisation_params JSONB NOT NULL,
        schema_version_seen INT NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS candidate_results_readmodel (
        applicant_id TEXT NOT NULL,
        revision INT NOT NULL,
        shift_id TEXT NOT NULL,
        sheet_id TEXT NOT NULL,
        image_key TEXT NOT NULL,
        key_version INT NOT NULL,
        norm_version INT NOT NULL,
        raw_score NUMERIC(8,2) NOT NULL,
        normalised_score NUMERIC(8,2) NOT NULL,
        previous_raw_score NUMERIC(8,2) NULL,
        delta_explanation TEXT NOT NULL,
        correct_count INT NOT NULL,
        wrong_count INT NOT NULL,
        rank INT NOT NULL,
        selected_department_id TEXT NULL,
        PRIMARY KEY (applicant_id, revision)
      );
    `,
  },
];
