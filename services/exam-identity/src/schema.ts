import { pgTable, text, integer, boolean, timestamp, jsonb } from 'drizzle-orm/pg-core';
import { OUTBOX_MIGRATION_SQL } from '../../../packages/shared/src/index.js';

export const usersTable = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(),
  name: text('name').notNull(),
  applicantId: text('applicant_id'),
  departmentId: text('department_id'),
  hubId: text('hub_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const applicantsTable = pgTable('applicants', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().unique(),
  fullName: text('full_name').notNull(),
  dob: text('dob').notNull(),
  phone: text('phone').notNull(),
  email: text('email').notNull(),
  prefDistrict1: text('pref_district_1').notNull(),
  prefDistrict2: text('pref_district_2').notNull(),
  prefDistrict3: text('pref_district_3').notNull(),
  requiresGroundFloor: boolean('requires_ground_floor').notNull().default(false),
  requiresScribe: boolean('requires_scribe').notNull().default(false),
  feeWaiverEligible: boolean('fee_waiver_eligible').notNull().default(false),
  photoKey: text('photo_key').notNull(),
  photoVersion: integer('photo_version').notNull().default(1),
  appliedAt: timestamp('applied_at', { withTimezone: true }).defaultNow().notNull(),
});

export const centresTable = pgTable('centres', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  districtId: text('district_id').notNull(),
  districtName: text('district_name').notNull(),
  totalSeats: integer('total_seats').notNull(),
  groundFloorSeats: integer('ground_floor_seats').notNull(),
  status: text('status').notNull().default('ACTIVE'), // ACTIVE | CANCELLED
});

export const shiftsTable = pgTable('shifts', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  examDate: text('exam_date').notNull(),
  label: text('label').notNull(),
});

export const departmentsTable = pgTable('departments', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  postsCount: integer('posts_count').notNull(),
  webhookUrl: text('webhook_url').notNull(),
  webhookSecret: text('webhook_secret').notNull(),
});

export const EXAM_IDENTITY_MIGRATIONS = [
  {
    id: '001_exam_identity_init',
    sql: `
      ${OUTBOX_MIGRATION_SQL}

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        name TEXT NOT NULL,
        applicant_id TEXT NULL,
        department_id TEXT NULL,
        hub_id TEXT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS applicants (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        dob TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT NOT NULL,
        pref_district_1 TEXT NOT NULL,
        pref_district_2 TEXT NOT NULL,
        pref_district_3 TEXT NOT NULL,
        requires_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
        requires_scribe BOOLEAN NOT NULL DEFAULT FALSE,
        fee_waiver_eligible BOOLEAN NOT NULL DEFAULT FALSE,
        photo_key TEXT NOT NULL,
        photo_version INT NOT NULL DEFAULT 1,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS districts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS centres (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        district_id TEXT NOT NULL,
        district_name TEXT NOT NULL,
        total_seats INT NOT NULL CHECK (total_seats >= 1),
        ground_floor_seats INT NOT NULL CHECK (ground_floor_seats >= 0 AND ground_floor_seats <= total_seats),
        status TEXT NOT NULL DEFAULT 'ACTIVE'
      );

      CREATE TABLE IF NOT EXISTS shifts (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        exam_date TEXT NOT NULL,
        label TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS departments (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        posts_count INT NOT NULL,
        webhook_url TEXT NOT NULL,
        webhook_secret TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
];
