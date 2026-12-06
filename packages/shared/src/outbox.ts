import { randomUUID } from 'crypto';
import type { DbClient, DbTx } from './db.js';
import type { BrokerAdapter } from './broker.js';
import type { EventEnvelope } from './types.js';

export const OUTBOX_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  payload JSONB NOT NULL,
  trace_id TEXT NOT NULL,
  producer TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox_events (published_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_events (
  consumer_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consumer_name, event_id)
);
`;

export async function writeOutboxEvent<T>(
  tx: DbTx,
  params: {
    eventType: string;
    version?: number;
    payload: T;
    traceId: string;
    producer: string;
    idempotencyKey?: string;
    occurredAt?: string;
  }
): Promise<string> {
  const id = `evt-${randomUUID()}`;
  const version = params.version ?? 1;
  const idempotencyKey = params.idempotencyKey || id;
  const occurredAt = params.occurredAt || new Date().toISOString();
  await tx.query(
    `INSERT INTO outbox_events (id, event_type, version, payload, trace_id, producer, idempotency_key, occurred_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
    [
      id,
      params.eventType,
      version,
      JSON.stringify(params.payload),
      params.traceId,
      params.producer,
      idempotencyKey,
      occurredAt,
    ]
  );
  return id;
}

export async function flushOutboxOnce(db: DbClient, broker: BrokerAdapter): Promise<number> {
  let flushed = 0;
  await db.transaction(async (tx) => {
    const res = await tx.query<{
      id: string;
      event_type: string;
      version: number;
      payload: unknown;
      trace_id: string;
      producer: string;
      idempotency_key: string;
      occurred_at: string;
    }>(
      `SELECT id, event_type, version, payload, trace_id, producer, idempotency_key, occurred_at
       FROM outbox_events
       WHERE published_at IS NULL
       ORDER BY occurred_at ASC
       LIMIT 100
       FOR UPDATE SKIP LOCKED`
    );

    for (const row of res.rows) {
      const parsedPayload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      const envelope: EventEnvelope = {
        eventId: row.id,
        eventType: row.event_type,
        version: Number(row.version),
        occurredAt: new Date(row.occurred_at).toISOString(),
        traceId: row.trace_id,
        producer: row.producer,
        idempotencyKey: row.idempotency_key,
        payload: parsedPayload,
      };
      await broker.publishEvent(envelope);
      await tx.query('UPDATE outbox_events SET published_at = NOW() WHERE id = $1', [row.id]);
      flushed++;
    }
  });
  return flushed;
}

export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private db: DbClient,
    private broker: BrokerAdapter,
    private intervalMs = 150
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      if (this.running) return;
      this.running = true;
      try {
        await flushOutboxOnce(this.db, this.broker);
      } catch (err) {
        console.error(`[OutboxRelay:${this.db.serviceName}] Error:`, err);
      } finally {
        this.running = false;
      }
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export async function withIdempotentConsumer(
  db: DbClient,
  consumerName: string,
  eventId: string,
  fn: (tx: DbTx) => Promise<void>
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const existing = await tx.query<{ event_id: string }>(
      'SELECT event_id FROM processed_events WHERE consumer_name = $1 AND event_id = $2',
      [consumerName, eventId]
    );
    if (existing.rows.length > 0) {
      return false; // Already processed
    }
    await fn(tx);
    await tx.query(
      'INSERT INTO processed_events (consumer_name, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [consumerName, eventId]
    );
    return true;
  });
}
