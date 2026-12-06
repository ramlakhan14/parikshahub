import express, { type Express } from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import {
  type DbClient,
  type DbTx,
  type BrokerAdapter,
  type CacheAdapter,
  type ObjectStoreAdapter,
  traceMiddleware,
  logWithTrace,
  requireAuth,
  writeOutboxEvent,
  flushOutboxOnce,
  OutboxRelay,
  withIdempotentConsumer,
  generateAdmitCardPdf,
  sha256,
} from '../../../packages/shared/src/index.js';
import { ALLOCATION_MIGRATIONS } from './schema.js';

export interface AllocationDeps {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  storage: ObjectStoreAdapter;
  verifyBaseUrl?: string;
}

export async function runDeterministicAllocation(
  db: DbClient,
  broker: BrokerAdapter,
  traceId: string,
  opts?: { onlyApplicantIds?: string[]; resetExisting?: boolean }
): Promise<{
  runId: string;
  allocatedCount: number;
  unplacedCount: number;
  reassignedCount: number;
}> {
  const runId = `ALLOC-${randomUUID().slice(0, 8).toUpperCase()}`;
  let allocatedCount = 0;
  let unplacedCount = 0;
  let reassignedCount = 0;

  await db.transaction(async (tx) => {
    const shiftsRes = await tx.query<{ id: string }>('SELECT id FROM allocation_shifts ORDER BY id ASC');
    const shiftIds = shiftsRes.rows.map((s) => s.id);
    if (shiftIds.length === 0) {
      throw new Error('No shifts configured in allocation service');
    }

    const activeCentres = await tx.query<{
      id: string;
      district_id: string;
      total_seats: number;
      ground_floor_seats: number;
    }>("SELECT id, district_id, total_seats, ground_floor_seats FROM allocation_centres WHERE status = 'ACTIVE' ORDER BY id ASC");

    if (opts?.resetExisting) {
      await tx.query('DELETE FROM allocations');
      await tx.query('DELETE FROM centre_shift_inventory');
    }

    // Ensure inventory rows exist for active centres x shifts
    for (const c of activeCentres.rows) {
      for (const s of shiftIds) {
        await tx.query(
          `INSERT INTO centre_shift_inventory (centre_id, shift_id, total_seats, ground_floor_seats, allocated_seats, ground_floor_allocated)
           VALUES ($1, $2, $3, $4, 0, 0)
           ON CONFLICT (centre_id, shift_id) DO NOTHING`,
          [c.id, s, c.total_seats, c.ground_floor_seats]
        );
      }
    }

    // Load eligible paid applicants in STRICT deterministic order: applied_at ASC, applicant_id ASC
    let applicantsQuery = `
      SELECT applicant_id, pref_district_1, pref_district_2, pref_district_3, requires_ground_floor, requires_scribe
      FROM allocation_applicants
      WHERE fee_settled = TRUE
    `;
    const params: unknown[] = [];
    if (opts?.onlyApplicantIds && opts.onlyApplicantIds.length > 0) {
      applicantsQuery += ' AND applicant_id = ANY($1::text[])';
      params.push(opts.onlyApplicantIds);
    }
    applicantsQuery += ' ORDER BY applied_at ASC, applicant_id ASC';

    const applicants = await tx.query<{
      applicant_id: string;
      pref_district_1: string;
      pref_district_2: string;
      pref_district_3: string;
      requires_ground_floor: boolean;
      requires_scribe: boolean;
    }>(applicantsQuery, params);

    const existingAllocs = await tx.query<{ applicant_id: string }>('SELECT applicant_id FROM allocations');
    const alreadyAllocated = new Set(existingAllocs.rows.map((r) => r.applicant_id));

    for (const appRow of applicants.rows) {
      if (alreadyAllocated.has(appRow.applicant_id) && !opts?.onlyApplicantIds?.includes(appRow.applicant_id)) {
        continue;
      }

      const needGf = appRow.requires_ground_floor || appRow.requires_scribe;
      const prefs = [appRow.pref_district_1, appRow.pref_district_2, appRow.pref_district_3];

      let placed = false;
      // Search preference tiers 1 -> 2 -> 3 -> fallback (rank 4)
      for (let rank = 1; rank <= 4 && !placed; rank++) {
        const targetDistrict = rank <= 3 ? prefs[rank - 1] : null;
        const candidateSlots = await tx.query<{
          centre_id: string;
          shift_id: string;
          allocated_seats: number;
          ground_floor_allocated: number;
          total_seats: number;
          ground_floor_seats: number;
        }>(
          `SELECT inv.centre_id, inv.shift_id, inv.allocated_seats, inv.ground_floor_allocated, inv.total_seats, inv.ground_floor_seats
           FROM centre_shift_inventory inv
           JOIN allocation_centres c ON c.id = inv.centre_id
           WHERE c.status = 'ACTIVE'
             AND ($1::text IS NULL OR c.district_id = $1)
             AND inv.allocated_seats < inv.total_seats
             AND ($2::boolean = FALSE OR inv.ground_floor_allocated < inv.ground_floor_seats)
           ORDER BY inv.allocated_seats ASC, inv.shift_id ASC, inv.centre_id ASC
           LIMIT 1
           FOR UPDATE OF inv`,
          [targetDistrict, needGf]
        );

        if (candidateSlots.rows.length > 0) {
          const slot = candidateSlots.rows[0];
          const nextSeat = Number(slot.allocated_seats) + 1;
          await tx.query(
            `UPDATE centre_shift_inventory
             SET allocated_seats = allocated_seats + 1,
                 ground_floor_allocated = ground_floor_allocated + $3
             WHERE centre_id = $1 AND shift_id = $2`,
            [slot.centre_id, slot.shift_id, needGf ? 1 : 0]
          );

          const isReassign = alreadyAllocated.has(appRow.applicant_id);
          await tx.query(
            `INSERT INTO allocations (applicant_id, centre_id, shift_id, seat_number, ground_floor, scribe_allowed, preference_rank, allocation_run_id, status, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
             ON CONFLICT (applicant_id) DO UPDATE SET
               centre_id = EXCLUDED.centre_id,
               shift_id = EXCLUDED.shift_id,
               seat_number = EXCLUDED.seat_number,
               ground_floor = EXCLUDED.ground_floor,
               scribe_allowed = EXCLUDED.scribe_allowed,
               preference_rank = EXCLUDED.preference_rank,
               allocation_run_id = EXCLUDED.allocation_run_id,
               status = EXCLUDED.status,
               updated_at = NOW()`,
            [
              appRow.applicant_id,
              slot.centre_id,
              slot.shift_id,
              nextSeat,
              needGf,
              appRow.requires_scribe,
              rank,
              runId,
              isReassign ? 'REASSIGNED' : 'ALLOCATED',
            ]
          );

          await writeOutboxEvent(tx, {
            eventType: isReassign ? 'allocation.seat_reassigned' : 'allocation.seat_assigned',
            version: 1,
            producer: 'allocation',
            traceId,
            idempotencyKey: `${runId}:${appRow.applicant_id}`,
            payload: {
              runId,
              applicantId: appRow.applicant_id,
              centreId: slot.centre_id,
              shiftId: slot.shift_id,
              seatNumber: nextSeat,
              groundFloor: needGf,
              scribeAllowed: appRow.requires_scribe,
            },
          });

          if (isReassign) reassignedCount++;
          else allocatedCount++;
          placed = true;
        }
      }

      if (!placed) unplacedCount++;
    }
  });

  await flushOutboxOnce(db, broker);
  return { runId, allocatedCount, unplacedCount, reassignedCount };
}

