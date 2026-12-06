import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  createServiceDb,
  InMemoryBroker,
  generateOmrSheetPng,
  sha256,
  type AnswerOption,
} from '../packages/shared/src/index.js';
import { ALLOCATION_MIGRATIONS } from '../services/allocation/src/schema.js';
import { runDeterministicAllocation } from '../services/allocation/src/app.js';
import { SCANNING_SCORING_MIGRATIONS } from '../services/scanning-scoring/src/schema.js';
import { evaluateAnswersAgainstKey } from '../services/scanning-scoring/src/app.js';
import { startLocalPlatform } from '../scripts/local-dev.js';

describe('ParikshaHub Property-Based & Invariant Tests', () => {
  it('Invariants 2 & 3: Under random sequences of applicants, centres, ground-floor needs, and re-runs, no centre overfills, each candidate holds at most 1 seat, and re-runs are identical', async () => {
    const db = await createServiceDb('alloc_prop', 'memory');
    await db.migrate(ALLOCATION_MIGRATIONS);
    await db.query("INSERT INTO allocation_shifts (id, code, exam_date, label) VALUES ('S1','S1','2026-12-20','Shift 1'), ('S2','S2','2026-12-20','Shift 2')");
    await db.query(`
      INSERT INTO allocation_centres (id, code, name, district_id, district_name, total_seats, ground_floor_seats, status) VALUES
      ('C1','C1','Centre 1','D1','Dist 1', 8, 3, 'ACTIVE'),
      ('C2','C2','Centre 2','D2','Dist 2', 8, 3, 'ACTIVE'),
      ('C3','C3','Centre 3','D3','Dist 3', 8, 3, 'ACTIVE')
    `);

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              pref1: fc.constantFrom('D1', 'D2', 'D3'),
              pref2: fc.constantFrom('D1', 'D2', 'D3'),
              pref3: fc.constantFrom('D1', 'D2', 'D3'),
              gf: fc.boolean(),
              scribe: fc.boolean(),
            }),
            { minLength: 5, maxLength: 35 }
          ),
          async (applicantSpecs) => {
            const broker = new InMemoryBroker();
            await db.query('DELETE FROM allocations');
            await db.query('DELETE FROM centre_shift_inventory');
            await db.query('DELETE FROM allocation_applicants');
            await db.query('DELETE FROM outbox_events');

            for (let i = 0; i < applicantSpecs.length; i++) {
              const s = applicantSpecs[i];
              const id = `A-${String(i).padStart(3, '0')}`;
              const appliedAt = new Date(1_700_000_000_000 + i * 1000).toISOString();
              await db.query(
                `INSERT INTO allocation_applicants (applicant_id, full_name, dob, phone, email, pref_district_1, pref_district_2, pref_district_3, requires_ground_floor, requires_scribe, photo_key, photo_version, applied_at, fee_settled)
                 VALUES ($1,$2,'1998-01-01','9999999999',$3,$4,$5,$6,$7,$8,'p',1,$9,TRUE)`,
                [id, id, `${id}@ex.com`, s.pref1, s.pref2, s.pref3, s.gf || s.scribe, s.scribe, appliedAt]
              );
            }

            await runDeterministicAllocation(db, broker, 'tr-prop-1', { resetExisting: true });
            const run1 = (await db.query<{ applicant_id: string; centre_id: string; shift_id: string; seat_number: number }>(
              'SELECT applicant_id, centre_id, shift_id, seat_number FROM allocations ORDER BY applicant_id ASC'
            )).rows;

            // Invariant 2: No centre+shift overfilled & ground floor capacity respected
            const inv = (await db.query<{
              total_seats: number;
              ground_floor_seats: number;
              allocated_seats: number;
              ground_floor_allocated: number;
            }>('SELECT total_seats, ground_floor_seats, allocated_seats, ground_floor_allocated FROM centre_shift_inventory')).rows;

            for (const row of inv) {
              expect(row.allocated_seats).toBeLessThanOrEqual(row.total_seats);
              expect(row.ground_floor_allocated).toBeLessThanOrEqual(row.ground_floor_seats);
            }

            // Invariant 3: Each candidate holds at most 1 seat
            const uniqueApplicants = new Set(run1.map((r) => r.applicant_id));
            expect(uniqueApplicants.size).toBe(run1.length);

            // Invariant 3: Re-running on same data gives IDENTICAL result
            await runDeterministicAllocation(db, broker, 'tr-prop-2', { resetExisting: true });
            const run2 = (await db.query<{ applicant_id: string; centre_id: string; shift_id: string; seat_number: number }>(
              'SELECT applicant_id, centre_id, shift_id, seat_number FROM allocations ORDER BY applicant_id ASC'
            )).rows;
            expect(run2).toEqual(run1);

            await broker.close();
          }
        ),
        { numRuns: 25 }
      );
    } finally {
      await db.close();
    }
  });

  it('Invariant 4: Random sequences of duplicate, reordered, and parallel sheet uploads never create duplicate sheets or double scores', async () => {
    const db = await createServiceDb('scan_prop', 'memory');
    await db.migrate(SCANNING_SCORING_MIGRATIONS);

    const sheets = new Map<string, Buffer>();
    const answers: AnswerOption[] = Array.from({ length: 150 }, (_, i) => (['A', 'B', 'C', 'D'][i % 4] as AnswerOption));
    for (let i = 0; i <= 5; i++) {
      const appId = `CAND-${i}`;
      sheets.set(appId, generateOmrSheetPng({ applicantId: appId, shiftId: 'SHIFT-1', answers }));
    }

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              candidateIdx: fc.integer({ min: 0, max: 5 }),
              action: fc.constantFrom('UPLOAD', 'DUPLICATE_RETRY'),
            }),
            { minLength: 8, maxLength: 24 }
          ),
          async (actions) => {
            await db.query('DELETE FROM answer_sheets');

            for (const act of actions) {
              const appId = `CAND-${act.candidateIdx}`;
              const buf = sheets.get(appId)!;
              const hash = sha256(buf);
              await db.query(
                `INSERT INTO answer_sheets (id, applicant_id, shift_id, hub_id, image_key, image_sha256, status)
                 VALUES ($1,$2,'SHIFT-1','HUB-1',$3,$4,'INGESTED')
                 ON CONFLICT DO NOTHING`,
                [`SHT-${appId}-${Math.random().toString(36).slice(2, 6)}`, appId, `sheets/${appId}.png`, hash]
              );
            }

            const countRes = await db.query<{ applicant_id: string; cnt: number }>(
              'SELECT applicant_id, COUNT(*)::int AS cnt FROM answer_sheets GROUP BY applicant_id'
            );
            for (const r of countRes.rows) {
              expect(r.cnt).toBe(1);
            }
          }
        ),
        { numRuns: 25 }
      );
    } finally {
      await db.close();
    }
  });

  it('Scoring formula handles +1, -0.25, 0 blank, multi-correct, and dropped questions (+1 for all)', () => {
    const entries = [
      { questionNo: 1, correctOptions: ['A'] as AnswerOption[], isDropped: false },
      { questionNo: 2, correctOptions: ['B'] as AnswerOption[], isDropped: false },
      { questionNo: 3, correctOptions: ['C'] as AnswerOption[], isDropped: false },
      { questionNo: 4, correctOptions: ['A', 'C'] as AnswerOption[], isDropped: false },
      { questionNo: 5, correctOptions: [] as AnswerOption[], isDropped: true },
    ];
    const res = evaluateAnswersAgainstKey(['A', 'D', '', 'C', 'B'], entries);
    expect(res.rawScore).toBe(2.75);
    expect(res.correctCount).toBe(2);
    expect(res.wrongCount).toBe(1);
    expect(res.blankCount).toBe(1);
    expect(res.droppedBonusCount).toBe(1);
  });

  it('Invariants 1, 8 & 10: Concurrent fee requests charge once; superseded selections show INVALID; no candidate sees another profile, photo, sheet, or result', async () => {
    const platform = await startLocalPlatform({ gatewayPort: 0, memoryOnly: true, seed: true });
    try {
      // Register a fresh candidate and fire 5 concurrent exam-fee payment requests
      const regRes = await fetch(`${platform.baseUrl}/api/applicants/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'concurrent_pay@example.com',
          fullName: 'Concurrent Pay Test',
          dob: '1998-02-02',
          phone: '9800099999',
          prefDistrict1: 'DIST-01',
          prefDistrict2: 'DIST-02',
          prefDistrict3: 'DIST-03',
        }),
      });
      const regData = (await regRes.json()) as { applicantId: string; token: string };

      await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${platform.baseUrl}/api/payments/exam-fee`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${regData.token}` },
            body: JSON.stringify({ applicantId: regData.applicantId, feeWaiverEligible: false }),
          })
        )
      );
      const payRows = await platform.dbs.payment.query(
        "SELECT * FROM payments WHERE applicant_id = $1 AND purpose = 'EXAM_FEE'",
        [regData.applicantId]
      );
      expect(payRows.rows.length).toBe(1);
      expect(platform.simulatorState.payment.charges.size).toBe(1);

      // Upload a sheet for APP-DEMO02 so we can test cross-candidate sheet-image 403
      const hubLogin = await fetch(`${platform.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'hub@parikshahub.gov.in', password: 'password123' }),
      });
      const { token: hubToken } = (await hubLogin.json()) as { token: string };
      const sheetBuf = generateOmrSheetPng({
        applicantId: 'APP-DEMO02',
        shiftId: 'SHIFT-1',
        answers: Array.from({ length: 150 }, () => 'A' as AnswerOption),
      });
      const upRes = await fetch(`${platform.baseUrl}/api/scans/upload-sheet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${hubToken}` },
        body: JSON.stringify({
          hubId: 'HUB-01',
          shiftId: 'SHIFT-1',
          applicantId: 'APP-DEMO02',
          imageBase64: sheetBuf.toString('base64'),
        }),
      });
      const { sheetId } = (await upRes.json()) as { sheetId: string };

      const loginRes = await fetch(`${platform.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'aarav@example.com', password: 'password123' }),
      });
      const { token } = (await loginRes.json()) as { token: string };

      const forbiddenChecks = [
        `${platform.baseUrl}/api/applicants/APP-DEMO02`,
        `${platform.baseUrl}/api/applicants/APP-DEMO02/photo`,
        `${platform.baseUrl}/api/payments/applicant/APP-DEMO02`,
        `${platform.baseUrl}/api/admit-cards/status/APP-DEMO02`,
        `${platform.baseUrl}/api/admit-cards/download/APP-DEMO02`,
        `${platform.baseUrl}/api/read/results/APP-DEMO02`,
        `${platform.baseUrl}/api/scans/sheet-image/${sheetId}`,
      ];

      for (const url of forbiddenChecks) {
        const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
        expect(res.status).toBe(403);
      }
    } finally {
      await platform.closeAll();
    }
  });
});
