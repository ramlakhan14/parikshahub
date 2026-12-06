import {
  type DbClient,
  type BrokerAdapter,
  type CacheAdapter,
  type ObjectStoreAdapter,
  hashPassword,
  generateOmrSheetPng,
  type AnswerOption,
  type QuestionKeyEntry,
} from '../packages/shared/src/index.js';

export interface SeededDemoUsers {
  boardAdmin: { email: string; password: string };
  subjectExpert: { email: string; password: string };
  hubOperator: { email: string; password: string };
  department: { email: string; password: string; departmentId: string };
  applicants: Array<{ email: string; password: string; applicantId: string; name: string }>;
}

export async function seedDemoData(opts: {
  baseUrl?: string;
  examDb?: DbClient;
  paymentDb?: DbClient;
  allocationDb?: DbClient;
  scoringDb?: DbClient;
  notificationDb?: DbClient;
  storage?: ObjectStoreAdapter;
  simulatorsUrl?: string;
}): Promise<SeededDemoUsers> {
  const simulatorsUrl = opts.simulatorsUrl || process.env.SIMULATORS_URL || 'http://localhost:4006';
  const baseUrl = opts.baseUrl || process.env.PUBLIC_API_URL || 'http://localhost:3000';

  if (opts.examDb) {
    const existing = await opts.examDb.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM users');
    if (existing.rows[0]?.count > 0) {
      return {
        boardAdmin: { email: 'admin@parikshahub.gov.in', password: 'password123' },
        subjectExpert: { email: 'expert@parikshahub.gov.in', password: 'password123' },
        hubOperator: { email: 'hub@parikshahub.gov.in', password: 'password123' },
        department: { email: 'dept@parikshahub.gov.in', password: 'password123', departmentId: 'DEPT-01' },
        applicants: [
          { email: 'aarav@example.com', password: 'password123', applicantId: 'APP-DEMO01', name: 'Aarav Sharma' },
          { email: 'diya@example.com', password: 'password123', applicantId: 'APP-DEMO02', name: 'Diya Nair' },
          { email: 'kabir@example.com', password: 'password123', applicantId: 'APP-DEMO03', name: 'Kabir Verma' },
        ],
      };
    }

    const passHash = await hashPassword('password123');
    const staff = [
      { id: 'USR-ADMIN', email: 'admin@parikshahub.gov.in', role: 'BOARD_ADMIN', name: 'Board Chairman', dept: null, hub: null },
      { id: 'USR-EXPERT', email: 'expert@parikshahub.gov.in', role: 'SUBJECT_EXPERT', name: 'Chief Subject Expert', dept: null, hub: null },
      { id: 'USR-HUB', email: 'hub@parikshahub.gov.in', role: 'HUB_OPERATOR', name: 'District Hub Operator', dept: null, hub: 'HUB-01' },
      { id: 'USR-DEPT1', email: 'dept@parikshahub.gov.in', role: 'DEPARTMENT', name: 'Revenue Dept Nodal Officer', dept: 'DEPT-01', hub: null },
    ];
    for (const u of staff) {
      await opts.examDb.query(
        `INSERT INTO users (id, email, password_hash, role, name, department_id, hub_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING`,
        [u.id, u.email, passHash, u.role, u.name, u.dept, u.hub]
      );
    }

    const districts = [
      { id: 'DIST-01', name: 'Saptagiri Central' },
      { id: 'DIST-02', name: 'Nandigram East' },
      { id: 'DIST-03', name: 'Kaveri West' },
      { id: 'DIST-04', name: 'Vindhya North' },
      { id: 'DIST-05', name: 'Godavari South' },
    ];
    for (const d of districts) {
      await opts.examDb.query('INSERT INTO districts (id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [d.id, d.name]);
    }

    const shifts = [
      { id: 'SHIFT-1', code: 'S1', examDate: '2026-12-20', label: 'Day 1 Morning (09:30 - 12:00)' },
      { id: 'SHIFT-2', code: 'S2', examDate: '2026-12-20', label: 'Day 1 Afternoon (14:30 - 17:00)' },
      { id: 'SHIFT-3', code: 'S3', examDate: '2026-12-21', label: 'Day 2 Morning (09:30 - 12:00)' },
    ];
    for (const s of shifts) {
      await opts.examDb.query(
        'INSERT INTO shifts (id, code, exam_date, label) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
        [s.id, s.code, s.examDate, s.label]
      );
      if (opts.allocationDb) {
        await opts.allocationDb.query(
          'INSERT INTO allocation_shifts (id, code, exam_date, label) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
          [s.id, s.code, s.examDate, s.label]
        );
      }
    }

    const centres = [
      { id: 'CTR-01', code: 'C001', name: 'Govt Polytechnic Saptagiri', districtId: 'DIST-01', districtName: 'Saptagiri Central', totalSeats: 10, groundFloorSeats: 3 },
      { id: 'CTR-02', code: 'C002', name: 'Model High School Central', districtId: 'DIST-01', districtName: 'Saptagiri Central', totalSeats: 10, groundFloorSeats: 3 },
      { id: 'CTR-03', code: 'C003', name: 'Nandigram Engineering College', districtId: 'DIST-02', districtName: 'Nandigram East', totalSeats: 12, groundFloorSeats: 4 },
      { id: 'CTR-04', code: 'C004', name: 'Kaveri Degree College', districtId: 'DIST-03', districtName: 'Kaveri West', totalSeats: 12, groundFloorSeats: 4 },
      { id: 'CTR-05', code: 'C005', name: 'Vindhya Science Institute', districtId: 'DIST-04', districtName: 'Vindhya North', totalSeats: 12, groundFloorSeats: 4 },
    ];
    for (const c of centres) {
      await opts.examDb.query(
        `INSERT INTO centres (id, code, name, district_id, district_name, total_seats, ground_floor_seats, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE') ON CONFLICT (id) DO NOTHING`,
        [c.id, c.code, c.name, c.districtId, c.districtName, c.totalSeats, c.groundFloorSeats]
      );
      if (opts.allocationDb) {
        await opts.allocationDb.query(
          `INSERT INTO allocation_centres (id, code, name, district_id, district_name, total_seats, ground_floor_seats, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE') ON CONFLICT (id) DO NOTHING`,
          [c.id, c.code, c.name, c.districtId, c.districtName, c.totalSeats, c.groundFloorSeats]
        );
      }
    }

    const departments = [
      { id: 'DEPT-01', code: 'REV', name: 'Department of Revenue', postsCount: 4, webhookUrl: `${simulatorsUrl}/sim/departments/DEPT-01/webhook`, secret: 'parikshahub-webhook-hmac-secret' },
      { id: 'DEPT-02', code: 'EDU', name: 'Department of School Education', postsCount: 4, webhookUrl: `${simulatorsUrl}/sim/departments/DEPT-02/webhook`, secret: 'parikshahub-webhook-hmac-secret' },
      { id: 'DEPT-03', code: 'HLT', name: 'Department of Public Health', postsCount: 4, webhookUrl: `${simulatorsUrl}/sim/departments/DEPT-03/webhook`, secret: 'parikshahub-webhook-hmac-secret' },
    ];
    for (const d of departments) {
      await opts.examDb.query(
        `INSERT INTO departments (id, code, name, posts_count, webhook_url, webhook_secret)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
        [d.id, d.code, d.name, d.postsCount, d.webhookUrl, d.secret]
      );
      if (opts.notificationDb) {
        await opts.notificationDb.query(
          `INSERT INTO notification_departments (department_id, code, name, webhook_url, webhook_secret)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (department_id) DO NOTHING`,
          [d.id, d.code, d.name, d.webhookUrl, d.secret]
        );
      }
    }

    // Seed 12 demo applicants (including PwD / scribe / fee-waiver candidates)
    const demoCandidates = [
      { id: 'APP-DEMO01', name: 'Aarav Sharma', email: 'aarav@example.com', dob: '1997-04-12', phone: '9800000001', p1: 'DIST-01', p2: 'DIST-02', p3: 'DIST-03', gf: false, scribe: false, waiver: false, minsAgo: 120 },
      { id: 'APP-DEMO02', name: 'Diya Nair', email: 'diya@example.com', dob: '1998-08-21', phone: '9800000002', p1: 'DIST-01', p2: 'DIST-03', p3: 'DIST-02', gf: true, scribe: true, waiver: true, minsAgo: 110 },
      { id: 'APP-DEMO03', name: 'Kabir Verma', email: 'kabir@example.com', dob: '1996-01-15', phone: '9800000003', p1: 'DIST-02', p2: 'DIST-01', p3: 'DIST-04', gf: false, scribe: false, waiver: false, minsAgo: 100 },
      { id: 'APP-DEMO04', name: 'Meera Iyer', email: 'meera@example.com', dob: '1999-11-03', phone: '9800000004', p1: 'DIST-01', p2: 'DIST-02', p3: 'DIST-03', gf: true, scribe: false, waiver: false, minsAgo: 90 },
      { id: 'APP-DEMO05', name: 'Rohan Das', email: 'rohan@example.com', dob: '1997-07-09', phone: '9800000005', p1: 'DIST-03', p2: 'DIST-01', p3: 'DIST-02', gf: false, scribe: false, waiver: false, minsAgo: 80 },
      { id: 'APP-DEMO06', name: 'Ananya Rao', email: 'ananya@example.com', dob: '1998-02-28', phone: '9800000006', p1: 'DIST-02', p2: 'DIST-03', p3: 'DIST-01', gf: false, scribe: false, waiver: true, minsAgo: 70 },
      { id: 'APP-DEMO07', name: 'Vikram Singh', email: 'vikram@example.com', dob: '1995-12-19', phone: '9800000007', p1: 'DIST-04', p2: 'DIST-01', p3: 'DIST-02', gf: false, scribe: false, waiver: false, minsAgo: 60 },
      { id: 'APP-DEMO08', name: 'Priya Menon', email: 'priya@example.com', dob: '1998-05-14', phone: '9800000008', p1: 'DIST-01', p2: 'DIST-04', p3: 'DIST-03', gf: false, scribe: false, waiver: false, minsAgo: 50 },
      { id: 'APP-DEMO09', name: 'Siddharth Joshi', email: 'sid@example.com', dob: '1997-09-30', phone: '9800000009', p1: 'DIST-02', p2: 'DIST-04', p3: 'DIST-01', gf: false, scribe: false, waiver: false, minsAgo: 40 },
      { id: 'APP-DEMO10', name: 'Neha Kulkarni', email: 'neha@example.com', dob: '1999-03-17', phone: '9800000010', p1: 'DIST-03', p2: 'DIST-02', p3: 'DIST-01', gf: true, scribe: false, waiver: true, minsAgo: 30 },
    ];

    for (const c of demoCandidates) {
      const uid = `USR-${c.id}`;
      const appliedAt = new Date(Date.now() - c.minsAgo * 60_000).toISOString();
      const photoKey = `photos/${c.id}-v1.png`;
      if (opts.storage) {
        await opts.storage.putObject(photoKey, Buffer.from(`SYNTHETIC-PHOTO-${c.id}-v1`, 'utf8'), 'image/png');
      }
      await opts.examDb.query(
        `INSERT INTO users (id, email, password_hash, role, name, applicant_id)
         VALUES ($1,$2,$3,'APPLICANT',$4,$5) ON CONFLICT (email) DO NOTHING`,
        [uid, c.email, passHash, c.name, c.id]
      );
      await opts.examDb.query(
        `INSERT INTO applicants (id, user_id, full_name, dob, phone, email, pref_district_1, pref_district_2, pref_district_3, requires_ground_floor, requires_scribe, fee_waiver_eligible, photo_key, photo_version, applied_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14) ON CONFLICT (id) DO NOTHING`,
        [c.id, uid, c.name, c.dob, c.phone, c.email, c.p1, c.p2, c.p3, c.gf, c.scribe, c.waiver, photoKey, appliedAt]
      );
      if (opts.allocationDb) {
        await opts.allocationDb.query(
          `INSERT INTO allocation_applicants (applicant_id, full_name, dob, phone, email, pref_district_1, pref_district_2, pref_district_3, requires_ground_floor, requires_scribe, photo_key, photo_version, applied_at, fee_settled)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,TRUE) ON CONFLICT (applicant_id) DO NOTHING`,
          [c.id, c.name, c.dob, c.phone, c.email, c.p1, c.p2, c.p3, c.gf, c.scribe, photoKey, appliedAt]
        );
      }
      if (opts.paymentDb) {
        await opts.paymentDb.query(
          `INSERT INTO payments (id, applicant_id, purpose, reference_id, amount_inr, status, gateway_txn_id, idempotency_key)
           VALUES ($1,$2,'EXAM_FEE','EXAM',$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [
            `PAY-${c.id}`,
            c.id,
            c.waiver ? 0 : 500,
            c.waiver ? 'WAIVED' : 'PAID',
            c.waiver ? null : `GW-SEED-${c.id}`,
            `${c.id}:EXAM_FEE:EXAM`,
          ]
        );
      }
      if (opts.scoringDb) {
        await opts.scoringDb.query(
          `INSERT INTO scoring_applicants_meta (applicant_id, full_name, dob) VALUES ($1,$2,$3) ON CONFLICT (applicant_id) DO NOTHING`,
          [c.id, c.name, c.dob]
        );
      }
      if (opts.notificationDb) {
        await opts.notificationDb.query(
          `INSERT INTO notification_recipients (applicant_id, full_name, phone, email) VALUES ($1,$2,$3,$4) ON CONFLICT (applicant_id) DO NOTHING`,
          [c.id, c.name, c.phone, c.email]
        );
      }
    }

    // Seed Provisional Answer Key v1 for all 3 shifts (150 questions)
    if (opts.scoringDb) {
      const options: AnswerOption[] = ['A', 'B', 'C', 'D'];
      for (const s of shifts) {
        const entries: QuestionKeyEntry[] = Array.from({ length: 150 }, (_, idx) => ({
          questionNo: idx + 1,
          correctOptions: [options[idx % 4]],
          isDropped: false,
        }));
        await opts.scoringDb.query(
          `INSERT INTO answer_keys (id, shift_id, key_version, label, entries)
           VALUES ($1,$2,1,'PROVISIONAL',$3::jsonb) ON CONFLICT (shift_id, key_version) DO NOTHING`,
          [`KEY-${s.id}-V1`, s.id, JSON.stringify(entries)]
        );
      }
    }
  }

  // Also ensure unused import check stays clean
  void baseUrl;
  void generateOmrSheetPng;

  return {
    boardAdmin: { email: 'admin@parikshahub.gov.in', password: 'password123' },
    subjectExpert: { email: 'expert@parikshahub.gov.in', password: 'password123' },
    hubOperator: { email: 'hub@parikshahub.gov.in', password: 'password123' },
    department: { email: 'dept@parikshahub.gov.in', password: 'password123', departmentId: 'DEPT-01' },
    applicants: [
      { email: 'aarav@example.com', password: 'password123', applicantId: 'APP-DEMO01', name: 'Aarav Sharma' },
      { email: 'diya@example.com', password: 'password123', applicantId: 'APP-DEMO02', name: 'Diya Nair' },
      { email: 'kabir@example.com', password: 'password123', applicantId: 'APP-DEMO03', name: 'Kabir Verma' },
    ],
  };
}
