import express, { type Express } from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import {
  type DbClient,
  type BrokerAdapter,
  type CacheAdapter,
  type ObjectStoreAdapter,
  type AnswerOption,
  type QuestionKeyEntry,
  type NormalisationParams,
  traceMiddleware,
  logWithTrace,
  requireAuth,
  writeOutboxEvent,
  flushOutboxOnce,
  OutboxRelay,
  withIdempotentConsumer,
  decodeOmrSheetPng,
  sha256,
  getSystemTime,
} from '../../../packages/shared/src/index.js';
import { SCANNING_SCORING_MIGRATIONS } from './schema.js';

export interface ScanningScoringDeps {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  storage: ObjectStoreAdapter;
}

export function evaluateAnswersAgainstKey(
  answers: AnswerOption[],
  keyEntries: QuestionKeyEntry[]
): {
  rawScore: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedBonusCount: number;
} {
  let rawScore = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedBonusCount = 0;

  for (const k of keyEntries) {
    const idx = k.questionNo - 1;
    const ans = answers[idx] || '';
    if (k.isDropped) {
      rawScore += 1;
      droppedBonusCount++;
      continue;
    }
    if (ans === '') {
      blankCount++;
      continue;
    }
    if (k.correctOptions.includes(ans)) {
      rawScore += 1;
      correctCount++;
    } else {
      rawScore -= 0.25;
      wrongCount++;
    }
  }

  return {
    rawScore: Math.round(rawScore * 100) / 100,
    correctCount,
    wrongCount,
    blankCount,
    droppedBonusCount,
  };
}

export async function ingestSheetById(
  db: DbClient,
  broker: BrokerAdapter,
  storage: ObjectStoreAdapter,
  sheetId: string,
  traceId: string
): Promise<{ status: string; reason?: string }> {
  const rowRes = await db.query<{
    id: string;
    applicant_id: string;
    shift_id: string;
    hub_id: string;
    image_key: string;
    status: string;
  }>('SELECT * FROM answer_sheets WHERE id = $1', [sheetId]);
  if (rowRes.rows.length === 0) return { status: 'NOT_FOUND' };
  const sheet = rowRes.rows[0];

  if (sheet.status === 'CORRUPT_QUARANTINED' || sheet.status === 'ABSENT_ANOMALY') {
    return { status: sheet.status };
  }

  const buf = await storage.getObject(sheet.image_key);
  const decoded = decodeOmrSheetPng(buf);

  if (!decoded.valid && !decoded.needsHumanReview) {
    // Scenario 16: Corrupt image -> quarantine & notify, never block queue!
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE answer_sheets SET status = 'CORRUPT_QUARANTINED', review_reason = $2, updated_at = NOW() WHERE id = $1",
        [sheetId, decoded.reason || 'Corrupt image']
      );
      await tx.query(
        `INSERT INTO scan_alerts (id, sheet_id, hub_id, severity, alert_type, message)
         VALUES ($1, $2, $3, 'ERROR', 'CORRUPT_IMAGE', $4)`,
        [`ALT-${randomUUID().slice(0, 8)}`, sheetId, sheet.hub_id, decoded.reason || 'Corrupt image']
      );
      await writeOutboxEvent(tx, {
        eventType: 'scan.corrupt_detected',
        version: 1,
        producer: 'scanning-scoring',
        traceId,
        idempotencyKey: `corrupt:${sheetId}`,
        payload: { sheetId, hubId: sheet.hub_id, applicantId: sheet.applicant_id, reason: decoded.reason },
      });
    });
    await flushOutboxOnce(db, broker);
    return { status: 'CORRUPT_QUARANTINED', reason: decoded.reason };
  }

  // Check if candidate was marked ABSENT (Scenario 15)
  const attRes = await db.query<{ status: string }>(
    'SELECT status FROM attendance_records WHERE applicant_id = $1 AND shift_id = $2',
    [sheet.applicant_id, sheet.shift_id]
  );
  if (attRes.rows[0]?.status === 'ABSENT') {
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE answer_sheets SET status = 'ABSENT_ANOMALY', review_reason = 'Candidate marked ABSENT', updated_at = NOW() WHERE id = $1",
        [sheetId]
      );
      await tx.query(
        `INSERT INTO scan_alerts (id, sheet_id, hub_id, severity, alert_type, message)
         VALUES ($1, $2, $3, 'WARN', 'ABSENT_ANOMALY', $4)`,
        [`ALT-${randomUUID().slice(0, 8)}`, sheetId, sheet.hub_id, `Sheet uploaded for ABSENT candidate ${sheet.applicant_id}`]
      );
    });
    return { status: 'ABSENT_ANOMALY', reason: 'Candidate marked ABSENT' };
  }

  if (decoded.needsHumanReview) {
    // Scenario 8: Put into human review queue; other sheets continue!
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE answer_sheets SET status = 'NEEDS_REVIEW', answers = $2::jsonb, review_reason = $3, updated_at = NOW() WHERE id = $1",
        [sheetId, JSON.stringify(decoded.answers || []), decoded.reason || 'Low confidence OMR']
      );
      await tx.query(
        `INSERT INTO scan_alerts (id, sheet_id, hub_id, severity, alert_type, message)
         VALUES ($1, $2, $3, 'WARN', 'UNREADABLE_OMR', $4)`,
        [`ALT-${randomUUID().slice(0, 8)}`, sheetId, sheet.hub_id, decoded.reason || 'Needs human review']
      );
    });
    return { status: 'NEEDS_REVIEW', reason: decoded.reason };
  }

  await db.transaction(async (tx) => {
    await tx.query(
      "UPDATE answer_sheets SET status = 'INGESTED', answers = $2::jsonb, review_reason = NULL, updated_at = NOW() WHERE id = $1",
      [sheetId, JSON.stringify(decoded.answers || [])]
    );
    await writeOutboxEvent(tx, {
      eventType: 'scan.ingested',
      version: 1,
      producer: 'scanning-scoring',
      traceId,
      idempotencyKey: `ingested:${sheetId}`,
      payload: {
        sheetId,
        applicantId: sheet.applicant_id,
        shiftId: sheet.shift_id,
        imageKey: sheet.image_key,
      },
    });
  });
  await flushOutboxOnce(db, broker);
  return { status: 'INGESTED' };
}

