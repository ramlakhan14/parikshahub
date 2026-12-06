import express, { type Express } from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import {
  type DbClient,
  type BrokerAdapter,
  type CacheAdapter,
  type ObjectStoreAdapter,
  type AuthUser,
  traceMiddleware,
  logWithTrace,
  requireAuth,
  hashPassword,
  verifyPassword,
  signJwt,
  writeOutboxEvent,
  flushOutboxOnce,
  OutboxRelay,
  getSystemTime,
  setSystemTime,
} from '../../../packages/shared/src/index.js';
import { EXAM_IDENTITY_MIGRATIONS } from './schema.js';

export interface ExamIdentityDeps {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  storage: ObjectStoreAdapter;
}

export async function createExamIdentityApp(deps: ExamIdentityDeps): Promise<{
  app: Express;
  outboxRelay: OutboxRelay;
}> {
  const { db, broker, cache, storage } = deps;
  await db.migrate(EXAM_IDENTITY_MIGRATIONS);

  const outboxRelay = new OutboxRelay(db, broker, 120);
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));
  app.use(traceMiddleware('exam-identity'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'exam-identity' });
  });

  // Auth: Login
  app.post('/api/auth/login', async (req, res) => {
    const body = z
      .object({
        email: z.string().email(),
        password: z.string().min(1),
      })
      .safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.flatten(), traceId: req.traceId });
      return;
    }

    const users = await db.query<{
      id: string;
      email: string;
      password_hash: string;
      role: AuthUser['role'];
      name: string;
      applicant_id: string | null;
      department_id: string | null;
      hub_id: string | null;
    }>('SELECT * FROM users WHERE email = $1', [body.data.email.toLowerCase()]);

    const row = users.rows[0];
    if (!row || !(await verifyPassword(body.data.password, row.password_hash))) {
      res.status(401).json({ error: 'Invalid credentials', traceId: req.traceId });
      return;
    }

    const user: AuthUser = {
      userId: row.id,
      email: row.email,
      role: row.role,
      name: row.name,
      ...(row.applicant_id ? { applicantId: row.applicant_id } : {}),
      ...(row.department_id ? { departmentId: row.department_id } : {}),
      ...(row.hub_id ? { hubId: row.hub_id } : {}),
    };
    const token = signJwt(user);
    res.json({ token, user, traceId: req.traceId });
  });

  // Auth: Register Applicant
  app.post('/api/applicants/register', async (req, res) => {
    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(4).default('pass123'),
      fullName: z.string().min(2),
      dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      phone: z.string().min(8),
      prefDistrict1: z.string().min(1),
      prefDistrict2: z.string().min(1),
      prefDistrict3: z.string().min(1),
      requiresGroundFloor: z.boolean().default(false),
      requiresScribe: z.boolean().default(false),
      feeWaiverEligible: z.boolean().default(false),
      appliedAt: z.string().optional(),
      photoBase64: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    const data = parsed.data;
    const email = data.email.toLowerCase();
    const userId = `usr-${randomUUID().slice(0, 8)}`;
    const applicantId = `APP-${randomUUID().slice(0, 8).toUpperCase()}`;
    const photoKey = `photos/${applicantId}-v1.png`;
    const now = await getSystemTime(cache);
    const appliedAt = data.appliedAt || now.toISOString();
    const passwordHash = await hashPassword(data.password);

    const photoBuffer = data.photoBase64
      ? Buffer.from(data.photoBase64, 'base64')
      : Buffer.from(`SYNTHETIC-PHOTO-${applicantId}-v1`, 'utf8');
    await storage.putObject(photoKey, photoBuffer, 'image/png');

    try {
      await db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO users (id, email, password_hash, role, name, applicant_id)
           VALUES ($1, $2, $3, 'APPLICANT', $4, $5)`,
          [userId, email, passwordHash, data.fullName, applicantId]
        );
        await tx.query(
          `INSERT INTO applicants (
            id, user_id, full_name, dob, phone, email,
            pref_district_1, pref_district_2, pref_district_3,
            requires_ground_floor, requires_scribe, fee_waiver_eligible,
            photo_key, photo_version, applied_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14)`,
          [
            applicantId,
            userId,
            data.fullName,
            data.dob,
            data.phone,
            email,
            data.prefDistrict1,
            data.prefDistrict2,
            data.prefDistrict3,
            data.requiresGroundFloor || data.requiresScribe,
            data.requiresScribe,
            data.feeWaiverEligible,
            photoKey,
            appliedAt,
          ]
        );

        await writeOutboxEvent(tx, {
          eventType: 'applicant.registered',
          version: 1,
          producer: 'exam-identity',
          traceId: req.traceId,
          idempotencyKey: applicantId,
          occurredAt: appliedAt,
          payload: {
            applicantId,
            fullName: data.fullName,
            dob: data.dob,
            phone: data.phone,
            email,
            prefDistrict1: data.prefDistrict1,
            prefDistrict2: data.prefDistrict2,
            prefDistrict3: data.prefDistrict3,
            requiresGroundFloor: data.requiresGroundFloor || data.requiresScribe,
            requiresScribe: data.requiresScribe,
            feeWaiverEligible: data.feeWaiverEligible,
            photoKey,
            photoVersion: 1,
            appliedAt,
          },
        });
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        res.status(409).json({ error: 'Email already registered', traceId: req.traceId });
        return;
      }
      throw err;
    }

    await flushOutboxOnce(db, broker);
    const user: AuthUser = {
      userId,
      email,
      role: 'APPLICANT',
      name: data.fullName,
      applicantId,
    };
    const token = signJwt(user);
    logWithTrace('exam-identity', req.traceId, 'Applicant registered', { applicantId });
    res.status(201).json({ applicantId, token, user, traceId: req.traceId });
  });

  // Invariant 10: Applicant can only view their own profile (or BOARD_ADMIN)
  app.get('/api/applicants/:applicantId', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden: cannot access another candidate profile', traceId: req.traceId });
      return;
    }
    const rows = await db.query('SELECT * FROM applicants WHERE id = $1', [applicantId]);
    if (rows.rows.length === 0) {
      res.status(404).json({ error: 'Applicant not found', traceId: req.traceId });
      return;
    }
    res.json({ applicant: rows.rows[0], traceId: req.traceId });
  });

  // Invariant 10: Applicant photo download gated strictly to owner or BOARD_ADMIN
  app.get('/api/applicants/:applicantId/photo', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden: cannot view another candidate photo', traceId: req.traceId });
      return;
    }
    const rows = await db.query<{ photo_key: string }>('SELECT photo_key FROM applicants WHERE id = $1', [applicantId]);
    if (rows.rows.length === 0) {
      res.status(404).json({ error: 'Applicant not found', traceId: req.traceId });
      return;
    }
    const buf = await storage.getObject(rows.rows[0].photo_key);
    res.setHeader('Content-Type', 'image/png');
    res.send(buf);
  });

  // Scenario 5: Photo update -> emits applicant.photo_updated (priority card regeneration!)
  app.post('/api/applicants/:applicantId/photo', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden: cannot update another candidate photo', traceId: req.traceId });
      return;
    }
    const body = z.object({ photoBase64: z.string().optional() }).safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.flatten(), traceId: req.traceId });
      return;
    }

    let nextVersion = 1;
    let photoKey = '';
    const updated = await db.transaction(async (tx) => {
      const existing = await tx.query<{ photo_version: number }>(
        'SELECT photo_version FROM applicants WHERE id = $1 FOR UPDATE',
        [applicantId]
      );
      if (existing.rows.length === 0) return false;
      nextVersion = Number(existing.rows[0].photo_version) + 1;
      photoKey = `photos/${applicantId}-v${nextVersion}.png`;
      const buf = body.data.photoBase64
        ? Buffer.from(body.data.photoBase64, 'base64')
        : Buffer.from(`SYNTHETIC-PHOTO-${applicantId}-v${nextVersion}`, 'utf8');
      await storage.putObject(photoKey, buf, 'image/png');

      await tx.query('UPDATE applicants SET photo_key = $1, photo_version = $2 WHERE id = $3', [
        photoKey,
        nextVersion,
        applicantId,
      ]);

      await writeOutboxEvent(tx, {
        eventType: 'applicant.photo_updated',
        version: 1,
        producer: 'exam-identity',
        traceId: req.traceId,
        idempotencyKey: `${applicantId}:photo:v${nextVersion}`,
        payload: {
          applicantId,
          photoKey,
          photoVersion: nextVersion,
          priority: 10,
        },
      });
      return true;
    });

    if (!updated) {
      res.status(404).json({ error: 'Applicant not found', traceId: req.traceId });
      return;
    }

    await flushOutboxOnce(db, broker);
    logWithTrace('exam-identity', req.traceId, 'Photo updated', { applicantId, photoVersion: nextVersion });
    res.json({ applicantId, photoKey, photoVersion: nextVersion, traceId: req.traceId });
  });

  // List applicants (BOARD_ADMIN only)
  app.get('/api/applicants', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const rows = await db.query('SELECT * FROM applicants ORDER BY applied_at ASC, id ASC LIMIT 500');
    res.json({ applicants: rows.rows, traceId: req.traceId });
  });

  // Master data endpoints: districts, shifts, centres, departments
  app.get('/api/master/overview', async (req, res) => {
    const [districts, shifts, centres, departments] = await Promise.all([
      db.query('SELECT * FROM districts ORDER BY id ASC'),
      db.query('SELECT * FROM shifts ORDER BY id ASC'),
      db.query('SELECT * FROM centres ORDER BY code ASC'),
      db.query('SELECT id, code, name, posts_count, webhook_url FROM departments ORDER BY code ASC'),
    ]);
    const now = await getSystemTime(cache);
    res.json({
      clockIso: now.toISOString(),
      districts: districts.rows,
      shifts: shifts.rows,
      centres: centres.rows,
      departments: departments.rows,
      traceId: req.traceId,
    });
  });

  // Internal/Admin: get departments with webhook secrets for notification service
  app.get('/api/internal/departments', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const departments = await db.query('SELECT * FROM departments ORDER BY code ASC');
    res.json({ departments: departments.rows, traceId: req.traceId });
  });

  // Admin: create or upsert centre
  app.post('/api/centres', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const schema = z.object({
      id: z.string().min(1),
      code: z.string().min(1),
      name: z.string().min(1),
      districtId: z.string().min(1),
      districtName: z.string().min(1),
      totalSeats: z.number().int().min(1),
      groundFloorSeats: z.number().int().min(0),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    const c = parsed.data;
    await db.transaction(async (tx) => {
      await tx.query('INSERT INTO districts (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [
        c.districtId,
        c.districtName,
      ]);
      await tx.query(
        `INSERT INTO centres (id, code, name, district_id, district_name, total_seats, ground_floor_seats, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE')
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, total_seats = EXCLUDED.total_seats, ground_floor_seats = EXCLUDED.ground_floor_seats`,
        [c.id, c.code, c.name, c.districtId, c.districtName, c.totalSeats, c.groundFloorSeats]
      );
      await writeOutboxEvent(tx, {
        eventType: 'centre.upserted',
        version: 1,
        producer: 'exam-identity',
        traceId: req.traceId,
        idempotencyKey: `centre:${c.id}:${c.totalSeats}:${c.groundFloorSeats}`,
        payload: { ...c, status: 'ACTIVE' },
      });
    });
    await flushOutboxOnce(db, broker);
    res.status(201).json({ centre: c, traceId: req.traceId });
  });

  // Scenario 3: Cancel a centre (e.g. 3 days before exam)
  app.post('/api/centres/:centreId/cancel', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const centreId = String(req.params.centreId);
    const reason = (req.body?.reason as string) || 'Centre unavailable before exam';

    const ok = await db.transaction(async (tx) => {
      const resCentre = await tx.query('SELECT id FROM centres WHERE id = $1', [centreId]);
      if (resCentre.rows.length === 0) return false;
      await tx.query("UPDATE centres SET status = 'CANCELLED' WHERE id = $1", [centreId]);
      await writeOutboxEvent(tx, {
        eventType: 'centre.cancelled',
        version: 1,
        producer: 'exam-identity',
        traceId: req.traceId,
        idempotencyKey: `centre-cancel:${centreId}`,
        payload: { centreId, reason },
      });
      return true;
    });

    if (!ok) {
      res.status(404).json({ error: 'Centre not found', traceId: req.traceId });
      return;
    }

    await flushOutboxOnce(db, broker);
    logWithTrace('exam-identity', req.traceId, 'Centre cancelled', { centreId, reason });
    res.json({ centreId, status: 'CANCELLED', reason, traceId: req.traceId });
  });

  // Injectable System Clock (Testing publication minute & deadlines without waiting)
  app.get('/api/system/clock', async (req, res) => {
    const now = await getSystemTime(cache);
    res.json({ nowIso: now.toISOString(), traceId: req.traceId });
  });

  app.post('/api/system/clock', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const body = z.object({ nowIso: z.string().nullable() }).safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.flatten(), traceId: req.traceId });
      return;
    }
    await setSystemTime(body.data.nowIso, cache);
    const now = await getSystemTime(cache);
    await db.transaction(async (tx) => {
      await writeOutboxEvent(tx, {
        eventType: 'system.clock_updated',
        version: 1,
        producer: 'exam-identity',
        traceId: req.traceId,
        idempotencyKey: `clock:${now.toISOString()}:${randomUUID().slice(0, 6)}`,
        payload: { nowIso: now.toISOString(), override: body.data.nowIso !== null },
      });
    });
    await flushOutboxOnce(db, broker);
    res.json({ nowIso: now.toISOString(), override: body.data.nowIso !== null, traceId: req.traceId });
  });

  return { app, outboxRelay };
}
