import { OUTBOX_MIGRATION_SQL } from '../../../packages/shared/src/index.js';

export const ALLOCATION_MIGRATIONS = [
  {
    id: '001_allocation_init',
    sql: `
      ${OUTBOX_MIGRATION_SQL}

      CREATE TABLE IF NOT EXISTS allocation_centres (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        district_id TEXT NOT NULL,
        district_name TEXT NOT NULL,
        total_seats INT NOT NULL,
        ground_floor_seats INT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE'
      );

      CREATE TABLE IF NOT EXISTS allocation_shifts (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        exam_date TEXT NOT NULL,
        label TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS allocation_applicants (
        applicant_id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        dob TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT NOT NULL,
        pref_district_1 TEXT NOT NULL,
        pref_district_2 TEXT NOT NULL,
        pref_district_3 TEXT NOT NULL,
        requires_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
        requires_scribe BOOLEAN NOT NULL DEFAULT FALSE,
        photo_key TEXT NOT NULL,
        photo_version INT NOT NULL DEFAULT 1,
        applied_at TIMESTAMPTZ NOT NULL,
        fee_settled BOOLEAN NOT NULL DEFAULT FALSE
      );

      CREATE TABLE IF NOT EXISTS centre_shift_inventory (
        centre_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        total_seats INT NOT NULL,
        ground_floor_seats INT NOT NULL,
        allocated_seats INT NOT NULL DEFAULT 0 CHECK (allocated_seats >= 0 AND allocated_seats <= total_seats),
        ground_floor_allocated INT NOT NULL DEFAULT 0 CHECK (ground_floor_allocated >= 0 AND ground_floor_allocated <= ground_floor_seats),
        PRIMARY KEY (centre_id, shift_id)
      );

      CREATE TABLE IF NOT EXISTS allocations (
        applicant_id TEXT PRIMARY KEY,
        centre_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        seat_number INT NOT NULL,
        ground_floor BOOLEAN NOT NULL,
        scribe_allowed BOOLEAN NOT NULL,
        preference_rank INT NOT NULL,
        allocation_run_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ALLOCATED', -- ALLOCATED | REASSIGNED
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (centre_id, shift_id, seat_number)
      );

      CREATE TABLE IF NOT EXISTS admit_cards (
        id TEXT PRIMARY KEY,
        applicant_id TEXT NOT NULL,
        revision INT NOT NULL,
        card_token TEXT NOT NULL UNIQUE,
        centre_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        seat_number INT NOT NULL,
        photo_version INT NOT NULL,
        pdf_key TEXT NOT NULL,
        status TEXT NOT NULL, -- VALID | INVALID
        invalidation_reason TEXT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (applicant_id, revision)
      );

      CREATE TABLE IF NOT EXISTS admit_card_jobs (
        id TEXT PRIMARY KEY,
        applicant_id TEXT NOT NULL,
        priority INT NOT NULL DEFAULT 1,
        reason TEXT NOT NULL DEFAULT 'BULK',
        status TEXT NOT NULL DEFAULT 'QUEUED', -- QUEUED | PROCESSING | DONE | FAILED
        worker_id TEXT NULL,
        lease_expires_at TIMESTAMPTZ NULL,
        attempts INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_admit_jobs_priority ON admit_card_jobs (status, priority DESC, created_at ASC);
    `,
  },
];
