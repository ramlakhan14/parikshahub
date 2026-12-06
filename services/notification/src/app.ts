import express, { type Express } from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import {
  type DbClient,
  type BrokerAdapter,
  type CacheAdapter,
  traceMiddleware,
  logWithTrace,
  requireAuth,
  signHmac,
  withIdempotentConsumer,
  OutboxRelay,
} from '../../../packages/shared/src/index.js';
import { NOTIFICATION_MIGRATIONS } from './schema.js';

export interface NotificationDeps {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  simulatorsUrl?: string;
}

export async function dispatchCandidateNotification(
  db: DbClient,
  cache: CacheAdapter,
  simulatorsUrl: string,
  opts: {
    notifId: string;
    candidateId: string;
    eventType: string;
    revisionId: string;
    channel: 'SMS' | 'WHATSAPP';
    message: string;
    traceId: string;
  }
): Promise<{ status: string; rateLimited?: boolean }> {
  const recRes = await db.query<{ phone: string }>(
    'SELECT phone FROM notification_recipients WHERE applicant_id = $1',
    [opts.candidateId]
  );
  const phone = recRes.rows[0]?.phone || '9999900000';

  if (opts.channel === 'SMS') {
    // Enforce vendor 100 msg/s limit via Redis token bucket (back-pressure!)
    const allowed = await cache.consumeRateLimit('vendor:sms', 100);
    if (!allowed) {
      throw new Error('SMS_RATE_LIMIT_BACKPRESSURE');
    }

    const res = await fetch(`${simulatorsUrl}/sim/sms/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trace-id': opts.traceId },
      body: JSON.stringify({
        notifId: opts.notifId,
        phone,
        message: opts.message,
        callbackUrl: `${process.env.NOTIFICATION_SELF_URL || 'http://localhost:4005'}/api/notifications/receipt`,
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (res.status === 429) {
      throw new Error('SMS_VENDOR_429_BACKPRESSURE');
    }
    const body = (await res.json()) as { vendorMsgId?: string; delivered?: boolean; droppedSilently?: boolean };
    // NOTE: if vendor silently dropped it, vendor still returns 202 ACCEPTED with NO delivery receipt!
    await db.query(
      "UPDATE candidate_notifications SET status = 'SENT', vendor_msg_id = $2, sent_at = NOW() WHERE id = $1 AND status = 'QUEUED'",
      [opts.notifId, body.vendorMsgId || `SMS-${randomUUID().slice(0, 8)}`]
    );
    return { status: 'SENT' };
  }

  // WhatsApp channel (higher reliability, delayed receipt supported)
  const res = await fetch(`${simulatorsUrl}/sim/whatsapp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-trace-id': opts.traceId },
    body: JSON.stringify({
      notifId: opts.notifId,
      phone,
      message: opts.message,
      callbackUrl: `${process.env.NOTIFICATION_SELF_URL || 'http://localhost:4005'}/api/notifications/receipt`,
    }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) {
    throw new Error(`WHATSAPP_VENDOR_HTTP_${res.status}`);
  }
  const body = (await res.json()) as { vendorMsgId?: string };
  await db.query(
    "UPDATE candidate_notifications SET status = 'SENT', vendor_msg_id = $2, sent_at = NOW() WHERE id = $1 AND status = 'QUEUED'",
    [opts.notifId, body.vendorMsgId || `WA-${randomUUID().slice(0, 8)}`]
  );
  return { status: 'SENT' };
}

/**
 * Finds SMS notifications that remained SENT without DELIVERED receipt beyond threshold
 * (silent vendor drops, Scenario 13) and triggers WhatsApp fallback once!
 */
export async function runSilentDropFallbackSweep(
  db: DbClient,
  broker: BrokerAdapter,
  gracePeriodMs = 400
): Promise<number> {
  const cutoffIso = new Date(Date.now() - gracePeriodMs).toISOString();
  const stuck = await db.query<{
    id: string;
    candidate_id: string;
    event_type: string;
    revision_id: string;
    message: string;
  }>(
    `SELECT id, candidate_id, event_type, revision_id, message
     FROM candidate_notifications
     WHERE channel = 'SMS' AND status = 'SENT' AND sent_at < $1
     LIMIT 200`,
    [cutoffIso]
  );

  let fallbackEnqueued = 0;
  for (const row of stuck.rows) {
    // Check if candidate already reached via WHATSAPP for this exact event+revision
    const waExists = await db.query(
      "SELECT id FROM candidate_notifications WHERE candidate_id = $1 AND event_type = $2 AND revision_id = $3 AND channel = 'WHATSAPP'",
      [row.candidate_id, row.event_type, row.revision_id]
    );
    if (waExists.rows.length > 0) continue;

    await db.query("UPDATE candidate_notifications SET status = 'DROPPED_SUSPECTED' WHERE id = $1", [row.id]);

    const waId = `NTF-${randomUUID().slice(0, 10).toUpperCase()}`;
    await db.query(
      `INSERT INTO candidate_notifications (id, candidate_id, event_type, revision_id, channel, message, status)
       VALUES ($1,$2,$3,$4,'WHATSAPP',$5,'QUEUED')
       ON CONFLICT (candidate_id, event_type, revision_id, channel) DO NOTHING`,
      [waId, row.candidate_id, row.event_type, row.revision_id, row.message]
    );
    await broker.enqueueJob(
      'notify_candidate',
      {
        notifId: waId,
        candidateId: row.candidate_id,
        eventType: row.event_type,
        revisionId: row.revision_id,
        channel: 'WHATSAPP',
        message: row.message,
      },
      { priority: 5, idempotencyKey: `${row.candidate_id}:${row.event_type}:${row.revision_id}:WHATSAPP` }
    );
    fallbackEnqueued++;
  }
  return fallbackEnqueued;
}

export async function deliverDepartmentWebhook(
  db: DbClient,
  deliveryId: string,
  traceId: string
): Promise<{ delivered: boolean; error?: string }> {
  const rowRes = await db.query<{
    id: string;
    department_id: string;
    revision: number;
    event_id: string;
    payload: unknown;
    payload_raw: string;
    signature: string;
    status: string;
    attempts: number;
  }>('SELECT * FROM department_deliveries WHERE id = $1', [deliveryId]);

  if (rowRes.rows.length === 0) return { delivered: false, error: 'Not found' };
  const d = rowRes.rows[0];
  if (d.status === 'DELIVERED') return { delivered: true };

  const deptRes = await db.query<{ webhook_url: string; webhook_secret: string }>(
    'SELECT webhook_url, webhook_secret FROM notification_departments WHERE department_id = $1',
    [d.department_id]
  );
  const webhookUrl =
    deptRes.rows[0]?.webhook_url ||
    `${process.env.SIMULATORS_URL || 'http://localhost:4006'}/sim/departments/${d.department_id}/webhook`;

  const bodyStr = d.payload_raw || (typeof d.payload === 'string' ? d.payload : JSON.stringify(d.payload));

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-trace-id': traceId,
        'x-parikshahub-signature': d.signature,
        'x-parikshahub-revision': String(d.revision),
        'x-parikshahub-event-id': d.event_id,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`HTTP_${res.status}`);
    }
    await db.query(
      "UPDATE department_deliveries SET status = 'DELIVERED', attempts = attempts + 1, delivered_at = NOW(), last_error = NULL WHERE id = $1",
      [deliveryId]
    );
    return { delivered: true };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const nextAttempts = Number(d.attempts) + 1;
    const backoffSec = Math.min(Math.pow(2, nextAttempts), 300);
    await db.query(
      "UPDATE department_deliveries SET status = 'RETRYING', attempts = $2, last_error = $3, next_retry_at = NOW() + ($4 || ' seconds')::interval WHERE id = $1",
      [deliveryId, nextAttempts, errMsg, String(backoffSec)]
    );
    return { delivered: false, error: errMsg };
  }
}