export async function scoreSheetForKeyVersion(
  db: DbClient,
  sheetId: string,
  keyVersion: number,
  runId?: string
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const existing = await tx.query('SELECT id FROM sheet_scores WHERE sheet_id = $1 AND key_version = $2', [
      sheetId,
      keyVersion,
    ]);
    if (existing.rows.length > 0) {
      return false; // Already scored idempotently (Scenario 11 crash safety!)
    }

    const sheetRes = await tx.query<{
      id: string;
      applicant_id: string;
      shift_id: string;
      image_key: string;
      status: string;
      answers: AnswerOption[] | string | null;
    }>('SELECT id, applicant_id, shift_id, image_key, status, answers FROM answer_sheets WHERE id = $1', [sheetId]);
    if (sheetRes.rows.length === 0) return false;
    const sheet = sheetRes.rows[0];
    if (sheet.status === 'CORRUPT_QUARANTINED' || sheet.status === 'ABSENT_ANOMALY' || sheet.status === 'NEEDS_REVIEW' || sheet.status === 'PENDING_INGEST') {
      return false;
    }

    const att = await tx.query<{ status: string }>(
      'SELECT status FROM attendance_records WHERE applicant_id = $1 AND shift_id = $2',
      [sheet.applicant_id, sheet.shift_id]
    );
    if (att.rows[0]?.status === 'ABSENT') {
      await tx.query("UPDATE answer_sheets SET status = 'ABSENT_ANOMALY' WHERE id = $1", [sheetId]);
      return false;
    }

    const keyRes = await tx.query<{ entries: QuestionKeyEntry[] | string }>(
      'SELECT entries FROM answer_keys WHERE shift_id = $1 AND key_version = $2',
      [sheet.shift_id, keyVersion]
    );
    if (keyRes.rows.length === 0) {
      throw new Error(`Answer key v${keyVersion} missing for shift ${sheet.shift_id}`);
    }

    const answers: AnswerOption[] =
      typeof sheet.answers === 'string' ? JSON.parse(sheet.answers) : sheet.answers || [];
    const entries: QuestionKeyEntry[] =
      typeof keyRes.rows[0].entries === 'string' ? JSON.parse(keyRes.rows[0].entries) : keyRes.rows[0].entries;

    const result = evaluateAnswersAgainstKey(answers, entries);
    const scoreId = `SCR-${sheetId}-K${keyVersion}`;

    await tx.query(
      `INSERT INTO sheet_scores (id, sheet_id, applicant_id, shift_id, key_version, image_key, raw_score, correct_count, wrong_count, blank_count, dropped_bonus_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (sheet_id, key_version) DO NOTHING`,
      [
        scoreId,
        sheetId,
        sheet.applicant_id,
        sheet.shift_id,
        keyVersion,
        sheet.image_key,
        result.rawScore,
        result.correctCount,
        result.wrongCount,
        result.blankCount,
        result.droppedBonusCount,
      ]
    );

    await tx.query("UPDATE answer_sheets SET status = 'SCORED', updated_at = NOW() WHERE id = $1", [sheetId]);

    await tx.query(
      `INSERT INTO scoring_history_log (event_type, payload) VALUES ('SHEET_SCORED', $1::jsonb)`,
      [
        JSON.stringify({
          scoreId,
          sheetId,
          applicantId: sheet.applicant_id,
          shiftId: sheet.shift_id,
          keyVersion,
          imageKey: sheet.image_key,
          ...result,
        }),
      ]
    );

    if (runId) {
      await tx.query('UPDATE scoring_runs SET scored_sheets = scored_sheets + 1, updated_at = NOW() WHERE id = $1', [
        runId,
      ]);
    }

    return true;
  });
}

