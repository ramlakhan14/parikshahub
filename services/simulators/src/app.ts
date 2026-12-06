import express, { type Express } from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import {
  traceMiddleware,
  verifyHmac,
  generateOmrSheetPng,
  type AnswerOption,
} from '../../../packages/shared/src/index.js';

export interface SimulatorState {
  payment: {
    timeoutMode: boolean;
    sendDuplicateCallback: boolean;
    callbackDisagreeWithStatus: boolean;
    charges: Map<string, { paymentId: string; applicantId: string; amountInr: number; status: 'SUCCESS' | 'FAILED'; gatewayTxnId: string; callbackUrl?: string }>;
    callbackLogs: Array<{ ts: string; paymentId: string; kind: string }>;
  };
  sms: {
    rateLimitPerSec: number;
    silentDropRate: number; // e.g., 0.02
    forceDropNextN: number;
    bucketTimestamps: number[];
    sentLogs: Array<{ ts: string; notifId: string; phone: string; vendorMsgId: string; silentlyDropped: boolean }>;
  };
  whatsapp: {
    receiptDelayMs: number;
    failMode: boolean;
    sentLogs: Array<{ ts: string; notifId: string; phone: string; vendorMsgId: string }>;
  };
  departments: {
    downDepartments: Set<string>;
    receivedWebhooks: Array<{
      ts: string;
      departmentId: string;
      revision: string;
      eventId: string;
      signatureValid: boolean;
      payload: unknown;
    }>;
  };
}

export function createSimulatorState(): SimulatorState {
  return {
    payment: {
      timeoutMode: false,
      sendDuplicateCallback: true,
      callbackDisagreeWithStatus: false,
      charges: new Map(),
      callbackLogs: [],
    },
    sms: {
      rateLimitPerSec: 100,
      silentDropRate: 0.02,
      forceDropNextN: 0,
      bucketTimestamps: [],
      sentLogs: [],
    },
    whatsapp: {
      receiptDelayMs: 60,
      failMode: false,
      sentLogs: [],
    },
    departments: {
      downDepartments: new Set(),
      receivedWebhooks: [],
    },
  };
}