export async function createNotificationApp(deps: NotificationDeps): Promise<{
  app: Express;
  outboxRelay: OutboxRelay;
}> {
  const { db, broker, cache } = deps;
  const simulatorsUrl = deps.simulatorsUrl || process.env.SIMULATORS_URL || 'http://localhost:4006';
  await db.migrate(NOTIFICATION_MIGRATIONS);
  const outboxRelay = new OutboxRelay(db, broker, 150);

  // Keep recipient contact info synced from events
  await broker.subscribeEvent<{ applicantId: string; fullName: string; phone: string; email: string }>(
    'notification-recipient-sync',
    'applicant.registered.*',
    async (evt) => {
      const p = evt.payload;
      await withIdempotentConsumer(db, 'notification-recipient-sync', evt.eventId, async (tx) => {
        await tx.query(
          `INSERT INTO notification_recipients (applicant_id, full_name, phone, email)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (applicant_id) DO UPDATE SET full_name = EXCLUDED.full_name, phone = EXCLUDED.phone, email = EXCLUDED.email`,
          [p.applicantId, p.fullName, p.phone, p.email]
        );
      });
    }
  );

  // Scenario 3: Notify candidates when seat reassigned due to centre cancellation (once!)
  await broker.subscribeEvent<{ applicantId: string; centreId: string; shiftId: string; runId: string }>(
    'notification-seat-reassigned',
    'allocation.seat_reassigned.*',
    async (evt) => {
      const p = evt.payload;
      await withIdempotentConsumer(db, 'notification-seat-reassigned', evt.eventId, async (tx) => {
        const notifId = `NTF-${randomUUID().slice(0, 10).toUpperCase()}`;
        const msg = `ParikshaHub Notice: Your exam centre was updated to ${p.centreId} (${p.shiftId}). Please download your revised admit card.`;
        await tx.query(
          `INSERT INTO candidate_notifications (id, candidate_id, event_type, revision_id, channel, message, status)
           VALUES ($1,$2,'CENTRE_REASSIGNED',$3,'SMS',$4,'QUEUED')
           ON CONFLICT (candidate_id, event_type, revision_id, channel) DO NOTHING`,
          [notifId, p.applicantId, p.runId, msg]
        );
        await broker.enqueueJob(
          'notify_candidate',
          {
            notifId,
            candidateId: p.applicantId,
            eventType: 'CENTRE_REASSIGNED',
            revisionId: p.runId,
            channel: 'SMS',
            message: msg,
          },
          { priority: 8, traceId: evt.traceId, idempotencyKey: `${p.applicantId}:CENTRE_REASSIGNED:${p.runId}:SMS` }
        );
      });
    }
  );

  // Result published or revised -> notify candidates (v1) & notify affected departments with HMAC webhook!
  await broker.subscribeEvent<{
    revision: number;
    reason: string;
    results: Array<{
      applicantId: string;
      normalisedScore: number;
      rank: number;
      selectedDepartmentId: string | null;
    }>;
  }>('notification-results-fanout', 'result.*.v1', async (evt) => {
    const p = evt.payload;
    await withIdempotentConsumer(db, 'notification-results-fanout', evt.eventId, async (tx) => {
      const eventType = p.revision === 1 ? 'RESULT_PUBLISHED' : 'RESULT_REVISED';
      const revKey = `REV-${p.revision}`;

      // Fanout candidate notifications
      for (const r of p.results) {
        const notifId = `NTF-${randomUUID().slice(0, 10).toUpperCase()}`;
        const msg = `ParikshaHub Result (Rev #${p.revision}): Score ${r.normalisedScore}, Rank #${r.rank}${r.selectedDepartmentId ? `, Selected: ${r.selectedDepartmentId}` : ''}.`;
        await tx.query(
          `INSERT INTO candidate_notifications (id, candidate_id, event_type, revision_id, channel, message, status)
           VALUES ($1,$2,$3,$4,'SMS',$5,'QUEUED')
           ON CONFLICT (candidate_id, event_type, revision_id, channel) DO NOTHING`,
          [notifId, r.applicantId, eventType, revKey, msg]
        );
        await broker.enqueueJob(
          'notify_candidate',
          {
            notifId,
            candidateId: r.applicantId,
            eventType,
            revisionId: revKey,
            channel: 'SMS',
            message: msg,
          },
          { priority: 4, traceId: evt.traceId, idempotencyKey: `${r.applicantId}:${eventType}:${revKey}:SMS` }
        );
      }

      // Group selections by department and dispatch signed webhooks (Scenario 14!)
      const byDept = new Map<string, typeof p.results>();
      for (const r of p.results) {
        if (r.selectedDepartmentId) {
          const arr = byDept.get(r.selectedDepartmentId) || [];
          arr.push(r);
          byDept.set(r.selectedDepartmentId, arr);
        }
      }
      const deptRows = await tx.query<{ department_id: string; webhook_secret: string }>(
        'SELECT department_id, webhook_secret FROM notification_departments'
      );
      const knownDepts = deptRows.rows.length > 0
        ? deptRows.rows
        : Array.from(byDept.keys()).map((id) => ({ department_id: id, webhook_secret: 'parikshahub-webhook-hmac-secret' }));

      for (const d of knownDepts) {
        const selected = byDept.get(d.department_id) || [];
        const payloadObj = {
          departmentId: d.department_id,
          revision: p.revision,
          reason: p.reason,
          eventId: evt.eventId,
          selectedCandidates: selected,
        };
        const payloadStr = JSON.stringify(payloadObj);
        const signature = signHmac(payloadStr, d.webhook_secret || undefined);
        const deliveryId = `DLV-${d.department_id}-R${p.revision}`;
        await tx.query(
          `INSERT INTO department_deliveries (id, department_id, revision, event_id, payload, payload_raw, signature, status)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,'PENDING')
           ON CONFLICT (department_id, revision) DO NOTHING`,
          [deliveryId, d.department_id, p.revision, evt.eventId, payloadStr, payloadStr, signature]
        );
        await broker.enqueueJob(
          'notify_department',
          { deliveryId },
          { priority: 9, maxAttempts: 8, traceId: evt.traceId, idempotencyKey: deliveryId }
        );
      }
    });
  });

  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(traceMiddleware('notification'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'notification' });
  });

  app.post('/api/notifications/sync-master', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const schema = z.object({
      recipients: z
        .array(z.object({ applicantId: z.string(), fullName: z.string(), phone: z.string(), email: z.string() }))
        .optional(),
      departments: z
        .array(
          z.object({
            departmentId: z.string(),
            code: z.string(),
            name: z.string(),
            webhookUrl: z.string(),
            webhookSecret: z.string(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    for (const r of parsed.data.recipients || []) {
      await db.query(
        `INSERT INTO notification_recipients (applicant_id, full_name, phone, email)
         VALUES ($1,$2,$3,$4) ON CONFLICT (applicant_id) DO UPDATE SET phone = EXCLUDED.phone`,
        [r.applicantId, r.fullName, r.phone, r.email]
      );
    }
    for (const d of parsed.data.departments || []) {
      await db.query(
        `INSERT INTO notification_departments (department_id, code, name, webhook_url, webhook_secret)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (department_id) DO UPDATE SET webhook_url = EXCLUDED.webhook_url, webhook_secret = EXCLUDED.webhook_secret`,
        [d.departmentId, d.code, d.name, d.webhookUrl, d.webhookSecret]
      );
    }
    res.json({ ok: true, traceId: req.traceId });
  });

  // Delivery receipt webhook from SMS / WhatsApp vendors
  app.post('/api/notifications/receipt', async (req, res) => {
    const parsed = z
      .object({
        notifId: z.string().min(1),
        status: z.enum(['DELIVERED', 'FAILED']),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    await db.query(
      'UPDATE candidate_notifications SET status = $2, delivered_at = NOW() WHERE id = $1',
      [parsed.data.notifId, parsed.data.status]
    );
    res.json({ ok: true, traceId: req.traceId });
  });

  // Manual sweep trigger (also run periodically by notification-worker)
  app.post('/api/notifications/sweep-fallbacks', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const graceMs = Number(req.body?.graceMs ?? 300);
    const triggered = await runSilentDropFallbackSweep(db, broker, graceMs);
    res.json({ fallbackEnqueued: triggered, traceId: req.traceId });
  });

  // Retry pending/retrying department webhooks immediately (e.g., when a department endpoint recovers)
  app.post('/api/notifications/retry-departments', requireAuth(['BOARD_ADMIN', 'DEPARTMENT']), async (req, res) => {
    const pending = await db.query<{ id: string }>(
      "SELECT id FROM department_deliveries WHERE status IN ('PENDING', 'RETRYING')"
    );
    let delivered = 0;
    for (const row of pending.rows) {
      const r = await deliverDepartmentWebhook(db, row.id, req.traceId);
      if (r.delivered) delivered++;
    }
    res.json({ attempted: pending.rows.length, delivered, traceId: req.traceId });
  });

  app.get('/api/notifications/summary', requireAuth(['BOARD_ADMIN', 'DEPARTMENT', 'APPLICANT']), async (req, res) => {
    if (req.user!.role === 'APPLICANT') {
      const rows = await db.query(
        'SELECT * FROM candidate_notifications WHERE candidate_id = $1 ORDER BY created_at DESC',
        [req.user!.applicantId]
      );
      res.json({ candidateNotifications: rows.rows, traceId: req.traceId });
      return;
    }
    const [candStats, deptDeliveries, recent] = await Promise.all([
      db.query('SELECT channel, status, COUNT(*)::int AS count FROM candidate_notifications GROUP BY channel, status'),
      db.query('SELECT * FROM department_deliveries ORDER BY created_at DESC LIMIT 100'),
      db.query('SELECT * FROM candidate_notifications ORDER BY created_at DESC LIMIT 50'),
    ]);
    logWithTrace('notification', req.traceId, 'Summary fetched');
    res.json({
      candidateStats: candStats.rows,
      departmentDeliveries: deptDeliveries.rows,
      recentCandidateNotifications: recent.rows,
      traceId: req.traceId,
    });
  });

  return { app, outboxRelay };
}