export async function computeAndBuildMerit(
  db: DbClient,
  opts: {
    keyVersion: number;
    normVersion: number;
    revision: number;
    departments: Array<{ id: string; postsCount: number }>;
    overrideShiftStats?: Record<string, { mean: number; stdDev: number }>;
  }
): Promise<{
  params: NormalisationParams;
  meritHash: string;
  entries: Array<{
    applicantId: string;
    shiftId: string;
    dob: string;
    sheetId: string;
    imageKey: string;
    rawScore: number;
    normalisedScore: number;
    correctCount: number;
    wrongCount: number;
    rank: number;
    selectedDepartmentId: string | null;
  }>;
}> {
  const scoresRes = await db.query<{
    sheet_id: string;
    applicant_id: string;
    shift_id: string;
    image_key: string;
    raw_score: string | number;
    correct_count: number;
    wrong_count: number;
    dob: string | null;
  }>(
    `SELECT ss.sheet_id, ss.applicant_id, ss.shift_id, ss.image_key, ss.raw_score, ss.correct_count, ss.wrong_count, m.dob
     FROM sheet_scores ss
     JOIN answer_sheets a ON a.id = ss.sheet_id
     LEFT JOIN scoring_applicants_meta m ON m.applicant_id = ss.applicant_id
     WHERE ss.key_version = $1 AND a.status != 'ABSENT_ANOMALY' AND a.status != 'CORRUPT_QUARANTINED'`,
    [opts.keyVersion]
  );

  const rows = scoresRes.rows.map((r) => ({
    sheetId: r.sheet_id,
    applicantId: r.applicant_id,
    shiftId: r.shift_id,
    imageKey: r.image_key,
    rawScore: Number(r.raw_score),
    correctCount: Number(r.correct_count),
    wrongCount: Number(r.wrong_count),
    dob: r.dob || '1998-01-01',
  }));

  if (rows.length === 0) {
    throw new Error(`No scored sheets available for key_version=${opts.keyVersion}`);
  }

  // Group by shift for mean & stdDev
  const byShift = new Map<string, number[]>();
  const allScores: number[] = [];
  for (const r of rows) {
    const arr = byShift.get(r.shiftId) || [];
    arr.push(r.rawScore);
    byShift.set(r.shiftId, arr);
    allScores.push(r.rawScore);
  }

  const calcStats = (vals: number[]) => {
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / vals.length;
    return { mean, stdDev: Math.sqrt(variance), count: vals.length };
  };

  const overall = calcStats(allScores);
  const shiftStats: NormalisationParams['shiftStats'] = {};
  for (const [shiftId, vals] of byShift.entries()) {
    const base = calcStats(vals);
    const ov = opts.overrideShiftStats?.[shiftId];
    shiftStats[shiftId] = ov ? { mean: ov.mean, stdDev: ov.stdDev, count: base.count } : base;
  }

  const params: NormalisationParams = {
    normVersion: opts.normVersion,
    shiftStats,
    overallMean: Number(overall.mean.toFixed(4)),
    overallStdDev: Number(overall.stdDev.toFixed(4)),
  };

  const withNorm = rows.map((r) => {
    const st = shiftStats[r.shiftId];
    let norm = r.rawScore;
    if (st && st.stdDev > 0 && overall.stdDev > 0) {
      norm = ((r.rawScore - st.mean) / st.stdDev) * overall.stdDev + overall.mean;
    } else if (st) {
      norm = r.rawScore - st.mean + overall.mean;
    }
    return {
      ...r,
      normalisedScore: Math.round(norm * 100) / 100,
    };
  });

  // Merit ranking: normalised DESC, fewer wrong answers ASC, earlier DOB ASC, applicantId ASC
  withNorm.sort((a, b) => {
    if (b.normalisedScore !== a.normalisedScore) return b.normalisedScore - a.normalisedScore;
    if (a.wrongCount !== b.wrongCount) return a.wrongCount - b.wrongCount;
    if (a.dob !== b.dob) return a.dob.localeCompare(b.dob);
    return a.applicantId.localeCompare(b.applicantId);
  });

  // Allocate posts across recruiting departments deterministically
  const deptSlots: string[] = [];
  for (const d of [...opts.departments].sort((a, b) => a.id.localeCompare(b.id))) {
    for (let i = 0; i < d.postsCount; i++) deptSlots.push(d.id);
  }

  const ranked = withNorm.map((item, idx) => ({
    ...item,
    rank: idx + 1,
    selectedDepartmentId: idx < deptSlots.length ? deptSlots[idx] : null,
  }));

  const meritHash = sha256(
    JSON.stringify(
      ranked.map((r) => [r.rank, r.applicantId, r.rawScore, r.normalisedScore, r.wrongCount, r.selectedDepartmentId])
    )
  );

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO normalisation_runs (norm_version, key_version, params, override_shift_stats)
       VALUES ($1, $2, $3::jsonb, $4::jsonb)
       ON CONFLICT (norm_version) DO UPDATE SET params = EXCLUDED.params`,
      [opts.normVersion, opts.keyVersion, JSON.stringify(params), JSON.stringify(opts.overrideShiftStats || null)]
    );

    await tx.query('DELETE FROM merit_list');
    for (const r of ranked) {
      await tx.query(
        `INSERT INTO merit_list (applicant_id, shift_id, dob, sheet_id, image_key, key_version, norm_version, revision, raw_score, normalised_score, correct_count, wrong_count, rank, selected_department_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          r.applicantId,
          r.shiftId,
          r.dob,
          r.sheetId,
          r.imageKey,
          opts.keyVersion,
          opts.normVersion,
          opts.revision,
          r.rawScore,
          r.normalisedScore,
          r.correctCount,
          r.wrongCount,
          r.rank,
          r.selectedDepartmentId,
        ]
      );
    }
  });

  return { params, meritHash, entries: ranked };
}

