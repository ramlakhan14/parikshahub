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
  writeOutboxEvent,
  flushOutboxOnce,
  OutboxRelay,
  withIdempotentConsumer,
} from '../../../packages/shared/src/index.js';
import { PAYMENT_MIGRATIONS } from './schema.js';

export interface PaymentDeps {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  paymentGatewayUrl?: string;
}

export async function createPaymentApp(deps: PaymentDeps): Promise<{
  app: Express;
  outboxRelay: OutboxRelay;
}> {
  const { db, broker } = deps;
  const gatewayUrl = deps.paymentGatewayUrl || process.env.SIMULATORS_URL || 'http://localhost:4006';
  await db.migrate(PAYMENT_MIGRATIONS);

  const outboxRelay = new OutboxRelay(db, broker, 120);

  // Subscribe to upheld objections -> issue refund EXACTLY ONCE (Invariant 1)
  await broker.subscribeEvent<{
    objectionId: string;
    applicantId: string;
    paymentId: string;
    questionNo: number;
  }>('payment-refund-consumer', 'key.objection_upheld.*', async (evt) => {
    const { objectionId, applicantId, paymentId } = evt.payload;
    const processed = await withIdempotentConsumer(db, 'payment-refund-consumer', evt.eventId, async (tx) => {
      const existingRefund = await tx.query('SELECT id FROM refunds WHERE objection_id = $1', [objectionId]);
      if (existingRefund.rows.length > 0) return;

      const payRes = await tx.query<{ id: string; status: string; amount_inr: number }>(
        'SELECT id, status, amount_inr FROM payments WHERE id = $1 FOR UPDATE',
        [paymentId]
      );
      if (payRes.rows.length === 0 || payRes.rows[0].status !== 'PAID') return;

      const refundId = `REF-${randomUUID().slice(0, 8).toUpperCase()}`;
      const gatewayRefundId = `GWREF-${randomUUID().slice(0, 8).toUpperCase()}`;

      await tx.query(
        `INSERT INTO refunds (id, payment_id, applicant_id, objection_id, amount_inr, status, gateway_refund_id)
         VALUES ($1, $2, $3, $4, $5, 'COMPLETED', $6)
         ON CONFLICT (objection_id) DO NOTHING`,
        [refundId, paymentId, applicantId, objectionId, payRes.rows[0].amount_inr, gatewayRefundId]
      );
      await tx.query("UPDATE payments SET status = 'REFUNDED', updated_at = NOW() WHERE id = $1", [paymentId]);
      await writeOutboxEvent(tx, {
        eventType: 'payment.refund_issued',
        version: 1,
        producer: 'payment',
        traceId: evt.traceId,
        idempotencyKey: `refund:${objectionId}`,
        payload: {
          refundId,
          paymentId,
          applicantId,
          objectionId,
          amountInr: payRes.rows[0].amount_inr,
          gatewayRefundId,
        },
      });
    });
    if (processed) await flushOutboxOnce(db, broker);
  });

  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(traceMiddleware('payment'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'payment' });
  });

  // Initiate exam fee payment (₹500 or ₹0 if waived). Enforces Invariant 1 (never charged twice).
  app.post('/api/payments/exam-fee', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        applicantId: z.string().min(1),
        feeWaiverEligible: z.boolean().default(false),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    const { applicantId, feeWaiverEligible } = parsed.data;
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden', traceId: req.traceId });
      return;
    }

    const existing = await db.query<{
      id: string;
      status: string;
      amount_inr: number;
      gateway_txn_id: string | null;
    }>(
      "SELECT id, status, amount_inr, gateway_txn_id FROM payments WHERE applicant_id = $1 AND purpose = 'EXAM_FEE' AND reference_id = 'EXAM'",
      [applicantId]
    );

    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      // If already PAID or WAIVED, return idempotently — never charge twice!
      if (row.status === 'PAID' || row.status === 'WAIVED') {
        res.json({ payment: row, idempotent: true, traceId: req.traceId });
        return;
      }
      // If INITIATED, check gateway status query to reconcile
      res.json({ payment: row, idempotent: true, traceId: req.traceId });
      return;
    }

    const paymentId = `PAY-${randomUUID().slice(0, 10).toUpperCase()}`;
    const amountInr = feeWaiverEligible ? 0 : 500;
    const status = feeWaiverEligible ? 'WAIVED' : 'INITIATED';

    let inserted = false;
    await db.transaction(async (tx) => {
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO payments (id, applicant_id, purpose, reference_id, amount_inr, status, idempotency_key)
         VALUES ($1, $2, 'EXAM_FEE', 'EXAM', $3, $4, $5)
         ON CONFLICT (applicant_id, purpose, reference_id) DO NOTHING
         RETURNING id`,
        [paymentId, applicantId, amountInr, status, `${applicantId}:EXAM_FEE:EXAM`]
      );
      inserted = ins.rows.length > 0;
      if (inserted && feeWaiverEligible) {
        await writeOutboxEvent(tx, {
          eventType: 'payment.fee_paid',
          version: 1,
          producer: 'payment',
          traceId: req.traceId,
          idempotencyKey: `fee:${applicantId}`,
          payload: { paymentId, applicantId, amountInr: 0, status: 'WAIVED' },
        });
      }
    });

    if (!inserted) {
      const winner = await db.query(
        "SELECT * FROM payments WHERE applicant_id = $1 AND purpose = 'EXAM_FEE' AND reference_id = 'EXAM'",
        [applicantId]
      );
      res.json({ payment: winner.rows[0], idempotent: true, traceId: req.traceId });
      return;
    }

    if (feeWaiverEligible) {
      await flushOutboxOnce(db, broker);
      res.status(201).json({ payment: { id: paymentId, applicant_id: applicantId, amount_inr: 0, status: 'WAIVED' }, traceId: req.traceId });
      return;
    }

    // Call simulated payment gateway (may timeout while still charging on gateway!)
    let gatewayResponse: { status?: string; gatewayTxnId?: string; timedOut?: boolean } = {};
    try {
      const gwRes = await fetch(`${gatewayUrl}/sim/payment/charge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-trace-id': req.traceId },
        body: JSON.stringify({
          paymentId,
          applicantId,
          amountInr,
          idempotencyKey: `${applicantId}:EXAM_FEE:EXAM`,
          callbackUrl: `${process.env.PAYMENT_SELF_URL || 'http://localhost:4002'}/api/payments/callback`,
        }),
        signal: AbortSignal.timeout(2500),
      });
      if (gwRes.ok) {
        gatewayResponse = (await gwRes.json()) as typeof gatewayResponse;
      }
    } catch {
      gatewayResponse = { timedOut: true };
    }

    if (gatewayResponse.status === 'SUCCESS' && gatewayResponse.gatewayTxnId) {
      await settlePaymentPaid(db, broker, paymentId, gatewayResponse.gatewayTxnId, 'SYNC_CHARGE', req.traceId);
    }

    const finalRow = await db.query('SELECT * FROM payments WHERE id = $1', [paymentId]);
    res.status(201).json({
      payment: finalRow.rows[0],
      gatewayTimedOut: !!gatewayResponse.timedOut,
      traceId: req.traceId,
    });
  });

  // Initiate objection fee (₹100 per question)
  app.post('/api/payments/objection-fee', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const parsed = z
      .object({
        applicantId: z.string().min(1),
        objectionId: z.string().min(1),
        questionNo: z.number().int().min(1).max(150),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    const { applicantId, objectionId, questionNo } = parsed.data;
    const paymentId = `PAY-${randomUUID().slice(0, 10).toUpperCase()}`;
    const gatewayTxnId = `GWTXN-${randomUUID().slice(0, 8).toUpperCase()}`;

    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO payments (id, applicant_id, purpose, reference_id, amount_inr, status, gateway_txn_id, idempotency_key)
         VALUES ($1, $2, 'OBJECTION_FEE', $3, 100, 'PAID', $4, $5)
         ON CONFLICT (applicant_id, purpose, reference_id) DO NOTHING`,
        [paymentId, applicantId, objectionId, gatewayTxnId, `${applicantId}:OBJECTION_FEE:${objectionId}`]
      );
      await writeOutboxEvent(tx, {
        eventType: 'payment.objection_paid',
        version: 1,
        producer: 'payment',
        traceId: req.traceId,
        idempotencyKey: `objpay:${objectionId}`,
        payload: { paymentId, applicantId, objectionId, questionNo, amountInr: 100 },
      });
    });

    await flushOutboxOnce(db, broker);
    const row = await db.query('SELECT * FROM payments WHERE applicant_id = $1 AND purpose = $2 AND reference_id = $3', [
      applicantId,
      'OBJECTION_FEE',
      objectionId,
    ]);
    res.status(201).json({ payment: row.rows[0], traceId: req.traceId });
  });

  // Gateway webhook callback (handles duplicates, 1-hour late arrivals, out-of-order!)
  app.post('/api/payments/callback', async (req, res) => {
    const parsed = z
      .object({
        paymentId: z.string().min(1),
        gatewayTxnId: z.string().min(1),
        status: z.enum(['SUCCESS', 'FAILED']),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }

    const { paymentId, gatewayTxnId, status } = parsed.data;
    await db.query(
      `INSERT INTO payment_callbacks (id, payment_id, gateway_txn_id, status, source, raw_payload)
       VALUES ($1, $2, $3, $4, 'CALLBACK', $5::jsonb)`,
      [`cb-${randomUUID().slice(0, 8)}`, paymentId, gatewayTxnId, status, JSON.stringify(req.body)]
    );

    if (status === 'SUCCESS') {
      const changed = await settlePaymentPaid(db, broker, paymentId, gatewayTxnId, 'CALLBACK', req.traceId);
      logWithTrace('payment', req.traceId, 'Callback processed', { paymentId, duplicateIgnored: !changed });
      res.json({ ok: true, paymentId, newlySettled: changed, traceId: req.traceId });
      return;
    }

    // If FAILED callback arrives, reconcile with status query before marking FAILED (callback & status query may disagree!)
    await reconcileWithGatewayStatus(db, broker, gatewayUrl, paymentId, req.traceId);
    const row = await db.query('SELECT * FROM payments WHERE id = $1', [paymentId]);
    res.json({ ok: true, payment: row.rows[0], traceId: req.traceId });
  });

  // Reconcile endpoint (active status query against gateway; treats SUCCESS conservatively as settled)
  app.post('/api/payments/:paymentId/reconcile', async (req, res) => {
    const paymentId = String(req.params.paymentId);
    await reconcileWithGatewayStatus(db, broker, gatewayUrl, paymentId, req.traceId);
    const row = await db.query('SELECT * FROM payments WHERE id = $1', [paymentId]);
    if (row.rows.length === 0) {
      res.status(404).json({ error: 'Payment not found', traceId: req.traceId });
      return;
    }
    res.json({ payment: row.rows[0], traceId: req.traceId });
  });

  // Direct refund trigger (for admin/scenario testing, idempotent per objectionId)
  app.post('/api/payments/refund-objection', requireAuth(['BOARD_ADMIN', 'SUBJECT_EXPERT']), async (req, res) => {
    const parsed = z
      .object({
        objectionId: z.string().min(1),
        applicantId: z.string().min(1),
        paymentId: z.string().min(1),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten(), traceId: req.traceId });
      return;
    }
    const { objectionId, applicantId, paymentId } = parsed.data;
    let newlyRefunded = false;

    await db.transaction(async (tx) => {
      const existing = await tx.query('SELECT * FROM refunds WHERE objection_id = $1', [objectionId]);
      if (existing.rows.length > 0) return;
      const pay = await tx.query<{ status: string; amount_inr: number }>(
        'SELECT status, amount_inr FROM payments WHERE id = $1 FOR UPDATE',
        [paymentId]
      );
      if (pay.rows.length === 0 || pay.rows[0].status !== 'PAID') return;

      const refundId = `REF-${randomUUID().slice(0, 8).toUpperCase()}`;
      const gwRefundId = `GWREF-${randomUUID().slice(0, 8).toUpperCase()}`;
      await tx.query(
        `INSERT INTO refunds (id, payment_id, applicant_id, objection_id, amount_inr, status, gateway_refund_id)
         VALUES ($1, $2, $3, $4, $5, 'COMPLETED', $6)
         ON CONFLICT (objection_id) DO NOTHING`,
        [refundId, paymentId, applicantId, objectionId, pay.rows[0].amount_inr, gwRefundId]
      );
      await tx.query("UPDATE payments SET status = 'REFUNDED', updated_at = NOW() WHERE id = $1", [paymentId]);
      await writeOutboxEvent(tx, {
        eventType: 'payment.refund_issued',
        version: 1,
        producer: 'payment',
        traceId: req.traceId,
        idempotencyKey: `refund:${objectionId}`,
        payload: { refundId, paymentId, applicantId, objectionId, amountInr: pay.rows[0].amount_inr, gatewayRefundId: gwRefundId },
      });
      newlyRefunded = true;
    });

    await flushOutboxOnce(db, broker);
    const refund = await db.query('SELECT * FROM refunds WHERE objection_id = $1', [objectionId]);
    res.json({ refund: refund.rows[0] || null, newlyRefunded, traceId: req.traceId });
  });

  app.get('/api/payments/applicant/:applicantId', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden', traceId: req.traceId });
      return;
    }
    const [payments, refunds] = await Promise.all([
      db.query('SELECT * FROM payments WHERE applicant_id = $1 ORDER BY created_at DESC', [applicantId]),
      db.query('SELECT * FROM refunds WHERE applicant_id = $1 ORDER BY created_at DESC', [applicantId]),
    ]);
    res.json({ payments: payments.rows, refunds: refunds.rows, traceId: req.traceId });
  });

  app.get('/api/payments/summary', requireAuth(['BOARD_ADMIN']), async (req, res) => {
    const [payments, refunds] = await Promise.all([
      db.query('SELECT status, purpose, COUNT(*)::int AS count, COALESCE(SUM(amount_inr), 0)::int AS total_inr FROM payments GROUP BY status, purpose'),
      db.query('SELECT COUNT(*)::int AS count, COALESCE(SUM(amount_inr), 0)::int AS total_inr FROM refunds'),
    ]);
    res.json({ payments: payments.rows, refunds: refunds.rows[0], traceId: req.traceId });
  });

  return { app, outboxRelay };
}

async function settlePaymentPaid(
  db: DbClient,
  broker: BrokerAdapter,
  paymentId: string,
  gatewayTxnId: string,
  _source: string,
  traceId: string
): Promise<boolean> {
  let settled = false;
  await db.transaction(async (tx) => {
    const res = await tx.query<{ id: string; applicant_id: string; purpose: string; reference_id: string; amount_inr: number; status: string }>(
      'SELECT id, applicant_id, purpose, reference_id, amount_inr, status FROM payments WHERE id = $1 FOR UPDATE',
      [paymentId]
    );
    if (res.rows.length === 0) return;
    const p = res.rows[0];
    // Never downgrade PAID or REFUNDED!
    if (p.status === 'PAID' || p.status === 'REFUNDED' || p.status === 'WAIVED') {
      return;
    }

    await tx.query(
      "UPDATE payments SET status = 'PAID', gateway_txn_id = $2, updated_at = NOW() WHERE id = $1",
      [paymentId, gatewayTxnId]
    );
    await writeOutboxEvent(tx, {
      eventType: p.purpose === 'EXAM_FEE' ? 'payment.fee_paid' : 'payment.objection_paid',
      version: 1,
      producer: 'payment',
      traceId,
      idempotencyKey: `paid:${paymentId}`,
      payload: {
        paymentId,
        applicantId: p.applicant_id,
        amountInr: p.amount_inr,
        status: 'PAID',
        gatewayTxnId,
        referenceId: p.reference_id,
      },
    });
    settled = true;
  });

  if (settled) {
    await flushOutboxOnce(db, broker);
  }
  return settled;
}

async function reconcileWithGatewayStatus(
  db: DbClient,
  broker: BrokerAdapter,
  gatewayUrl: string,
  paymentId: string,
  traceId: string
): Promise<void> {
  try {
    const res = await fetch(`${gatewayUrl}/sim/payment/status/${paymentId}`, {
      headers: { 'x-trace-id': traceId },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return;
    const data = (await res.json()) as { status?: string; gatewayTxnId?: string };
    await db.query(
      `INSERT INTO payment_callbacks (id, payment_id, gateway_txn_id, status, source, raw_payload)
       VALUES ($1, $2, $3, $4, 'STATUS_POLL', $5::jsonb)`,
      [`poll-${randomUUID().slice(0, 8)}`, paymentId, data.gatewayTxnId || 'UNKNOWN', data.status || 'UNKNOWN', JSON.stringify(data)]
    );
    if (data.status === 'SUCCESS' && data.gatewayTxnId) {
      await settlePaymentPaid(db, broker, paymentId, data.gatewayTxnId, 'STATUS_POLL', traceId);
    }
  } catch {
    // Gateway temporarily unreachable; leave INITIATED so future retry or callback succeeds
  }
}