export async function processAdmitCardJob(
  db: DbClient,
  broker: BrokerAdapter,
  cache: CacheAdapter,
  storage: ObjectStoreAdapter,
  opts: { jobId: string; applicantId: string; reason: string; verifyBaseUrl: string; traceId: string }
): Promise<{ cardId: string; cardToken: string; revision: number }> {
  const { jobId, applicantId, reason, verifyBaseUrl, traceId } = opts;
  let resultCard = { cardId: '', cardToken: '', revision: 1 };

  await db.transaction(async (tx) => {
    const allocRes = await tx.query<{
      applicant_id: string;
      centre_id: string;
      shift_id: string;
      seat_number: number;
      ground_floor: boolean;
      scribe_allowed: boolean;
    }>('SELECT * FROM allocations WHERE applicant_id = $1', [applicantId]);
    if (allocRes.rows.length === 0) {
      throw new Error(`No seat allocation found for ${applicantId}`);
    }
    const alloc = allocRes.rows[0];

    const appRes = await tx.query<{
      full_name: string;
      dob: string;
      photo_version: number;
    }>('SELECT full_name, dob, photo_version FROM allocation_applicants WHERE applicant_id = $1', [applicantId]);
    if (appRes.rows.length === 0) {
      throw new Error(`Applicant replica missing for ${applicantId}`);
    }
    const app = appRes.rows[0];

    const centreRes = await tx.query<{ code: string; name: string; district_name: string }>(
      'SELECT code, name, district_name FROM allocation_centres WHERE id = $1',
      [alloc.centre_id]
    );
    const shiftRes = await tx.query<{ code: string; exam_date: string }>(
      'SELECT code, exam_date FROM allocation_shifts WHERE id = $1',
      [alloc.shift_id]
    );

    const prevRes = await tx.query<{ max_rev: number | null }>(
      'SELECT MAX(revision)::int AS max_rev FROM admit_cards WHERE applicant_id = $1',
      [applicantId]
    );
    const nextRev = Number(prevRes.rows[0]?.max_rev || 0) + 1;

    // Invalidate all previous admit cards for this applicant (Invariant 8!)
    const invalidated = await tx.query<{ id: string; card_token: string }>(
      "UPDATE admit_cards SET status = 'INVALID', invalidation_reason = $2 WHERE applicant_id = $1 AND status = 'VALID' RETURNING id, card_token",
      [applicantId, reason]
    );
    for (const inv of invalidated.rows) {
      await writeOutboxEvent(tx, {
        eventType: 'admit_card.invalidated',
        version: 1,
        producer: 'allocation',
        traceId,
        idempotencyKey: `invalidate:${inv.id}`,
        payload: { cardId: inv.id, cardToken: inv.card_token, applicantId, reason },
      });
    }

    const cardId = `CARD-${applicantId}-R${nextRev}`;
    const cardToken = sha256(`${cardId}:${randomUUID()}`).slice(0, 32);
    const pdfKey = `admit-cards/${cardId}.pdf`;

    const pdfBuffer = await generateAdmitCardPdf({
      cardId,
      cardToken,
      revision: nextRev,
      applicantId,
      applicantName: app.full_name,
      dob: app.dob,
      centreCode: centreRes.rows[0]?.code || alloc.centre_id,
      centreName: centreRes.rows[0]?.name || alloc.centre_id,
      districtName: centreRes.rows[0]?.district_name || 'District',
      shiftCode: shiftRes.rows[0]?.code || alloc.shift_id,
      examDate: shiftRes.rows[0]?.exam_date || '2026-12-20',
      groundFloor: alloc.ground_floor,
      scribeAllowed: alloc.scribe_allowed,
      photoVersion: Number(app.photo_version),
      verifyBaseUrl,
    });

    await storage.putObject(pdfKey, pdfBuffer, 'application/pdf');

    await tx.query(
      `INSERT INTO admit_cards (id, applicant_id, revision, card_token, centre_id, shift_id, seat_number, photo_version, pdf_key, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'VALID')
       ON CONFLICT (applicant_id, revision) DO NOTHING`,
      [cardId, applicantId, nextRev, cardToken, alloc.centre_id, alloc.shift_id, alloc.seat_number, app.photo_version, pdfKey]
    );

    await tx.query("UPDATE admit_card_jobs SET status = 'DONE', updated_at = NOW() WHERE id = $1", [jobId]);

    await writeOutboxEvent(tx, {
      eventType: 'admit_card.issued',
      version: 1,
      producer: 'allocation',
      traceId,
      idempotencyKey: `issued:${cardId}`,
      payload: {
        cardId,
        cardToken,
        applicantId,
        revision: nextRev,
        centreId: alloc.centre_id,
        shiftId: alloc.shift_id,
        seatNumber: alloc.seat_number,
        photoVersion: Number(app.photo_version),
        pdfKey,
        reason,
      },
    });

    resultCard = { cardId, cardToken, revision: nextRev };
  });

  await cache.setJson(`admit_status:${applicantId}`, {
    applicantId,
    status: 'READY',
    ...resultCard,
  }, 300);

  await flushOutboxOnce(db, broker);
  return resultCard;
}