export async function createScanningScoringApp(deps: ScanningScoringDeps): Promise<{
  app: Express;
  outboxRelay: OutboxRelay;
}> {
  const { db, broker, cache, storage } = deps;
  await db.migrate(SCANNING_SCORING_MIGRATIONS);
  const outboxRelay = new OutboxRelay(db, broker, 120);

  // Sync applicant metadata (name, dob) via events — never reading exam_db!
  await broker.subscribeEvent<{ applicantId: string; fullName: string; dob: string }>(
    'scoring-applicant-meta',
    'applicant.registered.*',
    async (evt) => {
      await withIdempotentConsumer(db, 'scoring-applicant-meta', evt.eventId, async (tx) => {
        await tx.query(
          `INSERT INTO scoring_applicants_meta (applicant_id, full_name, dob)
           VALUES ($1, $2, $3)
           ON CONFLICT (applicant_id) DO UPDATE SET full_name = EXCLUDED.full_name, dob = EXCLUDED.dob`,
          [evt.payload.applicantId, evt.payload.fullName, evt.payload.dob]
        );
      });
    }
  );

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));
  app.use(traceMiddleware('scanning-scoring'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'scanning-scoring' });
  });

  // Seed applicant meta helper
  app.post('/api/scoring/sync-applicants', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const items = z
      .array(z.object({ applicantId: z.string(), fullName: z.string(), dob: z.string() }))
      .parse(req.body?.applicants || []);
    for (const a of items) {
      await db.query(
        `INSERT INTO scoring_applicants_meta (applicant_id, full_name, dob)
         VALUES ($1,$2,$3) ON CONFLICT (applicant_id) DO UPDATE SET full_name = EXCLUDED.full_name, dob = EXCLUDED.dob`,
        [a.applicantId, a.fullName, a.dob]
      );
    }
    res.json({ synced: items.length, traceId: req.traceId });
  });

  // Scenario 7: Resumable chunked upload session
  app.post('/api/scans/upload-sessions', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        hubId: z.string().min(1),
        shiftId: z.string().min(1),
        batchKey: z.string().min(1),
        totalChunks: z.number().int().min(1),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    const { hubId, shiftId, batchKey, totalChunks } = parsed.data;
    const existing = await db.query<{
      id: string;
      status: string;
      received_chunks: number[] | string;
      total_chunks: number;
    }>('SELECT id, status, received_chunks, total_chunks FROM upload_sessions WHERE batch_key = $1', [batchKey]);

    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      const chunks = typeof row.received_chunks === 'string' ? JSON.parse(row.received_chunks) : row.received_chunks;
      res.json({
        sessionId: row.id,
        status: row.status,
        receivedChunks: chunks,
        totalChunks: row.total_chunks,
        resumed: true,
        alreadyCommitted: row.status === 'COMMITTED',
        traceId: req.traceId,
      });
      return;
    }

    const sessionId = `UPL-${randomUUID().slice(0, 10).toUpperCase()}`;
    await db.query(
      `INSERT INTO upload_sessions (id, hub_id, shift_id, batch_key, total_chunks, received_chunks, status)
       VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, 'OPEN')`,
      [sessionId, hubId, shiftId, batchKey, totalChunks]
    );
    res.status(201).json({
      sessionId,
      status: 'OPEN',
      receivedChunks: [],
      totalChunks,
      resumed: false,
      alreadyCommitted: false,
      traceId: req.traceId,
    });
  });

  app.get('/api/scans/upload-sessions/:sessionId', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const row = await db.query('SELECT * FROM upload_sessions WHERE id = $1', [req.params.sessionId]);
    if (row.rows.length === 0) {
      res.status(404).json({ error: 'Upload session not found', traceId: req.traceId });
      return;
    }
    res.json({ session: row.rows[0], traceId: req.traceId });
  });

  app.put('/api/scans/upload-sessions/:sessionId/chunk/:chunkIndex', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const sessionId = String(req.params.sessionId);
    const chunkIndex = Number(req.params.chunkIndex);
    const body = z.object({ chunkBase64: z.string().min(1) }).safeParse(req.body);
    if (!body.success || Number.isNaN(chunkIndex)) {
      res.status(400).json({ error: 'Invalid chunk payload', traceId: req.traceId });
      return;
    }

    const sessionRes = await db.query<{ status: string; received_chunks: number[] | string }>(
      'SELECT status, received_chunks FROM upload_sessions WHERE id = $1',
      [sessionId]
    );
    if (sessionRes.rows.length === 0) {
      res.status(404).json({ error: 'Session not found', traceId: req.traceId });
      return;
    }
    if (sessionRes.rows[0].status === 'COMMITTED') {
      res.json({ ok: true, alreadyCommitted: true, traceId: req.traceId });
      return;
    }

    const buf = Buffer.from(body.data.chunkBase64, 'base64');
    await storage.putObject(`upload-chunks/${sessionId}/${chunkIndex}`, buf, 'application/octet-stream');

    const prev: number[] =
      typeof sessionRes.rows[0].received_chunks === 'string'
        ? JSON.parse(sessionRes.rows[0].received_chunks)
        : sessionRes.rows[0].received_chunks;
    const nextSet = Array.from(new Set([...prev, chunkIndex])).sort((a, b) => a - b);
    await db.query('UPDATE upload_sessions SET received_chunks = $2::jsonb WHERE id = $1', [
      sessionId,
      JSON.stringify(nextSet),
    ]);
    res.json({ ok: true, sessionId, chunkIndex, receivedChunks: nextSet, traceId: req.traceId });
  });

  app.post('/api/scans/upload-sessions/:sessionId/commit', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const sessionId = String(req.params.sessionId);
    const sessionRes = await db.query<{
      id: string;
      hub_id: string;
      shift_id: string;
      total_chunks: number;
      received_chunks: number[] | string;
      status: string;
    }>('SELECT * FROM upload_sessions WHERE id = $1', [sessionId]);

    if (sessionRes.rows.length === 0) {
      res.status(404).json({ error: 'Session not found', traceId: req.traceId });
      return;
    }
    const sess = sessionRes.rows[0];
    if (sess.status === 'COMMITTED') {
      res.json({ ok: true, deduplicatedBatch: true, acceptedCount: 0, duplicateCount: 0, traceId: req.traceId });
      return;
    }

    const received: number[] =
      typeof sess.received_chunks === 'string' ? JSON.parse(sess.received_chunks) : sess.received_chunks;
    if (received.length < sess.total_chunks) {
      res.status(409).json({
        error: 'Missing chunks',
        receivedChunks: received,
        totalChunks: sess.total_chunks,
        traceId: req.traceId,
      });
      return;
    }

    const chunkBuffers: Buffer[] = [];
    for (let i = 0; i < sess.total_chunks; i++) {
      chunkBuffers.push(await storage.getObject(`upload-chunks/${sessionId}/${i}`));
    }
    const assembled = JSON.parse(Buffer.concat(chunkBuffers).toString('utf8')) as Array<{
      applicantId: string;
      imageBase64: string;
    }>;

    let acceptedCount = 0;
    let duplicateCount = 0;
    const sheetIds: string[] = [];

    for (const item of assembled) {
      const imgBuf = Buffer.from(item.imageBase64, 'base64');
      const imgHash = sha256(imgBuf);
      const sheetId = `SHT-${randomUUID().slice(0, 10).toUpperCase()}`;
      const imageKey = `sheets/${sess.shift_id}/${sheetId}.png`;

      const existing = await db.query(
        'SELECT id FROM answer_sheets WHERE image_sha256 = $1 OR (applicant_id = $2 AND shift_id = $3)',
        [imgHash, item.applicantId, sess.shift_id]
      );
      if (existing.rows.length > 0) {
        duplicateCount++;
        continue;
      }

      await storage.putObject(imageKey, imgBuf, 'image/png');
      await db.query(
        `INSERT INTO answer_sheets (id, applicant_id, shift_id, hub_id, image_key, image_sha256, status)
         VALUES ($1,$2,$3,$4,$5,$6,'PENDING_INGEST')
         ON CONFLICT DO NOTHING`,
        [sheetId, item.applicantId, sess.shift_id, sess.hub_id, imageKey, imgHash]
      );
      await broker.enqueueJob('scan_ingest', { sheetId }, { priority: 2, traceId: req.traceId, idempotencyKey: sheetId });
      sheetIds.push(sheetId);
      acceptedCount++;
    }

    await db.query("UPDATE upload_sessions SET status = 'COMMITTED' WHERE id = $1", [sessionId]);
    logWithTrace('scanning-scoring', req.traceId, 'Batch committed', { sessionId, acceptedCount, duplicateCount });
    res.json({ ok: true, sessionId, acceptedCount, duplicateCount, sheetIds, traceId: req.traceId });
  });

  // Direct single-sheet upload convenience endpoint (also deduplicates via SHA-256 & (applicantId, shiftId))
  app.post('/api/scans/upload-sheet', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        hubId: z.string().default('HUB-01'),
        shiftId: z.string().min(1),
        applicantId: z.string().min(1),
        imageBase64: z.string().min(1),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    const { hubId, shiftId, applicantId, imageBase64 } = parsed.data;
    const imgBuf = Buffer.from(imageBase64, 'base64');
    const imgHash = sha256(imgBuf);

    const existing = await db.query<{ id: string }>(
      'SELECT id FROM answer_sheets WHERE image_sha256 = $1 OR (applicant_id = $2 AND shift_id = $3)',
      [imgHash, applicantId, shiftId]
    );
    if (existing.rows.length > 0) {
      res.json({ sheetId: existing.rows[0].id, deduplicated: true, traceId: req.traceId });
      return;
    }

    const sheetId = `SHT-${randomUUID().slice(0, 10).toUpperCase()}`;
    const imageKey = `sheets/${shiftId}/${sheetId}.png`;
    await storage.putObject(imageKey, imgBuf, 'image/png');
    await db.query(
      `INSERT INTO answer_sheets (id, applicant_id, shift_id, hub_id, image_key, image_sha256, status)
       VALUES ($1,$2,$3,$4,$5,$6,'PENDING_INGEST')`,
      [sheetId, applicantId, shiftId, hubId, imageKey, imgHash]
    );
    await broker.enqueueJob('scan_ingest', { sheetId }, { priority: 2, traceId: req.traceId, idempotencyKey: sheetId });
    res.status(201).json({ sheetId, deduplicated: false, imageKey, traceId: req.traceId });
  });

  // Human review queue & resolution (Scenario 8)
  app.get('/api/scans/review-queue', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const [sheets, alerts] = await Promise.all([
      db.query("SELECT * FROM answer_sheets WHERE status IN ('NEEDS_REVIEW', 'CORRUPT_QUARANTINED', 'ABSENT_ANOMALY') ORDER BY created_at ASC"),
      db.query('SELECT * FROM scan_alerts ORDER BY created_at DESC LIMIT 100'),
    ]);
    res.json({ reviewSheets: sheets.rows, alerts: alerts.rows, traceId: req.traceId });
  });

  app.post('/api/scans/:sheetId/manual-resolve', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const sheetId = String(req.params.sheetId);
    const parsed = z
      .object({
        action: z.enum(['APPROVE_ANSWERS', 'MARK_VOID']),
        answers: z.array(z.enum(['A', 'B', 'C', 'D', ''])).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    if (parsed.data.action === 'MARK_VOID') {
      await db.query(
        "UPDATE answer_sheets SET status = 'CORRUPT_QUARANTINED', reviewed_by = $2, updated_at = NOW() WHERE id = $1",
        [sheetId, req.user!.email]
      );
      res.json({ sheetId, status: 'CORRUPT_QUARANTINED', traceId: req.traceId });
      return;
    }

    await db.query(
      "UPDATE answer_sheets SET status = 'INGESTED', answers = $2::jsonb, reviewed_by = $3, review_reason = NULL, updated_at = NOW() WHERE id = $1",
      [sheetId, JSON.stringify(parsed.data.answers || []), req.user!.email]
    );
    res.json({ sheetId, status: 'INGESTED', traceId: req.traceId });
  });

  // Scenario 15: Late / Out-of-order Attendance upload
  app.post('/api/attendance/batch', requireAuth(['HUB_OPERATOR', 'BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        records: z.array(
          z.object({
            applicantId: z.string().min(1),
            shiftId: z.string().min(1),
            status: z.enum(['PRESENT', 'ABSENT']),
          })
        ),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    let flaggedSheets = 0;
    await db.transaction(async (tx) => {
      for (const rec of parsed.data.records) {
        await tx.query(
          `INSERT INTO attendance_records (applicant_id, shift_id, status, recorded_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (applicant_id, shift_id) DO UPDATE SET status = EXCLUDED.status, recorded_at = NOW()`,
          [rec.applicantId, rec.shiftId, rec.status]
        );
        if (rec.status === 'ABSENT') {
          const flagged = await tx.query<{ id: string }>(
            "UPDATE answer_sheets SET status = 'ABSENT_ANOMALY', review_reason = 'Marked ABSENT via late attendance', updated_at = NOW() WHERE applicant_id = $1 AND shift_id = $2 RETURNING id",
            [rec.applicantId, rec.shiftId]
          );
          for (const s of flagged.rows) {
            flaggedSheets++;
            await tx.query('DELETE FROM sheet_scores WHERE sheet_id = $1', [s.id]);
            await tx.query(
              `INSERT INTO scan_alerts (id, sheet_id, hub_id, severity, alert_type, message)
               VALUES ($1, $2, 'ATTENDANCE', 'WARN', 'ABSENT_ANOMALY', $3)`,
              [`ALT-${randomUUID().slice(0, 8)}`, s.id, `Late attendance marked ABSENT for ${rec.applicantId}`]
            );
          }
        }
      }
    });

    res.json({ recorded: parsed.data.records.length, flaggedSheets, traceId: req.traceId });
  });

  // Answer Keys (versioned data, not code!)
  app.post('/api/keys', requireAuth(['SUBJECT_EXPERT', 'BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        shiftId: z.string().min(1),
        keyVersion: z.number().int().min(1),
        label: z.string().default('PROVISIONAL'),
        entries: z.array(
          z.object({
            questionNo: z.number().int().min(1).max(150),
            correctOptions: z.array(z.enum(['A', 'B', 'C', 'D', ''])),
            isDropped: z.boolean().default(false),
          })
        ),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    const k = parsed.data;
    const id = `KEY-${k.shiftId}-V${k.keyVersion}`;
    await db.query(
      `INSERT INTO answer_keys (id, shift_id, key_version, label, entries)
       VALUES ($1,$2,$3,$4,$5::jsonb)
       ON CONFLICT (shift_id, key_version) DO UPDATE SET label = EXCLUDED.label, entries = EXCLUDED.entries`,
      [id, k.shiftId, k.keyVersion, k.label, JSON.stringify(k.entries)]
    );
    res.status(201).json({ keyId: id, shiftId: k.shiftId, keyVersion: k.keyVersion, label: k.label, traceId: req.traceId });
  });

  app.get('/api/keys', async (req, res) => {
    const rows = await db.query('SELECT id, shift_id, key_version, label, created_at FROM answer_keys ORDER BY key_version DESC, shift_id ASC');
    res.json({ keys: rows.rows, traceId: req.traceId });
  });

  // Objections (Scenario 9)
  app.post('/api/objections', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        applicantId: z.string().min(1),
        shiftId: z.string().min(1),
        questionNo: z.number().int().min(1).max(150),
        claimedOption: z.string().min(1),
        reason: z.string().min(1),
        paymentId: z.string().min(1),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    const o = parsed.data;
    const objectionId = `OBJ-${randomUUID().slice(0, 8).toUpperCase()}`;
    await db.query(
      `INSERT INTO key_objections (id, applicant_id, shift_id, question_no, claimed_option, reason, payment_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING')
       ON CONFLICT (applicant_id, shift_id, question_no) DO NOTHING`,
      [objectionId, o.applicantId, o.shiftId, o.questionNo, o.claimedOption, o.reason, o.paymentId]
    );
    res.status(201).json({ objectionId, status: 'PENDING', traceId: req.traceId });
  });

  app.post('/api/objections/:objectionId/resolve', requireAuth(['SUBJECT_EXPERT', 'BOARD_ADMIN']), async (req, res) => {
    const objectionId = String(req.params.objectionId);
    const parsed = z
      .object({
        status: z.enum(['UPHELD', 'REJECTED']),
        resolutionNote: z.string().default('Reviewed by subject expert panel'),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    let emitted = false;
    await db.transaction(async (tx) => {
      const existing = await tx.query<{
        id: string;
        applicant_id: string;
        payment_id: string;
        question_no: number;
        status: string;
      }>('SELECT * FROM key_objections WHERE id = $1 FOR UPDATE', [objectionId]);
      if (existing.rows.length === 0) return;
      const obj = existing.rows[0];
      if (obj.status !== 'PENDING') return;

      await tx.query('UPDATE key_objections SET status = $2, resolution_note = $3 WHERE id = $1', [
        objectionId,
        parsed.data.status,
        parsed.data.resolutionNote,
      ]);

      if (parsed.data.status === 'UPHELD') {
        await writeOutboxEvent(tx, {
          eventType: 'key.objection_upheld',
          version: 1,
          producer: 'scanning-scoring',
          traceId: req.traceId,
          idempotencyKey: `upheld:${objectionId}`,
          payload: {
            objectionId,
            applicantId: obj.applicant_id,
            paymentId: obj.payment_id,
            questionNo: obj.question_no,
          },
        });
        emitted = true;
      }
    });

    if (emitted) await flushOutboxOnce(db, broker);
    res.json({ objectionId, status: parsed.data.status, refundTriggered: emitted, traceId: req.traceId });
  });

  app.get('/api/objections', requireAuth(['SUBJECT_EXPERT', 'BOARD_ADMIN', 'APPLICANT']), async (req, res) => {
    if (req.user!.role === 'APPLICANT') {
      const rows = await db.query('SELECT * FROM key_objections WHERE applicant_id = $1 ORDER BY created_at DESC', [
        req.user!.applicantId,
      ]);
      res.json({ objections: rows.rows, traceId: req.traceId });
      return;
    }
    const rows = await db.query('SELECT * FROM key_objections ORDER BY created_at DESC LIMIT 200');
    res.json({ objections: rows.rows, traceId: req.traceId });
  });

  // Trigger scoring / re-scoring run (enqueue jobs to scoring_sheet queue for worker pool, Scenario 10 & 11)
  app.post('/api/scoring/run', requireAuth(['BOARD_ADMIN', 'SUBJECT_EXPERT']), async (req, res) => {
    const keyVersion = Number(req.body?.keyVersion || 1);
    const runId = `SCRUN-${randomUUID().slice(0, 8).toUpperCase()}`;

    const sheets = await db.query<{ id: string }>(
      "SELECT id FROM answer_sheets WHERE status IN ('INGESTED', 'SCORED') ORDER BY id ASC"
    );

    await db.query(
      `INSERT INTO scoring_runs (id, key_version, status, total_sheets, scored_sheets)
       VALUES ($1, $2, 'RUNNING', $3, 0)`,
      [runId, keyVersion, sheets.rows.length]
    );

    for (const s of sheets.rows) {
      await broker.enqueueJob(
        'score_sheet',
        { sheetId: s.id, keyVersion, runId },
        { priority: 3, traceId: req.traceId, idempotencyKey: `${runId}:${s.id}:k${keyVersion}` }
      );
    }

    res.json({ runId, keyVersion, enqueuedSheets: sheets.rows.length, traceId: req.traceId });
  });

  // Synchronous scoring helper endpoint (or verify completion)
  app.get('/api/scoring/status', requireAuth(['BOARD_ADMIN', 'SUBJECT_EXPERT', 'HUB_OPERATOR']), async (req, res) => {
    const [sheetStats, runs, scoreStats] = await Promise.all([
      db.query('SELECT status, COUNT(*)::int AS count FROM answer_sheets GROUP BY status'),
      db.query('SELECT * FROM scoring_runs ORDER BY created_at DESC LIMIT 10'),
      db.query('SELECT key_version, COUNT(*)::int AS count FROM sheet_scores GROUP BY key_version ORDER BY key_version DESC'),
    ]);
    res.json({ sheetStats: sheetStats.rows, runs: runs.rows, scoreStats: scoreStats.rows, traceId: req.traceId });
  });

  // Invariant 6 & Scenario 12 & 14: Publish (or republish revision) results
  app.post('/api/results/publish', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        keyVersion: z.number().int().min(1),
        publishedAtIso: z.string().optional(),
        reason: z.string().default('Initial official publication'),
        departments: z
          .array(z.object({ id: z.string(), postsCount: z.number().int().min(1) }))
          .optional(),
        overrideShiftStats: z.record(z.object({ mean: z.number(), stdDev: z.number() })).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    const { keyVersion, reason, overrideShiftStats } = parsed.data;
    const now = await getSystemTime(cache);
    const publishedAtIso = parsed.data.publishedAtIso || now.toISOString();

    // INVARIANT 6 CHECK: No unreviewed, pending-ingest, or unscored valid sheets!
    const blockers = await db.query<{ id: string; status: string }>(
      "SELECT id, status FROM answer_sheets WHERE status IN ('PENDING_INGEST', 'NEEDS_REVIEW')"
    );
    if (blockers.rows.length > 0) {
      res.status(409).json({
        error: 'INVARIANT_6_BLOCKED: Cannot publish until every non-absent/non-corrupt sheet is ingested and reviewed',
        blockingCount: blockers.rows.length,
        sampleBlockers: blockers.rows.slice(0, 5),
        traceId: req.traceId,
      });
      return;
    }

    const unscored = await db.query<{ id: string }>(
      `SELECT a.id FROM answer_sheets a
       LEFT JOIN sheet_scores ss ON ss.sheet_id = a.id AND ss.key_version = $1
       WHERE a.status IN ('INGESTED', 'SCORED') AND ss.id IS NULL`,
      [keyVersion]
    );
    if (unscored.rows.length > 0) {
      res.status(409).json({
        error: `INVARIANT_6_BLOCKED: ${unscored.rows.length} valid sheets have not yet been scored against key_version=${keyVersion}`,
        unscoredCount: unscored.rows.length,
        traceId: req.traceId,
      });
      return;
    }

    const revRes = await db.query<{ max_rev: number | null }>('SELECT MAX(revision)::int AS max_rev FROM result_revisions');
    const nextRevision = Number(revRes.rows[0]?.max_rev || 0) + 1;
    const normRes = await db.query<{ max_norm: number | null }>('SELECT MAX(norm_version)::int AS max_norm FROM normalisation_runs');
    const nextNormVersion = Number(normRes.rows[0]?.max_norm || 0) + 1;

    const depts = parsed.data.departments || [{ id: 'DEPT-01', postsCount: 5 }, { id: 'DEPT-02', postsCount: 5 }];
    const merit = await computeAndBuildMerit(db, {
      keyVersion,
      normVersion: nextNormVersion,
      revision: nextRevision,
      departments: depts,
      overrideShiftStats,
    });

    // Fetch previous scores (most recent key_version < keyVersion) for candidate-visible explanation!
    const prevScoresMap = new Map<string, { score: number; keyVersion: number }>();
    if (keyVersion > 1) {
      const prevRows = await db.query<{ applicant_id: string; raw_score: string | number; key_version: number }>(
        `SELECT DISTINCT ON (applicant_id) applicant_id, raw_score, key_version
         FROM sheet_scores
         WHERE key_version < $1
         ORDER BY applicant_id, key_version DESC`,
        [keyVersion]
      );
      for (const pr of prevRows.rows) {
        prevScoresMap.set(pr.applicant_id, { score: Number(pr.raw_score), keyVersion: Number(pr.key_version) });
      }
    }

    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO result_revisions (revision, key_version, norm_version, reason, published_at, merit_hash)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [nextRevision, keyVersion, nextNormVersion, reason, publishedAtIso, merit.meritHash]
      );

      await tx.query(
        `INSERT INTO scoring_history_log (event_type, payload) VALUES ('RESULT_PUBLISHED', $1::jsonb)`,
        [
          JSON.stringify({
            revision: nextRevision,
            keyVersion,
            normVersion: nextNormVersion,
            reason,
            publishedAtIso,
            meritHash: merit.meritHash,
            departments: depts,
            overrideShiftStats: overrideShiftStats || null,
          }),
        ]
      );

      const enrichedResults = merit.entries.map((e) => {
        const prev = prevScoresMap.get(e.applicantId);
        return {
          ...e,
          previousRawScore: prev ? prev.score : null,
          deltaExplanation: prev
            ? `Raw score changed from ${prev.score} (key v${prev.keyVersion}) to ${e.rawScore} (key v${keyVersion}); normalised under norm v${nextNormVersion} (${reason})`
            : `Initial score under key v${keyVersion}, norm v${nextNormVersion}`,
        };
      });

      // Emit v1 event for existing consumers AND v2 event with extra provenance fields (Scenario 17!)
      const eventPayloadV1 = {
        revision: nextRevision,
        keyVersion,
        normVersion: nextNormVersion,
        reason,
        publishedAtIso,
        meritHash: merit.meritHash,
        normalisationParams: merit.params,
        results: enrichedResults,
      };

      await writeOutboxEvent(tx, {
        eventType: nextRevision === 1 ? 'result.published' : 'result.revised',
        version: 1,
        producer: 'scanning-scoring',
        traceId: req.traceId,
        idempotencyKey: `pub-v1:rev-${nextRevision}`,
        payload: eventPayloadV1,
      });

      await writeOutboxEvent(tx, {
        eventType: nextRevision === 1 ? 'result.published' : 'result.revised',
        version: 2,
        producer: 'scanning-scoring',
        traceId: req.traceId,
        idempotencyKey: `pub-v2:rev-${nextRevision}`,
        payload: {
          ...eventPayloadV1,
          schemaVersion: 2,
          auditSummary: { totalRanked: enrichedResults.length, publishedBy: req.user?.email || 'BOARD_ADMIN' },
        },
      });
    });

    await flushOutboxOnce(db, broker);
    logWithTrace('scanning-scoring', req.traceId, 'Result revision published', {
      revision: nextRevision,
      keyVersion,
      normVersion: nextNormVersion,
      meritHash: merit.meritHash,
    });

    res.json({
      revision: nextRevision,
      keyVersion,
      normVersion: nextNormVersion,
      publishedAtIso,
      meritHash: merit.meritHash,
      totalRanked: merit.entries.length,
      traceId: req.traceId,
    });
  });

  // Scenario 18: Delete merit_list and rebuild deterministically from immutable history
  app.post('/api/merit/rebuild', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const revRes = await db.query<{
      revision: number;
      key_version: number;
      norm_version: number;
      merit_hash: string;
    }>('SELECT revision, key_version, norm_version, merit_hash FROM result_revisions ORDER BY revision DESC LIMIT 1');
    if (revRes.rows.length === 0) {
      res.status(404).json({ error: 'No published revision to rebuild', traceId: req.traceId });
      return;
    }
    const latest = revRes.rows[0];
    const logRes = await db.query<{ payload: { departments?: Array<{ id: string; postsCount: number }>; overrideShiftStats?: Record<string, { mean: number; stdDev: number }> } }>(
      "SELECT payload FROM scoring_history_log WHERE event_type = 'RESULT_PUBLISHED' ORDER BY seq DESC LIMIT 1"
    );
    const histPayload = logRes.rows[0]?.payload;
    const parsedHist = typeof histPayload === 'string' ? JSON.parse(histPayload) : histPayload || {};

    // Intentionally delete merit_list to prove full rebuild from history!
    await db.query('DELETE FROM merit_list');

    const rebuilt = await computeAndBuildMerit(db, {
      keyVersion: latest.key_version,
      normVersion: latest.norm_version,
      revision: latest.revision,
      departments: parsedHist.departments || [{ id: 'DEPT-01', postsCount: 5 }, { id: 'DEPT-02', postsCount: 5 }],
      overrideShiftStats: parsedHist.overrideShiftStats || undefined,
    });

    const exactMatch = rebuilt.meritHash === latest.merit_hash;
    res.json({
      rebuilt: true,
      exactMatch,
      expectedHash: latest.merit_hash,
      rebuiltHash: rebuilt.meritHash,
      totalEntries: rebuilt.entries.length,
      traceId: req.traceId,
    });
  });

  app.get('/api/merit/list', requireAuth(['BOARD_ADMIN', 'DEPARTMENT']), async (req, res) => {
    const [merit, revisions] = await Promise.all([
      db.query('SELECT * FROM merit_list ORDER BY rank ASC LIMIT 200'),
      db.query('SELECT * FROM result_revisions ORDER BY revision DESC'),
    ]);
    if (req.user!.role === 'DEPARTMENT') {
      const now = await getSystemTime(cache);
      const latest = revisions.rows[0] as { published_at?: string } | undefined;
      if (!latest || now.getTime() < new Date(latest.published_at || '').getTime()) {
        res.status(403).json({ error: 'RESULT_NOT_LIVE_YET', traceId: req.traceId });
        return;
      }
    }
    res.json({ meritList: merit.rows, revisions: revisions.rows, traceId: req.traceId });
  });

  // Invariant 10: Answer sheet image access strictly gated to owner (or BOARD_ADMIN/HUB_OPERATOR)
  app.get('/api/scans/sheet-image/:sheetId', requireAuth(['APPLICANT', 'BOARD_ADMIN', 'HUB_OPERATOR']), async (req, res) => {
    const sheetId = String(req.params.sheetId);
    const rows = await db.query<{ applicant_id: string; image_key: string }>(
      'SELECT applicant_id, image_key FROM answer_sheets WHERE id = $1',
      [sheetId]
    );
    if (rows.rows.length === 0) {
      res.status(404).json({ error: 'Sheet not found', traceId: req.traceId });
      return;
    }
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== rows.rows[0].applicant_id) {
      res.status(403).json({ error: 'Forbidden: cannot access another candidate answer sheet', traceId: req.traceId });
      return;
    }
    const buf = await storage.getObject(rows.rows[0].image_key);
    res.setHeader('Content-Type', 'image/png');
    res.send(buf);
  });

  // Candidate's raw sheet scores across key versions (for Invariant 5 & 10)
  app.get('/api/scoring/applicant/:applicantId', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden', traceId: req.traceId });
      return;
    }
    const [sheets, scores] = await Promise.all([
      db.query('SELECT * FROM answer_sheets WHERE applicant_id = $1', [applicantId]),
      db.query('SELECT * FROM sheet_scores WHERE applicant_id = $1 ORDER BY key_version ASC', [applicantId]),
    ]);
    res.json({ sheets: sheets.rows, scores: scores.rows, traceId: req.traceId });
  });

  return { app, outboxRelay };
}
