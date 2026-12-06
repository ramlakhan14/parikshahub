import {
  type DbClient,
  type BrokerAdapter,
  type CacheAdapter,
  type ObjectStoreAdapter,
  logWithTrace,
} from '../packages/shared/src/index.js';
import { processAdmitCardJob, runDeterministicAllocation } from '../services/allocation/src/app.js';
import { ingestSheetById, scoreSheetForKeyVersion } from '../services/scanning-scoring/src/app.js';
import {
  dispatchCandidateNotification,
  deliverDepartmentWebhook,
  runSilentDropFallbackSweep,
} from '../services/notification/src/app.js';

export async function startAllocationWorker(deps: {
  db: DbClient;
  broker: BrokerAdapter;
  prefetch?: number;
}): Promise<() => Promise<void>> {
  return deps.broker.consumeQueue<{ resetExisting?: boolean }>(
    'allocation_run',
    async (job) => {
      const res = await runDeterministicAllocation(deps.db, deps.broker, job.traceId, {
        resetExisting: !!job.payload?.resetExisting,
      });
      logWithTrace('allocation-worker', job.traceId, 'Completed queued allocation run', res);
    },
    { prefetch: deps.prefetch ?? 1 }
  );
}

export async function startAdmitCardWorker(deps: {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  storage: ObjectStoreAdapter;
  verifyBaseUrl?: string;
  prefetch?: number;
}): Promise<() => Promise<void>> {
  const verifyBaseUrl = deps.verifyBaseUrl || process.env.PUBLIC_API_URL || 'http://localhost:3000';
  return deps.broker.consumeQueue<{ jobId: string; applicantId: string; reason: string }>(
    'admit_card_generate',
    async (job) => {
      const { jobId, applicantId, reason } = job.payload;
      await deps.db.query(
        "UPDATE admit_card_jobs SET status = 'PROCESSING', attempts = attempts + 1, updated_at = NOW() WHERE id = $1",
        [jobId]
      );
      await processAdmitCardJob(deps.db, deps.broker, deps.cache, deps.storage, {
        jobId,
        applicantId,
        reason,
        verifyBaseUrl,
        traceId: job.traceId,
      });
      logWithTrace('admit-card-worker', job.traceId, 'Generated admit card', { applicantId, jobId, priority: job.priority });
    },
    { prefetch: deps.prefetch ?? 4 }
  );
}

export async function startScanIngestWorker(deps: {
  db: DbClient;
  broker: BrokerAdapter;
  storage: ObjectStoreAdapter;
  prefetch?: number;
}): Promise<() => Promise<void>> {
  return deps.broker.consumeQueue<{ sheetId: string }>(
    'scan_ingest',
    async (job) => {
      const res = await ingestSheetById(deps.db, deps.broker, deps.storage, job.payload.sheetId, job.traceId);
      logWithTrace('scan-ingest-worker', job.traceId, 'Ingested scan sheet', { sheetId: job.payload.sheetId, ...res });
    },
    { prefetch: deps.prefetch ?? 6 }
  );
}

export async function startScoringWorker(deps: {
  db: DbClient;
  broker: BrokerAdapter;
  prefetch?: number;
}): Promise<() => Promise<void>> {
  return deps.broker.consumeQueue<{ sheetId: string; keyVersion: number; runId?: string }>(
    'score_sheet',
    async (job) => {
      const { sheetId, keyVersion, runId } = job.payload;
      const didScore = await scoreSheetForKeyVersion(deps.db, sheetId, keyVersion, runId);
      if (runId) {
        const pending = await deps.db.query<{ total_sheets: number; scored_sheets: number }>(
          'SELECT total_sheets, scored_sheets FROM scoring_runs WHERE id = $1',
          [runId]
        );
        if (pending.rows[0] && pending.rows[0].scored_sheets >= pending.rows[0].total_sheets) {
          await deps.db.query("UPDATE scoring_runs SET status = 'COMPLETED', updated_at = NOW() WHERE id = $1", [runId]);
        }
      }
      logWithTrace('scoring-worker', job.traceId, 'Scored sheet', { sheetId, keyVersion, didScore });
    },
    { prefetch: deps.prefetch ?? 8 }
  );
}

export async function startNotificationWorker(deps: {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  simulatorsUrl?: string;
  enableFallbackSweeper?: boolean;
}): Promise<() => Promise<void>> {
  const simUrl = deps.simulatorsUrl || process.env.SIMULATORS_URL || 'http://localhost:4006';

  const stopCand = await deps.broker.consumeQueue<{
    notifId: string;
    candidateId: string;
    eventType: string;
    revisionId: string;
    channel: 'SMS' | 'WHATSAPP';
    message: string;
  }>(
    'notify_candidate',
    async (job) => {
      await dispatchCandidateNotification(deps.db, deps.cache, simUrl, {
        ...job.payload,
        traceId: job.traceId,
      });
    },
    { prefetch: 10 }
  );

  const stopDept = await deps.broker.consumeQueue<{ deliveryId: string }>(
    'notify_department',
    async (job) => {
      const res = await deliverDepartmentWebhook(deps.db, job.payload.deliveryId, job.traceId);
      if (!res.delivered) {
        throw new Error(`Department delivery failed: ${res.error}`);
      }
    },
    { prefetch: 4 }
  );

  let sweepTimer: NodeJS.Timeout | null = null;
  if (deps.enableFallbackSweeper !== false) {
    sweepTimer = setInterval(() => {
      void runSilentDropFallbackSweep(deps.db, deps.broker, 500).catch(() => undefined);
    }, 500);
  }

  return async () => {
    if (sweepTimer) clearInterval(sweepTimer);
    await stopCand();
    await stopDept();
  };
}