export async function enqueueAdmitCardJob(
  tx: DbTx,
  broker: BrokerAdapter,
  cache: CacheAdapter,
  opts: { applicantId: string; priority: number; reason: string; traceId: string }
): Promise<string> {
  const jobId = `ACJOB-${randomUUID().slice(0, 10).toUpperCase()}`;
  await tx.query(
    `INSERT INTO admit_card_jobs (id, applicant_id, priority, reason, status)
     VALUES ($1, $2, $3, $4, 'QUEUED')`,
    [jobId, opts.applicantId, opts.priority, opts.reason]
  );
  await cache.setJson(`admit_status:${opts.applicantId}`, {
    applicantId: opts.applicantId,
    status: 'QUEUED',
    jobId,
    priority: opts.priority,
    reason: opts.reason,
  }, 300);
  await broker.enqueueJob(
    'admit_card_generate',
    { jobId, applicantId: opts.applicantId, reason: opts.reason },
    { priority: opts.priority, traceId: opts.traceId, idempotencyKey: jobId }
  );
  return jobId;
}

export async function createAllocationApp(deps: AllocationDeps): Promise<{
  app: Express;
  outboxRelay: OutboxRelay;
}> {
  const { db, broker, cache, storage } = deps;
  const verifyBaseUrl = deps.verifyBaseUrl || process.env.PUBLIC_API_URL || 'http://localhost:3000';
  await db.migrate(ALLOCATION_MIGRATIONS);

  const outboxRelay = new OutboxRelay(db, broker, 120);

  // Sync applicant registered
  await broker.subscribeEvent<{
    applicantId: string;
    fullName: string;
    dob: string;
    phone: string;
    email: string;
    prefDistrict1: string;
    prefDistrict2: string;
    prefDistrict3: string;
    requiresGroundFloor: boolean;
    requiresScribe: boolean;
    feeWaiverEligible: boolean;
    photoKey: string;
    photoVersion: number;
    appliedAt: string;
  }>('allocation-applicant-sync', 'applicant.registered.*', async (evt) => {
    const p = evt.payload;
    await withIdempotentConsumer(db, 'allocation-applicant-sync', evt.eventId, async (tx) => {
      await tx.query(
        `INSERT INTO allocation_applicants (
          applicant_id, full_name, dob, phone, email,
          pref_district_1, pref_district_2, pref_district_3,
          requires_ground_floor, requires_scribe, photo_key, photo_version, applied_at, fee_settled
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (applicant_id) DO NOTHING`,
        [
          p.applicantId,
          p.fullName,
          p.dob,
          p.phone,
          p.email,
          p.prefDistrict1,
          p.prefDistrict2,
          p.prefDistrict3,
          p.requiresGroundFloor,
          p.requiresScribe,
          p.photoKey,
          p.photoVersion,
          p.appliedAt,
          p.feeWaiverEligible,
        ]
      );
    });
  });

  // Sync fee paid -> mark fee_settled = true
  await broker.subscribeEvent<{ applicantId: string }>(
    'allocation-payment-sync',
    'payment.fee_paid.*',
    async (evt) => {
      await withIdempotentConsumer(db, 'allocation-payment-sync', evt.eventId, async (tx) => {
        await tx.query('UPDATE allocation_applicants SET fee_settled = TRUE WHERE applicant_id = $1', [
          evt.payload.applicantId,
        ]);
      });
    }
  );

  // Sync centre upserted
  await broker.subscribeEvent<{
    id: string;
    code: string;
    name: string;
    districtId: string;
    districtName: string;
    totalSeats: number;
    groundFloorSeats: number;
    status: string;
  }>('allocation-centre-sync', 'centre.upserted.*', async (evt) => {
    const c = evt.payload;
    await withIdempotentConsumer(db, 'allocation-centre-sync', evt.eventId, async (tx) => {
      await tx.query(
        `INSERT INTO allocation_centres (id, code, name, district_id, district_name, total_seats, ground_floor_seats, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, total_seats = EXCLUDED.total_seats, ground_floor_seats = EXCLUDED.ground_floor_seats`,
        [c.id, c.code, c.name, c.districtId, c.districtName, c.totalSeats, c.groundFloorSeats, c.status]
      );
    });
  });

  // Scenario 5: Photo updated -> priority=10 admit card regeneration for ONLY this applicant!
  await broker.subscribeEvent<{ applicantId: string; photoKey: string; photoVersion: number }>(
    'allocation-photo-sync',
    'applicant.photo_updated.*',
    async (evt) => {
      const { applicantId, photoKey, photoVersion } = evt.payload;
      await withIdempotentConsumer(db, 'allocation-photo-sync', evt.eventId, async (tx) => {
        await tx.query(
          'UPDATE allocation_applicants SET photo_key = $2, photo_version = $3 WHERE applicant_id = $1',
          [applicantId, photoKey, photoVersion]
        );
        const hasAlloc = await tx.query('SELECT applicant_id FROM allocations WHERE applicant_id = $1', [applicantId]);
        if (hasAlloc.rows.length > 0) {
          await enqueueAdmitCardJob(tx, broker, cache, {
            applicantId,
            priority: 10,
            reason: `PHOTO_UPDATED_V${photoVersion}`,
            traceId: evt.traceId,
          });
        }
      });
    }
  );

  // Scenario 3: Centre cancelled -> move ONLY affected candidates without disturbing others, reissue cards with priority=10!
  await broker.subscribeEvent<{ centreId: string; reason: string }>(
    'allocation-centre-cancel-handler',
    'centre.cancelled.*',
    async (evt) => {
      const { centreId, reason } = evt.payload;
      let affectedIds: string[] = [];
      const didRun = await withIdempotentConsumer(db, 'allocation-centre-cancel-handler', evt.eventId, async (tx) => {
        await tx.query("UPDATE allocation_centres SET status = 'CANCELLED' WHERE id = $1", [centreId]);
        const affected = await tx.query<{ applicant_id: string }>(
          'SELECT applicant_id FROM allocations WHERE centre_id = $1 ORDER BY applicant_id ASC',
          [centreId]
        );
        affectedIds = affected.rows.map((r) => r.applicant_id);
        for (const id of affectedIds) {
          const inv = await tx.query<{ id: string; card_token: string }>(
            "UPDATE admit_cards SET status = 'INVALID', invalidation_reason = $2 WHERE applicant_id = $1 AND status = 'VALID' RETURNING id, card_token",
            [id, `CENTRE_CANCELLED:${centreId}:${reason}`]
          );
          for (const card of inv.rows) {
            await writeOutboxEvent(tx, {
              eventType: 'admit_card.invalidated',
              version: 1,
              producer: 'allocation',
              traceId: evt.traceId,
              idempotencyKey: `cancel-inv:${card.id}`,
              payload: { cardId: card.id, cardToken: card.card_token, applicantId: id, reason: `CENTRE_CANCELLED:${centreId}` },
            });
          }
        }
      });
      if (didRun && affectedIds.length > 0) {
        await runDeterministicAllocation(db, broker, evt.traceId, { onlyApplicantIds: affectedIds });
        await db.transaction(async (tx) => {
          for (const id of affectedIds) {
            await enqueueAdmitCardJob(tx, broker, cache, {
              applicantId: id,
              priority: 10,
              reason: `CENTRE_CANCELLED_${centreId}`,
              traceId: evt.traceId,
            });
          }
        });
      }
      await flushOutboxOnce(db, broker);
    }
  );

  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(traceMiddleware('allocation'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'allocation' });
  });

  // Sync shifts seed endpoint (used by seed/admin)
  app.post('/api/allocation/sync-master', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const schema = z.object({
      shifts: z.array(z.object({ id: z.string(), code: z.string(), examDate: z.string(), label: z.string() })).optional(),
      centres: z
        .array(
          z.object({
            id: z.string(),
            code: z.string(),
            name: z.string(),
            districtId: z.string(),
            districtName: z.string(),
            totalSeats: z.number().int(),
            groundFloorSeats: z.number().int(),
            status: z.string().default('ACTIVE'),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    await db.transaction(async (tx) => {
      for (const s of parsed.data.shifts || []) {
        await tx.query(
          `INSERT INTO allocation_shifts (id, code, exam_date, label)
           VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label`,
          [s.id, s.code, s.examDate, s.label]
        );
      }
      for (const c of parsed.data.centres || []) {
        await tx.query(
          `INSERT INTO allocation_centres (id, code, name, district_id, district_name, total_seats, ground_floor_seats, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, total_seats = EXCLUDED.total_seats, ground_floor_seats = EXCLUDED.ground_floor_seats, status = EXCLUDED.status`,
          [c.id, c.code, c.name, c.districtId, c.districtName, c.totalSeats, c.groundFloorSeats, c.status]
        );
      }
    });
    res.json({ ok: true, traceId: req.traceId });
  });

  // Trigger deterministic seat allocation (Scenario 2; supports async=true to enqueue onto allocation_run worker queue)
  app.post('/api/allocation/run', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const resetExisting = Boolean(req.body?.resetExisting);
    if (req.body?.async === true) {
      const jobId = await broker.enqueueJob(
        'allocation_run',
        { resetExisting },
        { priority: 5, traceId: req.traceId, idempotencyKey: `alloc:${req.traceId}` }
      );
      res.status(202).json({ queued: true, jobId, traceId: req.traceId });
      return;
    }
    const result = await runDeterministicAllocation(db, broker, req.traceId, { resetExisting });
    logWithTrace('allocation', req.traceId, 'Allocation completed', result);
    res.json({ ...result, traceId: req.traceId });
  });

  // Trigger bulk admit card generation (Scenario 4)
  app.post('/api/admit-cards/generate-bulk', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const allocs = await db.query<{ applicant_id: string }>('SELECT applicant_id FROM allocations ORDER BY applicant_id ASC');
    let enqueued = 0;
    await db.transaction(async (tx) => {
      for (const row of allocs.rows) {
        const existingValid = await tx.query(
          "SELECT id FROM admit_cards WHERE applicant_id = $1 AND status = 'VALID'",
          [row.applicant_id]
        );
        if (existingValid.rows.length > 0) continue;
        await enqueueAdmitCardJob(tx, broker, cache, {
          applicantId: row.applicant_id,
          priority: 1,
          reason: 'BULK_GENERATION',
          traceId: req.traceId,
        });
        enqueued++;
      }
    });
    res.json({ enqueued, totalAllocated: allocs.rows.length, traceId: req.traceId });
  });

  // Scenario 6: Live admit card status (served from Redis cache + DB, resilient under heavy reads)
  app.get('/api/admit-cards/status/:applicantId', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden', traceId: req.traceId });
      return;
    }

    const cached = await cache.getJson(`admit_status:${applicantId}`);
    const latestCard = await db.query(
      'SELECT id, revision, card_token, centre_id, shift_id, seat_number, photo_version, status, invalidation_reason, created_at FROM admit_cards WHERE applicant_id = $1 ORDER BY revision DESC LIMIT 1',
      [applicantId]
    );
    const latestJob = await db.query(
      'SELECT id, priority, reason, status, attempts, updated_at FROM admit_card_jobs WHERE applicant_id = $1 ORDER BY created_at DESC LIMIT 1',
      [applicantId]
    );
    const alloc = await db.query('SELECT * FROM allocations WHERE applicant_id = $1', [applicantId]);

    res.json({
      applicantId,
      cachedStatus: cached,
      allocation: alloc.rows[0] || null,
      latestCard: latestCard.rows[0] || null,
      latestJob: latestJob.rows[0] || null,
      traceId: req.traceId,
    });
  });

  // Download admit card PDF (Invariant 10: applicant sees ONLY their own PDF!)
  app.get('/api/admit-cards/download/:applicantId', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden: cannot download another candidate admit card', traceId: req.traceId });
      return;
    }
    const card = await db.query<{ pdf_key: string; id: string }>(
      "SELECT id, pdf_key FROM admit_cards WHERE applicant_id = $1 AND status = 'VALID' ORDER BY revision DESC LIMIT 1",
      [applicantId]
    );
    if (card.rows.length === 0) {
      res.status(404).json({ error: 'Admit card not ready yet', traceId: req.traceId });
      return;
    }
    const pdfBuf = await storage.getObject(card.rows[0].pdf_key);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${card.rows[0].id}.pdf"`);
    res.send(pdfBuf);
  });

  // Public QR verification endpoint (Invariant 8: replaced/cancelled card shows INVALID everywhere!)
  app.get('/api/admit-cards/verify/:cardToken', async (req, res) => {
    const cardToken = String(req.params.cardToken);
    const row = await db.query<{
      id: string;
      applicant_id: string;
      revision: number;
      centre_id: string;
      shift_id: string;
      seat_number: number;
      photo_version: number;
      status: string;
      invalidation_reason: string | null;
    }>(
      'SELECT id, applicant_id, revision, centre_id, shift_id, seat_number, photo_version, status, invalidation_reason FROM admit_cards WHERE card_token = $1',
      [cardToken]
    );

    if (row.rows.length === 0) {
      res.status(404).json({ valid: false, status: 'UNKNOWN', reason: 'Card token not found', traceId: req.traceId });
      return;
    }
    const card = row.rows[0];
    res.json({
      valid: card.status === 'VALID',
      status: card.status,
      cardId: card.id,
      applicantId: card.applicant_id,
      revision: card.revision,
      centreId: card.centre_id,
      shiftId: card.shift_id,
      seatNumber: card.seat_number,
      photoVersion: card.photo_version,
      invalidationReason: card.invalidation_reason,
      traceId: req.traceId,
    });
  });

  // Admin inventory & job queue overview
  app.get('/api/allocation/summary', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const [inventory, jobStats, totalAllocated, cards] = await Promise.all([
      db.query(
        `SELECT inv.*, c.code AS centre_code, c.name AS centre_name, c.district_name, c.status AS centre_status
         FROM centre_shift_inventory inv
         JOIN allocation_centres c ON c.id = inv.centre_id
         ORDER BY c.code ASC, inv.shift_id ASC`
      ),
      db.query('SELECT status, COUNT(*)::int AS count FROM admit_card_jobs GROUP BY status'),
      db.query('SELECT COUNT(*)::int AS count FROM allocations'),
      db.query('SELECT status, COUNT(*)::int AS count FROM admit_cards GROUP BY status'),
    ]);
    res.json({
      inventory: inventory.rows,
      jobStats: jobStats.rows,
      allocatedCount: totalAllocated.rows[0]?.count || 0,
      cardStats: cards.rows,
      traceId: req.traceId,
    });
  });

  return { app, outboxRelay };
}
