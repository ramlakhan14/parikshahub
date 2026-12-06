import { useEffect, useState } from 'react';
import { apiFetch, getAdmitCardPdfUrl, type AuthUser } from './api';

type Tab = 'candidate' | 'admin' | 'expert' | 'hub' | 'department' | 'simulators';

const DEMO_USERS = [
  { label: 'Candidate (Aarav)', email: 'aarav@example.com', password: 'password123', tab: 'candidate' as Tab },
  { label: 'Candidate (Diya - PwD)', email: 'diya@example.com', password: 'password123', tab: 'candidate' as Tab },
  { label: 'Board Admin', email: 'admin@parikshahub.gov.in', password: 'password123', tab: 'admin' as Tab },
  { label: 'Subject Expert', email: 'expert@parikshahub.gov.in', password: 'password123', tab: 'expert' as Tab },
  { label: 'Hub Operator', email: 'hub@parikshahub.gov.in', password: 'password123', tab: 'hub' as Tab },
  { label: 'Department (REV)', email: 'dept@parikshahub.gov.in', password: 'password123', tab: 'department' as Tab },
];

export default function App() {
  const [token, setToken] = useState<string>('');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [tab, setTab] = useState<Tab>('candidate');
  const [email, setEmail] = useState('aarav@example.com');
  const [password, setPassword] = useState('password123');
  const [statusMsg, setStatusMsg] = useState('');
  const [clockIso, setClockIso] = useState('');
  const [master, setMaster] = useState<{
    districts: Array<{ id: string; name: string }>;
    shifts: Array<{ id: string; code: string; exam_date: string; label: string }>;
    centres: Array<{ id: string; code: string; name: string; district_name: string; total_seats: number; ground_floor_seats: number; status: string }>;
    departments: Array<{ id: string; code: string; name: string; posts_count: number }>;
  } | null>(null);

  // QR Verifier (public)
  const [qrTokenInput, setQrTokenInput] = useState('');
  const [qrResult, setQrResult] = useState<unknown>(null);

  // Candidate state
  const [candPayments, setCandPayments] = useState<unknown>(null);
  const [candAdmit, setCandAdmit] = useState<any>(null);
  const [candResult, setCandResult] = useState<any>(null);
  const [objShift, setObjShift] = useState('SHIFT-1');
  const [objQno, setObjQno] = useState(1);
  const [objOpt, setObjOpt] = useState('B');
  const [objReason, setObjReason] = useState('Official textbook states option B');

  // Admin state
  const [allocSummary, setAllocSummary] = useState<any>(null);
  const [scoringStatus, setScoringStatus] = useState<any>(null);
  const [meritData, setMeritData] = useState<any>(null);
  const [notifSummary, setNotifSummary] = useState<any>(null);
  const [customClock, setCustomClock] = useState('');
  const [cancelCentreId, setCancelCentreId] = useState('CTR-01');
  const [revReason, setRevReason] = useState('Corrected Shift-2 normalisation stdDev');

  // Expert state
  const [objections, setObjections] = useState<any[]>([]);
  const [revKeyShift, setRevKeyShift] = useState('SHIFT-1');
  const [revKeyQ, setRevKeyQ] = useState(1);
  const [revKeyOpts, setRevKeyOpts] = useState('B');
  const [revKeyDropped, setRevKeyDropped] = useState(false);

  // Hub state
  const [reviewQueue, setReviewQueue] = useState<any>(null);
  const [uploadApplicantId, setUploadApplicantId] = useState('APP-DEMO01');
  const [uploadShiftId, setUploadShiftId] = useState('SHIFT-1');
  const [uploadMode, setUploadMode] = useState<'normal' | 'unreadable' | 'corrupt'>('normal');

  // Simulators state
  const [simConfig, setSimConfig] = useState<any>(null);

  const loadMaster = async () => {
    const res = await apiFetch<any>('/api/master/overview');
    if (res.status === 200) {
      setMaster(res.data);
      setClockIso(res.data.clockIso);
    }
  };

  const loadSimConfig = async () => {
    const res = await apiFetch<any>('/sim/config');
    if (res.status === 200) setSimConfig(res.data);
  };

  useEffect(() => {
    void loadMaster();
    void loadSimConfig();
  }, []);

  const doLogin = async (loginEmail = email, loginPassword = password, nextTab?: Tab) => {
    const res = await apiFetch<{ token: string; user: AuthUser; error?: string }>('/api/auth/login', {
      method: 'POST',
      body: { email: loginEmail, password: loginPassword },
    });
    if (res.status === 200) {
      setToken(res.data.token);
      setUser(res.data.user);
      setStatusMsg(`Logged in as ${res.data.user.name} (${res.data.user.role})`);
      if (nextTab) setTab(nextTab);
    } else {
      setStatusMsg(`Login failed: ${JSON.stringify(res.data)}`);
    }
  };

  const loadCandidateDashboard = async (tok = token, appId = user?.applicantId) => {
    if (!tok || !appId) return;
    const [p, a, r] = await Promise.all([
      apiFetch(`/api/payments/applicant/${appId}`, { token: tok }),
      apiFetch(`/api/admit-cards/status/${appId}`, { token: tok }),
      apiFetch(`/api/read/results/${appId}`, { token: tok }),
    ]);
    setCandPayments(p.data);
    setCandAdmit(a.data);
    if ((a.data as any)?.latestCard?.card_token) {
      setQrTokenInput((a.data as any).latestCard.card_token);
    }
    setCandResult({ status: r.status, data: r.data });
  };

  const loadAdminDashboard = async (tok = token) => {
    if (!tok) return;
    const [al, sc, ml, nf] = await Promise.all([
      apiFetch('/api/allocation/summary', { token: tok }),
      apiFetch('/api/scoring/status', { token: tok }),
      apiFetch('/api/merit/list', { token: tok }),
      apiFetch('/api/notifications/summary', { token: tok }),
    ]);
    setAllocSummary(al.data);
    setScoringStatus(sc.data);
    setMeritData(ml.data);
    setNotifSummary(nf.data);
    void loadMaster();
  };

  const loadExpertDashboard = async (tok = token) => {
    if (!tok) return;
    const res = await apiFetch<{ objections: any[] }>('/api/objections', { token: tok });
    if (res.status === 200) setObjections(res.data.objections || []);
  };

  const loadHubDashboard = async (tok = token) => {
    if (!tok) return;
    const res = await apiFetch('/api/scans/review-queue', { token: tok });
    if (res.status === 200) setReviewQueue(res.data);
  };

  useEffect(() => {
    if (!token || !user) return;
    if (user.role === 'APPLICANT') void loadCandidateDashboard();
    if (user.role === 'BOARD_ADMIN') void loadAdminDashboard();
    if (user.role === 'SUBJECT_EXPERT') void loadExpertDashboard();
    if (user.role === 'HUB_OPERATOR') void loadHubDashboard();
    if (user.role === 'DEPARTMENT') {
      void apiFetch('/api/merit/list', { token }).then((r) => setMeritData(r.data));
      void apiFetch('/api/notifications/summary', { token }).then((r) => setNotifSummary(r.data));
    }
  }, [token, user]);

  return (
    <div>
      <header className="topbar">
        <div>
          <h1>ParikshaHub — Saptagiri State Recruitment Board</h1>
          <small>
            System Clock: <strong>{clockIso ? new Date(clockIso).toISOString() : 'loading...'}</strong>
            {user ? ` · Signed in: ${user.name} (${user.role})` : ' · Not signed in'}
          </small>
        </div>
        <div className="row">
          {DEMO_USERS.map((d) => (
            <button
              key={d.email}
              className="secondary"
              onClick={() => {
                setEmail(d.email);
                setPassword(d.password);
                void doLogin(d.email, d.password, d.tab);
              }}
            >
              {d.label}
            </button>
          ))}
        </div>
      </header>

      <div className="container">
        {statusMsg && <div className="notice">{statusMsg}</div>}

        <div className="card">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="row">
              <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" />
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" />
              <button onClick={() => void doLogin()}>Sign In</button>
            </div>
            <div className="row">
              <input
                value={qrTokenInput}
                onChange={(e) => setQrTokenInput(e.target.value)}
                placeholder="Admit Card QR Token"
                style={{ width: 220 }}
              />
              <button
                className="secondary"
                onClick={async () => {
                  if (!qrTokenInput) return;
                  const r = await apiFetch(`/api/read/qr/${qrTokenInput}`);
                  setQrResult(r.data);
                }}
              >
                Verify QR Token
              </button>
            </div>
          </div>
          {qrResult !== null && <pre>{JSON.stringify(qrResult, null, 2)}</pre>}
        </div>

        <div className="tabs">
          {(['candidate', 'admin', 'expert', 'hub', 'department', 'simulators'] as Tab[]).map((t) => (
            <button
              key={t}
              className={tab === t ? 'tab-active' : 'secondary'}
              onClick={() => setTab(t)}
            >
              {t.toUpperCase()}
            </button>
          ))}
        </div>

        {tab === 'candidate' && (
          <div className="grid-2">
            <div className="card">
              <h3>Candidate Actions ({user?.applicantId || 'Login as Applicant'})</h3>
              <div className="row" style={{ marginBottom: 10 }}>
                <button onClick={() => void loadCandidateDashboard()}>Refresh My Status</button>
                <button
                  onClick={async () => {
                    if (!user?.applicantId) return;
                    const r = await apiFetch('/api/payments/exam-fee', {
                      method: 'POST',
                      token,
                      body: { applicantId: user.applicantId, feeWaiverEligible: false },
                    });
                    setStatusMsg(`Exam Fee Response (${r.status}): ${JSON.stringify(r.data)}`);
                    void loadCandidateDashboard();
                  }}
                >
                  Pay Exam Fee (₹500, Idempotent)
                </button>
                <button
                  className="secondary"
                  onClick={async () => {
                    if (!user?.applicantId) return;
                    const r = await apiFetch(`/api/applicants/${user.applicantId}/photo`, {
                      method: 'POST',
                      token,
                      body: {},
                    });
                    setStatusMsg(`Photo Updated -> Priority Card Reissue Triggered: ${JSON.stringify(r.data)}`);
                    setTimeout(() => void loadCandidateDashboard(), 300);
                  }}
                >
                  Update Photo (Priority Card Reissue)
                </button>
                {candAdmit?.latestCard?.status === 'VALID' && user?.applicantId && (
                  <a
                    href={getAdmitCardPdfUrl(user.applicantId)}
                    onClick={async (e) => {
                      e.preventDefault();
                      const res = await fetch(getAdmitCardPdfUrl(user.applicantId!), {
                        headers: { authorization: `Bearer ${token}` },
                      });
                      if (!res.ok) {
                        setStatusMsg('Admit card not ready yet');
                        return;
                      }
                      const blob = await res.blob();
                      window.open(URL.createObjectURL(blob), '_blank');
                    }}
                  >
                    <button className="success" type="button">Download Admit Card PDF</button>
                  </a>
                )}
              </div>
              <h4>Payments & Refunds</h4>
              <pre>{JSON.stringify(candPayments, null, 2)}</pre>
              <h4>Admit Card & Seat Status</h4>
              <pre>{JSON.stringify(candAdmit, null, 2)}</pre>
            </div>

            <div className="card">
              <h3>Result Lookup & Answer Key Objections</h3>
              <pre>{JSON.stringify(candResult, null, 2)}</pre>
              <h4>File Key Objection (₹100)</h4>
              <div className="row" style={{ marginBottom: 8 }}>
                <select value={objShift} onChange={(e) => setObjShift(e.target.value)}>
                  <option value="SHIFT-1">SHIFT-1</option>
                  <option value="SHIFT-2">SHIFT-2</option>
                  <option value="SHIFT-3">SHIFT-3</option>
                </select>
                <input
                  type="number"
                  min={1}
                  max={150}
                  value={objQno}
                  onChange={(e) => setObjQno(Number(e.target.value))}
                  style={{ width: 80 }}
                />
                <select value={objOpt} onChange={(e) => setObjOpt(e.target.value)}>
                  <option value="A">A</option>
                  <option value="B">B</option>
                  <option value="C">C</option>
                  <option value="D">D</option>
                </select>
                <input value={objReason} onChange={(e) => setObjReason(e.target.value)} style={{ flex: 1 }} />
                <button
                  onClick={async () => {
                    if (!user?.applicantId) return;
                    const objId = `OBJ-${Date.now()}`;
                    const pay = await apiFetch<any>('/api/payments/objection-fee', {
                      method: 'POST',
                      token,
                      body: { applicantId: user.applicantId, objectionId: objId, questionNo: objQno },
                    });
                    const paymentId = pay.data?.payment?.id;
                    const ob = await apiFetch('/api/objections', {
                      method: 'POST',
                      token,
                      body: {
                        applicantId: user.applicantId,
                        shiftId: objShift,
                        questionNo: objQno,
                        claimedOption: objOpt,
                        reason: objReason,
                        paymentId,
                      },
                    });
                    setStatusMsg(`Objection filed (${ob.status}): ${JSON.stringify(ob.data)}`);
                    void loadCandidateDashboard();
                  }}
                >
                  Pay ₹100 & Submit Objection
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === 'admin' && (
          <div>
            <div className="card">
              <h3>Board Admin Controls</h3>
              <div className="row" style={{ marginBottom: 10 }}>
                <button onClick={() => void loadAdminDashboard()}>Refresh Admin Data</button>
                <button
                  onClick={async () => {
                    const r = await apiFetch('/api/allocation/run', { method: 'POST', token, body: { resetExisting: false } });
                    setStatusMsg(`Allocation Run: ${JSON.stringify(r.data)}`);
                    void loadAdminDashboard();
                  }}
                >
                  1. Run Deterministic Allocation
                </button>
                <button
                  onClick={async () => {
                    const r = await apiFetch('/api/admit-cards/generate-bulk', { method: 'POST', token, body: {} });
                    setStatusMsg(`Bulk Admit Card Generation: ${JSON.stringify(r.data)}`);
                    setTimeout(() => void loadAdminDashboard(), 400);
                  }}
                >
                  2. Generate Bulk Admit Cards
                </button>
                <button
                  onClick={async () => {
                    const r = await apiFetch('/api/scoring/run', { method: 'POST', token, body: { keyVersion: 1 } });
                    setStatusMsg(`Scoring Run (Key v1): ${JSON.stringify(r.data)}`);
                    setTimeout(() => void loadAdminDashboard(), 400);
                  }}
                >
                  3. Run Scoring (Key v1)
                </button>
                <button
                  className="success"
                  onClick={async () => {
                    const r = await apiFetch('/api/results/publish', {
                      method: 'POST',
                      token,
                      body: { keyVersion: 1, reason: 'Official Result Publication' },
                    });
                    setStatusMsg(`Publish Result (${r.status}): ${JSON.stringify(r.data)}`);
                    setTimeout(() => void loadAdminDashboard(), 300);
                  }}
                >
                  4. Publish Results (Gate Checked)
                </button>
                <button
                  className="secondary"
                  onClick={async () => {
                    const r = await apiFetch('/api/merit/rebuild', { method: 'POST', token, body: {} });
                    setStatusMsg(`Merit Rebuild From History: ${JSON.stringify(r.data)}`);
                    void loadAdminDashboard();
                  }}
                >
                  Rebuild Merit List From History
                </button>
              </div>

              <div className="row" style={{ marginBottom: 10 }}>
                <select value={cancelCentreId} onChange={(e) => setCancelCentreId(e.target.value)}>
                  {master?.centres.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} - {c.name} ({c.status})
                    </option>
                  ))}
                </select>
                <button
                  className="danger"
                  onClick={async () => {
                    const r = await apiFetch(`/api/centres/${cancelCentreId}/cancel`, {
                      method: 'POST',
                      token,
                      body: { reason: 'Flooding reported 3 days before exam' },
                    });
                    setStatusMsg(`Centre Cancelled -> Reassigned & Reissued: ${JSON.stringify(r.data)}`);
                    setTimeout(() => void loadAdminDashboard(), 400);
                  }}
                >
                  Cancel Centre (Scenario 3)
                </button>

                <input
                  value={customClock}
                  onChange={(e) => setCustomClock(e.target.value)}
                  placeholder="ISO Clock e.g. 2026-12-25T10:00:00Z"
                  style={{ width: 240 }}
                />
                <button
                  className="secondary"
                  onClick={async () => {
                    const r = await apiFetch('/api/system/clock', {
                      method: 'POST',
                      token,
                      body: { nowIso: customClock || null },
                    });
                    setStatusMsg(`Clock Updated: ${JSON.stringify(r.data)}`);
                    void loadMaster();
                  }}
                >
                  Set Clock (Empty = Real Time)
                </button>
              </div>

              <div className="row">
                <input value={revReason} onChange={(e) => setRevReason(e.target.value)} style={{ width: 320 }} />
                <button
                  onClick={async () => {
                    const r = await apiFetch('/api/results/publish', {
                      method: 'POST',
                      token,
                      body: { keyVersion: 1, reason: revReason },
                    });
                    setStatusMsg(`Corrected Revision Published: ${JSON.stringify(r.data)}`);
                    setTimeout(() => void loadAdminDashboard(), 300);
                  }}
                >
                  Publish Corrected Revision (Scenario 14)
                </button>
                <button
                  className="secondary"
                  onClick={async () => {
                    const r = await apiFetch('/api/notifications/sweep-fallbacks', { method: 'POST', token, body: { graceMs: 100 } });
                    setStatusMsg(`SMS Silent Drop Fallback Sweep: ${JSON.stringify(r.data)}`);
                    setTimeout(() => void loadAdminDashboard(), 300);
                  }}
                >
                  Sweep SMS Drops → WhatsApp
                </button>
                <button
                  className="secondary"
                  onClick={async () => {
                    const r = await apiFetch('/api/notifications/retry-departments', { method: 'POST', token, body: {} });
                    setStatusMsg(`Department Webhook Retry: ${JSON.stringify(r.data)}`);
                    void loadAdminDashboard();
                  }}
                >
                  Retry Down Dept Webhooks
                </button>
              </div>
            </div>

            <div className="grid-2">
              <div className="card">
                <h3>Allocation & Centre Inventory</h3>
                <pre>{JSON.stringify(allocSummary, null, 2)}</pre>
              </div>
              <div className="card">
                <h3>Scoring & Result Revisions</h3>
                <pre>{JSON.stringify({ scoringStatus, meritData }, null, 2)}</pre>
              </div>
            </div>
            <div className="card">
              <h3>Notifications & Department Deliveries</h3>
              <pre>{JSON.stringify(notifSummary, null, 2)}</pre>
            </div>
          </div>
        )}

        {tab === 'expert' && (
          <div className="grid-2">
            <div className="card">
              <h3>Publish Revised Answer Key (v2)</h3>
              <div className="row" style={{ marginBottom: 10 }}>
                <select value={revKeyShift} onChange={(e) => setRevKeyShift(e.target.value)}>
                  <option value="SHIFT-1">SHIFT-1</option>
                  <option value="SHIFT-2">SHIFT-2</option>
                  <option value="SHIFT-3">SHIFT-3</option>
                </select>
                <input type="number" min={1} max={150} value={revKeyQ} onChange={(e) => setRevKeyQ(Number(e.target.value))} style={{ width: 80 }} />
                <input value={revKeyOpts} onChange={(e) => setRevKeyOpts(e.target.value)} placeholder="e.g. B or A,B" style={{ width: 100 }} />
                <label className="row">
                  <input type="checkbox" checked={revKeyDropped} onChange={(e) => setRevKeyDropped(e.target.checked)} />
                  Drop Q (+1 all)
                </label>
                <button
                  onClick={async () => {
                    const baseOptions = ['A', 'B', 'C', 'D'];
                    const entries = Array.from({ length: 150 }, (_, idx) => {
                      const qNo = idx + 1;
                      if (qNo === revKeyQ) {
                        return {
                          questionNo: qNo,
                          correctOptions: revKeyDropped ? [] : revKeyOpts.split(',').map((s) => s.trim()),
                          isDropped: revKeyDropped,
                        };
                      }
                      return { questionNo: qNo, correctOptions: [baseOptions[idx % 4]], isDropped: false };
                    });
                    const r = await apiFetch('/api/keys', {
                      method: 'POST',
                      token,
                      body: { shiftId: revKeyShift, keyVersion: 2, label: 'REVISED', entries },
                    });
                    const sr = await apiFetch('/api/scoring/run', { method: 'POST', token, body: { keyVersion: 2 } });
                    setStatusMsg(`Revised Key v2 Saved (${r.status}) & Re-scoring Started: ${JSON.stringify(sr.data)}`);
                  }}
                >
                  Publish Key v2 & Re-Score
                </button>
              </div>
            </div>

            <div className="card">
              <h3>Objections Queue ({objections.length})</h3>
              <button className="secondary" onClick={() => void loadExpertDashboard()} style={{ marginBottom: 8 }}>
                Refresh Objections
              </button>
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Applicant</th>
                    <th>Q#</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {objections.map((o) => (
                    <tr key={o.id}>
                      <td>{o.id}</td>
                      <td>{o.applicant_id}</td>
                      <td>{o.shift_id} Q{o.question_no} ({o.claimed_option})</td>
                      <td><span className="badge badge-blue">{o.status}</span></td>
                      <td className="row">
                        <button
                          className="success"
                          onClick={async () => {
                            const r = await apiFetch(`/api/objections/${o.id}/resolve`, {
                              method: 'POST',
                              token,
                              body: { status: 'UPHELD' },
                            });
                            setStatusMsg(`Upheld & Refunded Once: ${JSON.stringify(r.data)}`);
                            void loadExpertDashboard();
                          }}
                        >
                          Uphold
                        </button>
                        <button
                          className="danger"
                          onClick={async () => {
                            await apiFetch(`/api/objections/${o.id}/resolve`, {
                              method: 'POST',
                              token,
                              body: { status: 'REJECTED' },
                            });
                            void loadExpertDashboard();
                          }}
                        >
                          Reject
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'hub' && (
          <div className="grid-2">
            <div className="card">
              <h3>Hub OMR Upload & Attendance Simulator</h3>
              <div className="row" style={{ marginBottom: 10 }}>
                <input value={uploadApplicantId} onChange={(e) => setUploadApplicantId(e.target.value)} />
                <select value={uploadShiftId} onChange={(e) => setUploadShiftId(e.target.value)}>
                  <option value="SHIFT-1">SHIFT-1</option>
                  <option value="SHIFT-2">SHIFT-2</option>
                  <option value="SHIFT-3">SHIFT-3</option>
                </select>
                <select value={uploadMode} onChange={(e) => setUploadMode(e.target.value as any)}>
                  <option value="normal">Readable OMR Sheet</option>
                  <option value="unreadable">Low-Confidence (Needs Review)</option>
                  <option value="corrupt">Corrupt PNG (Quarantine)</option>
                </select>
                <button
                  onClick={async () => {
                    const gen = await apiFetch<any>('/sim/hub/generate-sheet', {
                      method: 'POST',
                      body: {
                        applicantId: uploadApplicantId,
                        shiftId: uploadShiftId,
                        unreadable: uploadMode === 'unreadable',
                        corrupt: uploadMode === 'corrupt',
                      },
                    });
                    const up = await apiFetch('/api/scans/upload-sheet', {
                      method: 'POST',
                      token,
                      body: {
                        hubId: 'HUB-01',
                        shiftId: uploadShiftId,
                        applicantId: uploadApplicantId,
                        imageBase64: gen.data.imageBase64,
                      },
                    });
                    setStatusMsg(`Sheet Uploaded (${up.status}): ${JSON.stringify(up.data)}`);
                    setTimeout(() => void loadHubDashboard(), 300);
                  }}
                >
                  Generate & Upload Sheet
                </button>
                <button
                  className="danger"
                  onClick={async () => {
                    const r = await apiFetch('/api/attendance/batch', {
                      method: 'POST',
                      token,
                      body: { records: [{ applicantId: uploadApplicantId, shiftId: uploadShiftId, status: 'ABSENT' }] },
                    });
                    setStatusMsg(`Late Attendance ABSENT Recorded: ${JSON.stringify(r.data)}`);
                    void loadHubDashboard();
                  }}
                >
                  Mark Candidate ABSENT (Scenario 15)
                </button>
              </div>
            </div>

            <div className="card">
              <h3>Human Review Queue & Scan Alerts</h3>
              <button className="secondary" onClick={() => void loadHubDashboard()} style={{ marginBottom: 8 }}>
                Refresh Queue
              </button>
              <pre>{JSON.stringify(reviewQueue, null, 2)}</pre>
              {reviewQueue?.reviewSheets?.filter((s: any) => s.status === 'NEEDS_REVIEW').map((s: any) => (
                <div key={s.id} className="row" style={{ marginTop: 8 }}>
                  <span>{s.id} ({s.applicant_id})</span>
                  <button
                    className="success"
                    onClick={async () => {
                      const answers = Array.from({ length: 150 }, (_, i) => ['A', 'B', 'C', 'D'][i % 4]);
                      await apiFetch(`/api/scans/${s.id}/manual-resolve`, {
                        method: 'POST',
                        token,
                        body: { action: 'APPROVE_ANSWERS', answers },
                      });
                      setStatusMsg(`Manually resolved sheet ${s.id}`);
                      void loadHubDashboard();
                    }}
                  >
                    Approve & Submit Answers
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'department' && (
          <div className="card">
            <h3>Department Portal — Merit Selection & Signed Webhook Feed</h3>
            <pre>{JSON.stringify({ meritData, notifSummary }, null, 2)}</pre>
          </div>
        )}

        {tab === 'simulators' && (
          <div className="card">
            <h3>External Vendor & Fault-Injection Simulators</h3>
            <div className="row" style={{ marginBottom: 12 }}>
              <button onClick={() => void loadSimConfig()}>Refresh Simulator State</button>
              <button
                className={simConfig?.payment?.timeoutMode ? 'danger' : 'secondary'}
                onClick={async () => {
                  await apiFetch('/sim/config', {
                    method: 'POST',
                    body: { payment: { timeoutMode: !simConfig?.payment?.timeoutMode } },
                  });
                  void loadSimConfig();
                }}
              >
                Toggle Payment Timeout Mode ({simConfig?.payment?.timeoutMode ? 'ON' : 'OFF'})
              </button>
              <button
                className={simConfig?.sms?.silentDropRate > 0.1 ? 'danger' : 'secondary'}
                onClick={async () => {
                  await apiFetch('/sim/config', {
                    method: 'POST',
                    body: { sms: { silentDropRate: simConfig?.sms?.silentDropRate > 0.1 ? 0.02 : 0.5 } },
                  });
                  void loadSimConfig();
                }}
              >
                Toggle High SMS Silent Drop ({Math.round((simConfig?.sms?.silentDropRate || 0) * 100)}%)
              </button>
              <button
                className={simConfig?.departments?.downDepartments?.includes('DEPT-02') ? 'danger' : 'secondary'}
                onClick={async () => {
                  const isDown = simConfig?.departments?.downDepartments?.includes('DEPT-02');
                  await apiFetch('/sim/config', {
                    method: 'POST',
                    body: { departments: isDown ? { markUp: 'DEPT-02' } : { markDown: 'DEPT-02' } },
                  });
                  void loadSimConfig();
                }}
              >
                Toggle DEPT-02 Server ({simConfig?.departments?.downDepartments?.includes('DEPT-02') ? 'DOWN' : 'UP'})
              </button>
            </div>
            <pre>{JSON.stringify(simConfig, null, 2)}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
