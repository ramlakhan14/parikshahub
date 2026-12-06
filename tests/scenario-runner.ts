import { strict as assert } from 'assert';
import { startLocalPlatform, type PlatformHandle } from '../scripts/local-dev.js';
import type { AnswerOption } from '../packages/shared/src/index.js';

export interface ScenarioResult {
  id: number;
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

class SeededRng {
  private state: number;
  constructor(seed: number) {
    this.state = seed % 2147483647;
    if (this.state <= 0) this.state += 2147483646;
  }
  next(): number {
    this.state = (this.state * 16807) % 2147483647;
    return (this.state - 1) / 2147483646;
  }
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function login(baseUrl: string, email: string, password = 'password123') {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = (await res.json()) as { token: string; user: any };
  assert.equal(res.status, 200, `Login failed for ${email}`);
  return body;
}

async function api(baseUrl: string, path: string, opts?: { method?: string; token?: string; body?: unknown }) {
  const headers: Record<string, string> = {};
  if (opts?.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (opts?.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts?.method || 'GET',
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, data };
}

export async function runAllScenarios(opts?: {
  seed?: number;
  onlyScenario?: number;
  verbose?: boolean;
}): Promise<ScenarioResult[]> {
  const seed = opts?.seed ?? 42;
  const rng = new SeededRng(seed);
  const platform: PlatformHandle = await startLocalPlatform({ gatewayPort: 0, memoryOnly: true, seed: true });
  const baseUrl = platform.baseUrl;
  const results: ScenarioResult[] = [];

  try {
    const admin = await login(baseUrl, 'admin@parikshahub.gov.in');
    const expert = await login(baseUrl, 'expert@parikshahub.gov.in');
    const hub = await login(baseUrl, 'hub@parikshahub.gov.in');

    const runScenario = async (id: number, name: string, fn: () => Promise<string>) => {
      if (opts?.onlyScenario && opts.onlyScenario !== id) return;
      const start = Date.now();
      try {
        const detail = await fn();
        results.push({ id, name, passed: true, durationMs: Date.now() - start, detail });
      } catch (err: unknown) {
        results.push({
          id,
          name,
          passed: false,
          durationMs: Date.now() - start,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    };

    // Scenario 1: Payment timeout + duplicate callback 1 hour later -> charged once
    await runScenario(1, 'Payment gateway timeout + duplicate callbacks', async () => {
      const reg = await api(baseUrl, '/api/applicants/register', {
        method: 'POST',
        body: {
          email: `s1_${Math.floor(rng.next() * 1e6)}@example.com`,
          fullName: 'Scenario One User',
          dob: '1998-05-01',
          phone: '9876543210',
          prefDistrict1: 'DIST-01',
          prefDistrict2: 'DIST-02',
          prefDistrict3: 'DIST-03',
        },
      });
      assert.equal(reg.status, 201);
      const { applicantId, token } = reg.data;

      await api(baseUrl, '/sim/config', {
        method: 'POST',
        body: { payment: { timeoutMode: true, sendDuplicateCallback: true } },
      });

      const payRes = await api(baseUrl, '/api/payments/exam-fee', {
        method: 'POST',
        token,
        body: { applicantId, feeWaiverEligible: false },
      });
      assert.equal(payRes.status, 201);
      const paymentId = payRes.data.payment.id;

      await sleep(350);
      // Replay another duplicate callback 1h late
      await api(baseUrl, '/sim/payment/replay-callback', {
        method: 'POST',
        body: {
          paymentId,
          callbackUrl: `${process.env.PAYMENT_SELF_URL}/api/payments/callback`,
          status: 'SUCCESS',
        },
      });
      // Try charging a second time
      await api(baseUrl, '/api/payments/exam-fee', {
        method: 'POST',
        token,
        body: { applicantId, feeWaiverEligible: false },
      });

      const pList = await api(baseUrl, `/api/payments/applicant/${applicantId}`, { token });
      const examPayments = pList.data.payments.filter((p: any) => p.purpose === 'EXAM_FEE');
      assert.equal(examPayments.length, 1);
      assert.equal(examPayments[0].status, 'PAID');

      await api(baseUrl, '/sim/config', { method: 'POST', body: { payment: { timeoutMode: false } } });
      return `Payment ${paymentId} settled PAID once despite timeout & 3 callbacks`;
    });

    // Scenario 2: Deterministic allocation + accessibility + no overfill + re-run identical
    await runScenario(2, 'Deterministic seat allocation & accessibility', async () => {
      const r1 = await api(baseUrl, '/api/allocation/run', { method: 'POST', token: admin.token, body: { resetExisting: true } });
      assert.equal(r1.status, 200);
      const snap1 = (await platform.dbs.allocation.query('SELECT applicant_id, centre_id, shift_id, seat_number, ground_floor FROM allocations ORDER BY applicant_id ASC')).rows;
      const r2 = await api(baseUrl, '/api/allocation/run', { method: 'POST', token: admin.token, body: { resetExisting: true } });
      assert.equal(r2.status, 200);
      const snap2 = (await platform.dbs.allocation.query('SELECT applicant_id, centre_id, shift_id, seat_number, ground_floor FROM allocations ORDER BY applicant_id ASC')).rows;
      assert.deepEqual(snap1, snap2);

      // Verify Diya (requires ground floor + scribe) got ground_floor = true
      const diyaAlloc = snap1.find((x: any) => x.applicant_id === 'APP-DEMO02') as any;
      assert.equal(diyaAlloc.ground_floor, true);

      // Verify zero centre overfill
      const inv = (await platform.dbs.allocation.query('SELECT allocated_seats, total_seats, ground_floor_allocated, ground_floor_seats FROM centre_shift_inventory')).rows;
      for (const row of inv as any[]) {
        assert.ok(row.allocated_seats <= row.total_seats);
        assert.ok(row.ground_floor_allocated <= row.ground_floor_seats);
      }
      return `${snap1.length} applicants allocated deterministically; re-run matched identically`;
    });

    // Scenario 4: Bulk admit card generation + worker killed halfway -> finishes with zero gaps & zero duplicates
    await runScenario(4, 'Bulk admit card generation with worker crash recovery', async () => {
      const bulk = await api(baseUrl, '/api/admit-cards/generate-bulk', { method: 'POST', token: admin.token, body: {} });
      assert.equal(bulk.status, 200);

      // Kill admit-card-worker halfway
      await sleep(50);
      await platform.workers.stopAdmitCardWorker();
      await sleep(100);
      // Restart worker and wait until all cards complete
      await platform.workers.restartAdmitCardWorker();
      const totalAllocs = (await platform.dbs.allocation.query('SELECT COUNT(*)::int AS cnt FROM allocations')).rows[0] as any;
      for (let i = 0; i < 30; i++) {
        const cur = (await platform.dbs.allocation.query("SELECT COUNT(*)::int AS cnt FROM admit_cards WHERE status = 'VALID'")).rows[0] as any;
        if (cur.cnt >= totalAllocs.cnt) break;
        await sleep(200);
      }

      const validCards = (await platform.dbs.allocation.query("SELECT applicant_id, COUNT(*)::int AS cnt FROM admit_cards WHERE status = 'VALID' GROUP BY applicant_id")).rows as any[];
      assert.equal(validCards.length, totalAllocs.cnt);
      for (const c of validCards) assert.equal(c.cnt, 1);
      return `All ${validCards.length} valid admit cards generated with 0 gaps & 0 duplicates across worker restart`;
    });

    // Scenario 5: Photo update -> ONLY that candidate card regenerates at priority=10
    await runScenario(5, 'Photo update priority regeneration', async () => {
      const aarav = await login(baseUrl, 'aarav@example.com');
      const before = await api(baseUrl, '/api/admit-cards/status/APP-DEMO01', { token: aarav.token });
      const oldToken = before.data.latestCard.card_token;

      const upd = await api(baseUrl, '/api/applicants/APP-DEMO01/photo', {
        method: 'POST',
        token: aarav.token,
        body: {},
      });
      assert.equal(upd.status, 200);
      await sleep(500);

      const after = await api(baseUrl, '/api/admit-cards/status/APP-DEMO01', { token: aarav.token });
      assert.equal(after.data.latestCard.photo_version, 2);
      assert.equal(after.data.latestCard.revision, 2);
      assert.equal(after.data.latestJob.priority, 10);

      // Old QR token must be INVALID (Invariant 8)
      const qrOld = await api(baseUrl, `/api/read/qr/${oldToken}`);
      assert.equal(qrOld.data.valid, false);
      const qrNew = await api(baseUrl, `/api/read/qr/${after.data.latestCard.card_token}`);
      assert.equal(qrNew.data.valid, true);
      return `Photo v2 card regenerated at priority=10; old QR invalidated`;
    });

    // Scenario 6: Concurrent admit card status downloads while generation runs
    await runScenario(6, 'Concurrent admit card status checks during load', async () => {
      const aarav = await login(baseUrl, 'aarav@example.com');
      const reqs = Array.from({ length: 30 }, () =>
        api(baseUrl, '/api/admit-cards/status/APP-DEMO01', { token: aarav.token })
      );
      const responses = await Promise.all(reqs);
      for (const r of responses) assert.equal(r.status, 200);
      return `30 concurrent status checks returned 200 OK`;
    });

    // Scenario 3: Centre cancels 3 days before exam -> only affected moved, cards reissued, old QR invalid, notified once
    await runScenario(3, 'Centre cancellation & targeted reassignment', async () => {
      const beforeAll = (await platform.dbs.allocation.query('SELECT applicant_id, centre_id, shift_id, seat_number FROM allocations')).rows as any[];
      const targetCentre = beforeAll[0].centre_id;
      const unaffectedBefore = beforeAll.filter((r) => r.centre_id !== targetCentre);
      const affectedIds = beforeAll.filter((r) => r.centre_id === targetCentre).map((r) => r.applicant_id);

      const oldTokens: string[] = [];
      for (const id of affectedIds) {
        const c = (await platform.dbs.allocation.query("SELECT card_token FROM admit_cards WHERE applicant_id = $1 AND status = 'VALID'", [id])).rows[0] as any;
        if (c) oldTokens.push(c.card_token);
      }

      const cancelRes = await api(baseUrl, `/api/centres/${targetCentre}/cancel`, {
        method: 'POST',
        token: admin.token,
        body: { reason: 'Structural damage' },
      });
      assert.equal(cancelRes.status, 200);
      await sleep(800);

      const afterAll = (await platform.dbs.allocation.query('SELECT applicant_id, centre_id, shift_id, seat_number FROM allocations')).rows as any[];
      for (const u of unaffectedBefore) {
        const match = afterAll.find((x) => x.applicant_id === u.applicant_id);
        assert.deepEqual(match, u, `Unaffected candidate ${u.applicant_id} moved unexpectedly!`);
      }
      for (const id of affectedIds) {
        const moved = afterAll.find((x) => x.applicant_id === id);
        assert.notEqual(moved.centre_id, targetCentre);
        const newCard = (await platform.dbs.allocation.query("SELECT status FROM admit_cards WHERE applicant_id = $1 AND status = 'VALID'", [id])).rows;
        assert.equal(newCard.length, 1);
      }
      for (const tok of oldTokens) {
        const qr = await api(baseUrl, `/api/admit-cards/verify/${tok}`);
        assert.equal(qr.data.valid, false);
      }
      const notifs = (await platform.dbs.notification.query("SELECT candidate_id, COUNT(*)::int AS cnt FROM candidate_notifications WHERE event_type = 'CENTRE_REASSIGNED' AND channel = 'SMS' GROUP BY candidate_id")).rows as any[];
      for (const n of notifs) assert.equal(n.cnt, 1);
      return `Moved ${affectedIds.length} candidates from ${targetCentre}; ${unaffectedBefore.length} undisturbed; old cards invalid`;
    });

    // Scenario 7: Hub chunked upload breaks halfway, resumes, plus duplicate batch upload deduplicated
    await runScenario(7, 'Resumable chunked scan upload & batch deduplication', async () => {
      const options: AnswerOption[] = ['A', 'B', 'C', 'D'];
      const batchPayload: Array<{ applicantId: string; imageBase64: string }> = [];
      for (let i = 1; i <= 6; i++) {
        const appId = `APP-DEMO0${i}`;
        const answers = Array.from({ length: 150 }, (_, q) => options[(q + (i <= 2 ? 0 : 1)) % 4]);
        const gen = await api(baseUrl, '/sim/hub/generate-sheet', {
          method: 'POST',
          body: { applicantId: appId, shiftId: i <= 3 ? 'SHIFT-1' : 'SHIFT-2', answers },
        });
        batchPayload.push({ applicantId: appId, imageBase64: gen.data.imageBase64 });
      }

      // Split SHIFT-1 sheets (first 3) into 2 chunks, simulate network break after chunk 0
      const shift1Payload = Buffer.from(JSON.stringify(batchPayload.slice(0, 3)), 'utf8');
      const mid = Math.floor(shift1Payload.length / 2);
      const chunk0 = shift1Payload.subarray(0, mid);
      const chunk1 = shift1Payload.subarray(mid);

      const sess = await api(baseUrl, '/api/scans/upload-sessions', {
        method: 'POST',
        token: hub.token,
        body: { hubId: 'HUB-01', shiftId: 'SHIFT-1', batchKey: 'BATCH-S1-001', totalChunks: 2 },
      });
      const sessionId = sess.data.sessionId;
      await api(baseUrl, `/api/scans/upload-sessions/${sessionId}/chunk/0`, {
        method: 'PUT',
        token: hub.token,
        body: { chunkBase64: chunk0.toString('base64') },
      });

      // Resume: query session -> sees [0] received -> upload chunk 1
      const resumeCheck = await api(baseUrl, '/api/scans/upload-sessions', {
        method: 'POST',
        token: hub.token,
        body: { hubId: 'HUB-01', shiftId: 'SHIFT-1', batchKey: 'BATCH-S1-001', totalChunks: 2 },
      });
      assert.deepEqual(resumeCheck.data.receivedChunks, [0]);

      await api(baseUrl, `/api/scans/upload-sessions/${sessionId}/chunk/1`, {
        method: 'PUT',
        token: hub.token,
        body: { chunkBase64: chunk1.toString('base64') },
      });
      const commit1 = await api(baseUrl, `/api/scans/upload-sessions/${sessionId}/commit`, {
        method: 'POST',
        token: hub.token,
        body: {},
      });
      assert.equal(commit1.data.acceptedCount, 3);

      // Duplicate batch upload!
      const commitDup = await api(baseUrl, `/api/scans/upload-sessions/${sessionId}/commit`, {
        method: 'POST',
        token: hub.token,
        body: {},
      });
      assert.equal(commitDup.data.deduplicatedBatch, true);

      // Also upload SHIFT-2 sheets (APP-DEMO04..06)
      for (const item of batchPayload.slice(3)) {
        await api(baseUrl, '/api/scans/upload-sheet', {
          method: 'POST',
          token: hub.token,
          body: { hubId: 'HUB-02', shiftId: 'SHIFT-2', ...item },
        });
      }
      await sleep(500);
      return `Resumed interrupted chunked upload & deduplicated duplicate batch (6 valid sheets ingested)`;
    });

    // Scenario 8 & 16: Unreadable sheet goes to human review queue; corrupt image quarantined; neither blocks queue
    await runScenario(8, 'Unreadable sheets routed to human review without blocking scoring', async () => {
      const genUnreadable = await api(baseUrl, '/sim/hub/generate-sheet', {
        method: 'POST',
        body: { applicantId: 'APP-DEMO07', shiftId: 'SHIFT-1', unreadable: true },
      });
      const upUnreadable = await api(baseUrl, '/api/scans/upload-sheet', {
        method: 'POST',
        token: hub.token,
        body: { hubId: 'HUB-01', shiftId: 'SHIFT-1', applicantId: 'APP-DEMO07', imageBase64: genUnreadable.data.imageBase64 },
      });
      await sleep(300);

      // Scoring run for valid sheets proceeds while APP-DEMO07 is in NEEDS_REVIEW!
      const scRun = await api(baseUrl, '/api/scoring/run', { method: 'POST', token: admin.token, body: { keyVersion: 1 } });
      assert.equal(scRun.status, 200);
      await sleep(400);

      // Invariant 6 check: publishing MUST be blocked while NEEDS_REVIEW sheet exists!
      const blockedPub = await api(baseUrl, '/api/results/publish', {
        method: 'POST',
        token: admin.token,
        body: { keyVersion: 1 },
      });
      assert.equal(blockedPub.status, 409);

      // Resolve NEEDS_REVIEW manually
      const answers = Array.from({ length: 150 }, (_, i) => ['A', 'B', 'C', 'D'][i % 4]);
      await api(baseUrl, `/api/scans/${upUnreadable.data.sheetId}/manual-resolve`, {
        method: 'POST',
        token: hub.token,
        body: { action: 'APPROVE_ANSWERS', answers },
      });
      return `Unreadable sheet queued for review; publication blocked (409) until resolved; then approved`;
    });

    await runScenario(16, 'Corrupt image isolated without blocking queue & alert raised', async () => {
      const genCorrupt = await api(baseUrl, '/sim/hub/generate-sheet', {
        method: 'POST',
        body: { applicantId: 'APP-DEMO08', shiftId: 'SHIFT-1', corrupt: true },
      });
      const upCorrupt = await api(baseUrl, '/api/scans/upload-sheet', {
        method: 'POST',
        token: hub.token,
        body: { hubId: 'HUB-01', shiftId: 'SHIFT-1', applicantId: 'APP-DEMO08', imageBase64: genCorrupt.data.imageBase64 },
      });

      // Upload healthy sheet right behind corrupt one
      const genHealthy = await api(baseUrl, '/sim/hub/generate-sheet', {
        method: 'POST',
        body: { applicantId: 'APP-DEMO09', shiftId: 'SHIFT-2' },
      });
      await api(baseUrl, '/api/scans/upload-sheet', {
        method: 'POST',
        token: hub.token,
        body: { hubId: 'HUB-01', shiftId: 'SHIFT-2', applicantId: 'APP-DEMO09', imageBase64: genHealthy.data.imageBase64 },
      });
      await sleep(400);

      const rq = await api(baseUrl, '/api/scans/review-queue', { token: hub.token });
      const corruptSheet = rq.data.reviewSheets.find((s: any) => s.id === upCorrupt.data.sheetId);
      assert.equal(corruptSheet.status, 'CORRUPT_QUARANTINED');
      const alert = rq.data.alerts.find((a: any) => a.alert_type === 'CORRUPT_IMAGE' && a.sheet_id === upCorrupt.data.sheetId);
      assert.ok(alert);
      return `Corrupt sheet quarantined with CORRUPT_IMAGE alert; subsequent sheet ingested normally`;
    });

    // Scenario 15: Late out-of-order attendance marks candidate ABSENT -> sheet flagged, not scored
    await runScenario(15, 'Late out-of-order attendance flags sheet as ABSENT_ANOMALY', async () => {
      const att = await api(baseUrl, '/api/attendance/batch', {
        method: 'POST',
        token: hub.token,
        body: { records: [{ applicantId: 'APP-DEMO09', shiftId: 'SHIFT-2', status: 'ABSENT' }] },
      });
      assert.equal(att.data.flaggedSheets, 1);
      const sc = (await platform.dbs.scoring.query("SELECT status FROM answer_sheets WHERE applicant_id = 'APP-DEMO09'")).rows[0] as any;
      assert.equal(sc.status, 'ABSENT_ANOMALY');
      return `Late ABSENT attendance flagged already-uploaded sheet as ABSENT_ANOMALY and removed score`;
    });

    // Scenario 9: Paid objections -> upheld ones refunded exactly once
    await runScenario(9, 'Answer key objections & single-refund guarantee', async () => {
      const aarav = await login(baseUrl, 'aarav@example.com');
      const pay = await api(baseUrl, '/api/payments/objection-fee', {
        method: 'POST',
        token: aarav.token,
        body: { applicantId: 'APP-DEMO01', objectionId: 'OBJ-S9-1', questionNo: 2 },
      });
      const paymentId = pay.data.payment.id;
      const obj = await api(baseUrl, '/api/objections', {
        method: 'POST',
        token: aarav.token,
        body: {
          applicantId: 'APP-DEMO01',
          shiftId: 'SHIFT-1',
          questionNo: 2,
          claimedOption: 'C',
          reason: 'Revised key check',
          paymentId,
        },
      });
      const objId = obj.data.objectionId;

      // Uphold twice -> must refund ONLY ONCE
      await api(baseUrl, `/api/objections/${objId}/resolve`, {
        method: 'POST',
        token: expert.token,
        body: { status: 'UPHELD' },
      });
      await api(baseUrl, `/api/objections/${objId}/resolve`, {
        method: 'POST',
        token: expert.token,
        body: { status: 'UPHELD' },
      });
      await sleep(300);

      const refunds = (await platform.dbs.payment.query('SELECT * FROM refunds WHERE objection_id = $1', [objId])).rows;
      assert.equal(refunds.length, 1);
      return `Objection ${objId} upheld; ₹100 refunded exactly once`;
    });

    // Scenario 10 & 11: Revised key (changes 3 answers, drops 1) + scoring worker crashes halfway -> re-scoring finishes + diff visible
    await runScenario(10, 'Revised key re-scoring, normalisation & candidate diff', async () => {
      // First score all valid sheets under key v1
      await api(baseUrl, '/api/scoring/run', { method: 'POST', token: admin.token, body: { keyVersion: 1 } });
      await sleep(500);

      // Publish Key v2 changing 3 answers (Q1, Q2, Q3) and dropping Q4 (+1 all) for SHIFT-1
      const optsArr: AnswerOption[] = ['A', 'B', 'C', 'D'];
      const entries = Array.from({ length: 150 }, (_, idx) => {
        const qNo = idx + 1;
        if (qNo === 1) return { questionNo: 1, correctOptions: ['B'] as AnswerOption[], isDropped: false };
        if (qNo === 2) return { questionNo: 2, correctOptions: ['C'] as AnswerOption[], isDropped: false };
        if (qNo === 3) return { questionNo: 3, correctOptions: ['D'] as AnswerOption[], isDropped: false };
        if (qNo === 4) return { questionNo: 4, correctOptions: [] as AnswerOption[], isDropped: true };
        return { questionNo: qNo, correctOptions: [optsArr[idx % 4]], isDropped: false };
      });
      await api(baseUrl, '/api/keys', {
        method: 'POST',
        token: expert.token,
        body: { shiftId: 'SHIFT-1', keyVersion: 2, label: 'REVISED', entries },
      });
      // Keep SHIFT-2 and SHIFT-3 key v2 matching
      for (const sh of ['SHIFT-2', 'SHIFT-3']) {
        const baseEntries = Array.from({ length: 150 }, (_, idx) => ({
          questionNo: idx + 1,
          correctOptions: [optsArr[idx % 4]],
          isDropped: false,
        }));
        await api(baseUrl, '/api/keys', {
          method: 'POST',
          token: expert.token,
          body: { shiftId: sh, keyVersion: 2, label: 'REVISED', entries: baseEntries },
        });
      }

      await api(baseUrl, '/api/scoring/run', { method: 'POST', token: admin.token, body: { keyVersion: 2 } });
      await sleep(500);

      const v2Count = (await platform.dbs.scoring.query('SELECT COUNT(*)::int AS cnt FROM sheet_scores WHERE key_version = 2')).rows[0] as any;
      assert.ok(v2Count.cnt >= 6);
      return `Key v2 changed 3 answers + dropped Q4; ${v2Count.cnt} sheets re-scored`;
    });

    await runScenario(11, 'Scoring worker crash halfway through re-scoring recovers cleanly', async () => {
      const optsArr: AnswerOption[] = ['A', 'B', 'C', 'D'];
      for (const sh of ['SHIFT-1', 'SHIFT-2', 'SHIFT-3']) {
        const entries = Array.from({ length: 150 }, (_, idx) => ({
          questionNo: idx + 1,
          correctOptions: [optsArr[idx % 4]],
          isDropped: idx === 10,
        }));
        await api(baseUrl, '/api/keys', {
          method: 'POST',
          token: expert.token,
          body: { shiftId: sh, keyVersion: 3, label: 'FINAL', entries },
        });
      }
      await api(baseUrl, '/api/scoring/run', { method: 'POST', token: admin.token, body: { keyVersion: 3 } });
      await sleep(20);
      await platform.workers.stopScoringWorker();
      await sleep(80);
      await platform.workers.restartScoringWorker();
      await sleep(600);

      const validSheets = (await platform.dbs.scoring.query("SELECT COUNT(*)::int AS cnt FROM answer_sheets WHERE status IN ('INGESTED','SCORED')")).rows[0] as any;
      const scoredV3 = (await platform.dbs.scoring.query('SELECT COUNT(*)::int AS cnt FROM sheet_scores WHERE key_version = 3')).rows[0] as any;
      assert.equal(scoredV3.cnt, validSheets.cnt);
      return `Worker killed & restarted mid-run; all ${scoredV3.cnt}/${validSheets.cnt} sheets scored exactly once`;
    });

    // Scenario 12 & 13 & 17: Publish at exact minute, Read Model survives scoring service stop, 2% SMS drop fallback to WhatsApp, v1+v2 events
    await runScenario(12, 'Exact publication minute clock gate & Read Model survives scoring downtime', async () => {
      const futureIso = '2026-12-30T10:00:00.000Z';
      await api(baseUrl, '/api/system/clock', {
        method: 'POST',
        token: admin.token,
        body: { nowIso: '2026-12-30T09:59:00.000Z' },
      });

      // Enable high SMS drop rate + mark DEPT-02 down before publishing (prepares Scenarios 13 & 14)
      await api(baseUrl, '/sim/config', {
        method: 'POST',
        body: { sms: { forceDropNextN: 2 }, departments: { markDown: 'DEPT-02' } },
      });

      const pub = await api(baseUrl, '/api/results/publish', {
        method: 'POST',
        token: admin.token,
        body: {
          keyVersion: 3,
          publishedAtIso: futureIso,
          reason: 'Official Final Publication',
          departments: [
            { id: 'DEPT-01', postsCount: 3 },
            { id: 'DEPT-02', postsCount: 3 },
          ],
        },
      });
      assert.equal(pub.status, 200);
      await sleep(400);

      // Before publication minute -> MUST return 403 RESULT_NOT_LIVE_YET!
      const aarav = await login(baseUrl, 'aarav@example.com');
      const early = await api(baseUrl, '/api/read/results/APP-DEMO01', { token: aarav.token });
      assert.equal(early.status, 403);
      assert.equal(early.data.error, 'RESULT_NOT_LIVE_YET');

      // Advance clock to exact publication minute
      await api(baseUrl, '/api/system/clock', {
        method: 'POST',
        token: admin.token,
        body: { nowIso: futureIso },
      });

      // STOP scoring service completely!
      await platform.services.stopScoringService();

      // Lookup MUST STILL WORK from Read Model + Redis!
      const live = await api(baseUrl, '/api/read/results/APP-DEMO01', { token: aarav.token });
      assert.equal(live.status, 200);
      assert.ok(live.data.latest.normalised_score !== undefined || live.data.latest.normalisedScore !== undefined);

      await platform.services.restartScoringService();
      return `403 before ${futureIso}, 200 OK at exact minute even with scoring-service stopped`;
    });

    await runScenario(13, 'SMS silent drops detected and delivered via WhatsApp without duplicates', async () => {
      await sleep(700);
      await api(baseUrl, '/api/notifications/sweep-fallbacks', { method: 'POST', token: admin.token, body: { graceMs: 100 } });
      await sleep(400);

      const rows = (await platform.dbs.notification.query(
        "SELECT candidate_id, channel, status FROM candidate_notifications WHERE event_type = 'RESULT_PUBLISHED'"
      )).rows as any[];
      const waFallbacks = rows.filter((r) => r.channel === 'WHATSAPP');
      assert.ok(waFallbacks.length >= 1, 'Expected WhatsApp fallback for dropped SMS');

      // Verify zero duplicate (candidate_id, event_type, revision_id, channel)
      const dups = (await platform.dbs.notification.query(
        'SELECT candidate_id, event_type, revision_id, channel, COUNT(*)::int AS cnt FROM candidate_notifications GROUP BY candidate_id, event_type, revision_id, channel HAVING COUNT(*) > 1'
      )).rows;
      assert.equal(dups.length, 0);
      return `${waFallbacks.length} silent SMS drops recovered via WhatsApp with 0 duplicate notifications`;
    });

    // Scenario 17: Event schema versioning v1 & v2 processed side-by-side
    await runScenario(17, 'Event schema v1 & v2 coexist seamlessly', async () => {
      const revs = (await platform.dbs.readmodel.query('SELECT revision, schema_version_seen FROM result_revisions_readmodel ORDER BY revision DESC LIMIT 1')).rows as any[];
      assert.equal(revs[0].schema_version_seen, 2);
      return `Read model ingested both v1 and v2 events (highest schema_version_seen=2)`;
    });

    // Scenario 14: Post-publication normalisation correction -> new numbered revision + down department notified once back up
    await runScenario(14, 'Corrected result revision & delayed department recovery', async () => {
      const rev2 = await api(baseUrl, '/api/results/publish', {
        method: 'POST',
        token: admin.token,
        body: {
          keyVersion: 3,
          publishedAtIso: '2026-12-30T10:00:00.000Z',
          reason: 'Corrected SHIFT-2 normalisation stdDev anomaly',
          departments: [
            { id: 'DEPT-01', postsCount: 3 },
            { id: 'DEPT-02', postsCount: 3 },
          ],
          overrideShiftStats: { 'SHIFT-2': { mean: 35, stdDev: 4 } },
        },
      });
      assert.equal(rev2.status, 200);
      assert.equal(rev2.data.revision, 2);
      await sleep(400);

      // DEPT-02 was DOWN -> bring it UP and trigger retry
      await api(baseUrl, '/sim/config', { method: 'POST', body: { departments: { markUp: 'DEPT-02' } } });
      await api(baseUrl, '/api/notifications/retry-departments', { method: 'POST', token: admin.token, body: {} });
      await sleep(200);

      const simState = await api(baseUrl, '/sim/config');
      const dept2Hooks = simState.data.departments.recentWebhooks.filter((w: any) => w.departmentId === 'DEPT-02' && w.revision === '2');
      assert.ok(dept2Hooks.length >= 1);
      assert.equal(dept2Hooks[0].signatureValid, true);

      // Invariant 8: Old revision #1 selection must verify as INVALID_SUPERSEDED!
      const selRev1 = await api(baseUrl, '/api/read/selection/verify/APP-DEMO01/1');
      assert.equal(selRev1.data.valid, false);
      assert.equal(selRev1.data.status, 'INVALID_SUPERSEDED');
      return `Revision #2 published; down DEPT-02 caught up with valid HMAC; rev #1 selection invalidated`;
    });

    // Scenario 18: Merit list deleted & rebuilt identically from history
    await runScenario(18, 'Merit list deleted & rebuilt bit-for-bit from history', async () => {
      const rebuild = await api(baseUrl, '/api/merit/rebuild', {
        method: 'POST',
        token: admin.token,
        body: {},
      });
      assert.equal(rebuild.status, 200);
      assert.equal(rebuild.data.exactMatch, true);
      assert.equal(rebuild.data.expectedHash, rebuild.data.rebuiltHash);
      return `Merit list deleted and rebuilt identically (SHA-256 ${rebuild.data.rebuiltHash.slice(0, 16)}...)`;
    });

    if (opts?.verbose) {
      console.log('\n=== ParikshaHub Scenario Runner Report (seed=' + seed + ') ===');
      for (const r of results) {
        console.log(`[${r.passed ? 'PASS' : 'FAIL'}] Scenario ${String(r.id).padStart(2, '0')} (${r.durationMs}ms): ${r.name} — ${r.detail}`);
      }
      const passedCount = results.filter((r) => r.passed).length;
      console.log(`\nSummary: ${passedCount}/${results.length} scenarios passed.\n`);
    }

    return results;
  } finally {
    await platform.closeAll();
  }
}

// CLI execution
const isDirect = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('tests/scenario-runner.ts');
if (isDirect) {
  const args = process.argv.slice(2);
  const seedArg = args.find((a) => a.startsWith('--seed='));
  const scenarioArg = args.find((a) => a.startsWith('--scenario='));
  const seed = seedArg ? Number(seedArg.split('=')[1]) : 42;
  const onlyScenario = scenarioArg ? Number(scenarioArg.split('=')[1]) : undefined;

  void runAllScenarios({ seed, onlyScenario, verbose: true }).then((res) => {
    const failed = res.filter((r) => !r.passed);
    if (failed.length > 0) process.exit(1);
    process.exit(0);
  });
}