export function createSimulatorsApp(state: SimulatorState = createSimulatorState()): Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));
  app.use(traceMiddleware('simulators'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'simulators' });
  });

  // Config & Fault Switches Control Panel API
  app.get('/sim/config', (_req, res) => {
    res.json({
      payment: {
        timeoutMode: state.payment.timeoutMode,
        sendDuplicateCallback: state.payment.sendDuplicateCallback,
        callbackDisagreeWithStatus: state.payment.callbackDisagreeWithStatus,
        chargesCount: state.payment.charges.size,
        callbackLogs: state.payment.callbackLogs.slice(-20),
      },
      sms: {
        rateLimitPerSec: state.sms.rateLimitPerSec,
        silentDropRate: state.sms.silentDropRate,
        forceDropNextN: state.sms.forceDropNextN,
        sentCount: state.sms.sentLogs.length,
        droppedCount: state.sms.sentLogs.filter((l) => l.silentlyDropped).length,
        recentLogs: state.sms.sentLogs.slice(-20),
      },
      whatsapp: {
        receiptDelayMs: state.whatsapp.receiptDelayMs,
        failMode: state.whatsapp.failMode,
        sentCount: state.whatsapp.sentLogs.length,
        recentLogs: state.whatsapp.sentLogs.slice(-20),
      },
      departments: {
        downDepartments: Array.from(state.departments.downDepartments),
        receivedCount: state.departments.receivedWebhooks.length,
        recentWebhooks: state.departments.receivedWebhooks.slice(-20),
      },
    });
  });

  app.post('/sim/config', (req, res) => {
    const b = req.body || {};
    if (b.payment) {
      if (typeof b.payment.timeoutMode === 'boolean') state.payment.timeoutMode = b.payment.timeoutMode;
      if (typeof b.payment.sendDuplicateCallback === 'boolean') state.payment.sendDuplicateCallback = b.payment.sendDuplicateCallback;
      if (typeof b.payment.callbackDisagreeWithStatus === 'boolean') state.payment.callbackDisagreeWithStatus = b.payment.callbackDisagreeWithStatus;
    }
    if (b.sms) {
      if (typeof b.sms.rateLimitPerSec === 'number') state.sms.rateLimitPerSec = b.sms.rateLimitPerSec;
      if (typeof b.sms.silentDropRate === 'number') state.sms.silentDropRate = b.sms.silentDropRate;
      if (typeof b.sms.forceDropNextN === 'number') state.sms.forceDropNextN = b.sms.forceDropNextN;
    }
    if (b.whatsapp) {
      if (typeof b.whatsapp.receiptDelayMs === 'number') state.whatsapp.receiptDelayMs = b.whatsapp.receiptDelayMs;
      if (typeof b.whatsapp.failMode === 'boolean') state.whatsapp.failMode = b.whatsapp.failMode;
    }
    if (b.departments) {
      if (Array.isArray(b.departments.downDepartments)) {
        state.departments.downDepartments = new Set(b.departments.downDepartments);
      }
      if (typeof b.departments.markDown === 'string') {
        state.departments.downDepartments.add(b.departments.markDown);
      }
      if (typeof b.departments.markUp === 'string') {
        state.departments.downDepartments.delete(b.departments.markUp);
      }
    }
    res.json({ ok: true });
  });

  // Payment Gateway Simulator
  app.post('/sim/payment/charge', async (req, res) => {
    const { paymentId, applicantId, amountInr, idempotencyKey, callbackUrl } = req.body as {
      paymentId: string;
      applicantId: string;
      amountInr: number;
      idempotencyKey?: string;
      callbackUrl?: string;
    };
    const existingCharge = Array.from(state.payment.charges.values()).find(
      (c) => (idempotencyKey && c.applicantId === applicantId && c.amountInr === amountInr && c.paymentId === paymentId) || c.paymentId === paymentId
    );
    if (existingCharge) {
      res.json({ status: existingCharge.status, gatewayTxnId: existingCharge.gatewayTxnId, idempotent: true });
      return;
    }
    const gatewayTxnId = `SIMGW-${randomUUID().slice(0, 8).toUpperCase()}`;
    state.payment.charges.set(paymentId, {
      paymentId,
      applicantId,
      amountInr,
      status: 'SUCCESS',
      gatewayTxnId,
      callbackUrl,
    });

    const fireCallback = async (cbStatus: 'SUCCESS' | 'FAILED', kind: string) => {
      if (!callbackUrl) return;
      state.payment.callbackLogs.push({ ts: new Date().toISOString(), paymentId, kind });
      try {
        await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-trace-id': req.traceId },
          body: JSON.stringify({ paymentId, gatewayTxnId, status: cbStatus }),
        });
      } catch {
        // Ignore callback delivery errors in simulator
      }
    };

    if (state.payment.timeoutMode) {
      // Simulate gateway timeout on sync call, then fire duplicate callbacks!
      const cbStatus = state.payment.callbackDisagreeWithStatus ? 'FAILED' : 'SUCCESS';
      setTimeout(() => void fireCallback(cbStatus, 'ASYNC_AFTER_TIMEOUT_1'), 80);
      if (state.payment.sendDuplicateCallback) {
        setTimeout(() => void fireCallback('SUCCESS', 'ASYNC_DUPLICATE_LATE'), 200);
      }
      setTimeout(() => {
        if (!res.headersSent) res.status(504).json({ error: 'Gateway timeout simulated' });
      }, 3000);
      return;
    }

    res.json({ status: 'SUCCESS', gatewayTxnId });
  });

  app.get('/sim/payment/status/:paymentId', (req, res) => {
    const charge = state.payment.charges.get(String(req.params.paymentId));
    if (!charge) {
      res.status(404).json({ status: 'NOT_FOUND' });
      return;
    }
    res.json({ paymentId: charge.paymentId, status: charge.status, gatewayTxnId: charge.gatewayTxnId });
  });

  app.post('/sim/payment/replay-callback', async (req, res) => {
    const { paymentId, callbackUrl, status } = req.body as {
      paymentId: string;
      callbackUrl: string;
      status?: 'SUCCESS' | 'FAILED';
    };
    const charge = state.payment.charges.get(paymentId);
    const gatewayTxnId = charge?.gatewayTxnId || `SIMGW-${randomUUID().slice(0, 8)}`;
    const cbRes = await fetch(callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trace-id': req.traceId },
      body: JSON.stringify({ paymentId, gatewayTxnId, status: status || 'SUCCESS' }),
    });
    const cbBody = await cbRes.json();
    state.payment.callbackLogs.push({ ts: new Date().toISOString(), paymentId, kind: 'MANUAL_REPLAY' });
    res.json({ replayed: true, callbackResponse: cbBody });
  });

  // SMS Vendor Simulator (100 msg/s limit + silent drop)
  app.post('/sim/sms/send', (req, res) => {
    const now = Date.now();
    state.sms.bucketTimestamps = state.sms.bucketTimestamps.filter((t) => now - t < 1000);
    if (state.sms.bucketTimestamps.length >= state.sms.rateLimitPerSec) {
      res.status(429).json({ error: 'SMS vendor rate limit exceeded (100 msg/sec)' });
      return;
    }
    state.sms.bucketTimestamps.push(now);

    const { notifId, phone, callbackUrl } = req.body as {
      notifId: string;
      phone: string;
      callbackUrl?: string;
    };
    const vendorMsgId = `SMSV-${randomUUID().slice(0, 8).toUpperCase()}`;

    let dropped = false;
    if (state.sms.forceDropNextN > 0) {
      state.sms.forceDropNextN--;
      dropped = true;
    } else if (Math.random() < state.sms.silentDropRate) {
      dropped = true;
    }

    state.sms.sentLogs.push({
      ts: new Date().toISOString(),
      notifId,
      phone,
      vendorMsgId,
      silentlyDropped: dropped,
    });

    if (!dropped && callbackUrl) {
      setTimeout(() => {
        void fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ notifId, status: 'DELIVERED' }),
        }).catch(() => undefined);
      }, 30);
    }

    // Vendor returns 202 Accepted EVEN when silently dropped!
    res.status(202).json({ accepted: true, vendorMsgId });
  });

  // WhatsApp Vendor Simulator (more reliable, delayed receipt)
  app.post('/sim/whatsapp/send', (req, res) => {
    if (state.whatsapp.failMode) {
      res.status(503).json({ error: 'WhatsApp vendor temporarily unavailable' });
      return;
    }
    const { notifId, phone, callbackUrl } = req.body as {
      notifId: string;
      phone: string;
      callbackUrl?: string;
    };
    const vendorMsgId = `WAV-${randomUUID().slice(0, 8).toUpperCase()}`;
    state.whatsapp.sentLogs.push({ ts: new Date().toISOString(), notifId, phone, vendorMsgId });

    if (callbackUrl) {
      setTimeout(() => {
        void fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ notifId, status: 'DELIVERED' }),
        }).catch(() => undefined);
      }, state.whatsapp.receiptDelayMs);
    }
    res.status(202).json({ accepted: true, vendorMsgId });
  });

  // Scanning Hub Synthetic OMR PNG Generator
  app.post('/sim/hub/generate-sheet', (req, res) => {
    const { applicantId, shiftId, answers, unreadable, corrupt } = req.body as {
      applicantId: string;
      shiftId: string;
      answers?: AnswerOption[];
      unreadable?: boolean;
      corrupt?: boolean;
    };
    const defaultAnswers: AnswerOption[] =
      answers || Array.from({ length: 150 }, (_, i) => (['A', 'B', 'C', 'D', ''] as AnswerOption[])[i % 5]);
    const buf = generateOmrSheetPng({ applicantId, shiftId, answers: defaultAnswers, unreadable, corrupt });
    res.json({
      applicantId,
      shiftId,
      imageBase64: buf.toString('base64'),
      bytes: buf.length,
    });
  });

  // Department Webhook Receiver Simulator
  app.post('/sim/departments/:departmentId/webhook', (req, res) => {
    const departmentId = String(req.params.departmentId);
    if (state.departments.downDepartments.has(departmentId)) {
      res.status(503).json({ error: `Department ${departmentId} server simulated DOWN` });
      return;
    }
    const sig = req.header('x-parikshahub-signature') || '';
    const revision = req.header('x-parikshahub-revision') || '1';
    const eventId = req.header('x-parikshahub-event-id') || '';
    const rawStr = JSON.stringify(req.body);
    const signatureValid = verifyHmac(rawStr, sig);

    state.departments.receivedWebhooks.push({
      ts: new Date().toISOString(),
      departmentId,
      revision,
      eventId,
      signatureValid,
      payload: req.body,
    });

    res.json({ received: true, departmentId, signatureValid, revision });
  });

  return app;
}
