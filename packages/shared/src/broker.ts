import amqplib, { type Channel, type ChannelModel, type ConsumeMessage } from 'amqplib';
import { randomUUID } from 'crypto';
import type { EventEnvelope, JobEnvelope } from './types.js';

export type EventHandler<T = unknown> = (event: EventEnvelope<T>) => Promise<void>;
export type JobHandler<T = unknown> = (job: JobEnvelope<T>) => Promise<void>;

export interface BrokerStats {
  mode: 'rabbitmq' | 'memory';
  publishedEvents: number;
  enqueuedJobs: number;
  dlqCounts: Record<string, number>;
  queueDepths: Record<string, number>;
}

export interface BrokerAdapter {
  publishEvent<T>(event: EventEnvelope<T>): Promise<void>;
  subscribeEvent<T = unknown>(
    consumerName: string,
    routingPattern: string,
    handler: EventHandler<T>
  ): Promise<void>;
  enqueueJob<T>(
    queue: string,
    payload: T,
    opts?: { priority?: number; maxAttempts?: number; traceId?: string; idempotencyKey?: string }
  ): Promise<string>;
  consumeQueue<T = unknown>(
    queue: string,
    handler: JobHandler<T>,
    opts?: { prefetch?: number; consumerTag?: string }
  ): Promise<() => Promise<void>>;
  getDlqMessages(queue: string): Promise<Array<JobEnvelope | EventEnvelope>>;
  getStats(): BrokerStats;
  close(): Promise<void>;
}

function matchTopicPattern(pattern: string, routingKey: string): boolean {
  const pParts = pattern.split('.');
  const rParts = routingKey.split('.');
  let pi = 0;
  let ri = 0;
  while (pi < pParts.length && ri < rParts.length) {
    if (pParts[pi] === '#') {
      if (pi === pParts.length - 1) return true;
      pi++;
      while (ri < rParts.length && !matchTopicPattern(pParts.slice(pi).join('.'), rParts.slice(ri).join('.'))) {
        ri++;
      }
      return ri < rParts.length;
    }
    if (pParts[pi] !== '*' && pParts[pi] !== rParts[ri]) {
      return false;
    }
    pi++;
    ri++;
  }
  return pi === pParts.length && ri === rParts.length;
}

export class InMemoryBroker implements BrokerAdapter {
  private eventSubscribers: Array<{
    consumerName: string;
    pattern: string;
    handler: EventHandler<any>;
  }> = [];
  private queues = new Map<string, JobEnvelope[]>();
  private dlqs = new Map<string, Array<JobEnvelope | EventEnvelope>>();
  private consumers = new Map<
    string,
    Array<{ handler: JobHandler<any>; prefetch: number; active: number; stopped: boolean }>
  >();
  private publishedEvents = 0;
  private enqueuedJobs = 0;
  private seenConsumerKeys = new Set<string>();

  async publishEvent<T>(event: EventEnvelope<T>): Promise<void> {
    this.publishedEvents++;
    const routingKey = `${event.eventType}.v${event.version}`;
    const matching = this.eventSubscribers.filter((s) => matchTopicPattern(s.pattern, routingKey));
    for (const sub of matching) {
      const dedupeKey = `${sub.consumerName}:${event.eventId}`;
      if (this.seenConsumerKeys.has(dedupeKey)) continue;
      this.seenConsumerKeys.add(dedupeKey);
      // Dispatch asynchronously so publishers don't block like real broker
      setImmediate(async () => {
        try {
          await sub.handler(event);
        } catch (err) {
          this.seenConsumerKeys.delete(dedupeKey);
          const dlqKey = `events.${sub.consumerName}.dlq`;
          const list = this.dlqs.get(dlqKey) || [];
          list.push(event);
          this.dlqs.set(dlqKey, list);
          console.error(`[InMemoryBroker] Event handler failed (${sub.consumerName}, ${routingKey}):`, err);
        }
      });
    }
  }

  async subscribeEvent<T = unknown>(
    consumerName: string,
    routingPattern: string,
    handler: EventHandler<T>
  ): Promise<void> {
    this.eventSubscribers.push({ consumerName, pattern: routingPattern, handler });
  }

  async enqueueJob<T>(
    queue: string,
    payload: T,
    opts?: { priority?: number; maxAttempts?: number; traceId?: string; idempotencyKey?: string }
  ): Promise<string> {
    this.enqueuedJobs++;
    const job: JobEnvelope<T> = {
      jobId: `job-${randomUUID()}`,
      queue,
      priority: opts?.priority ?? 1,
      attempts: 0,
      maxAttempts: opts?.maxAttempts ?? 4,
      traceId: opts?.traceId || `tr-${randomUUID()}`,
      idempotencyKey: opts?.idempotencyKey || randomUUID(),
      payload,
      createdAt: new Date().toISOString(),
    };
    const q = this.queues.get(queue) || [];
    q.push(job);
    // Higher priority first, FIFO within same priority
    q.sort((a, b) => b.priority - a.priority);
    this.queues.set(queue, q);
    this.drainQueue(queue);
    return job.jobId;
  }

  async consumeQueue<T = unknown>(
    queue: string,
    handler: JobHandler<T>,
    opts?: { prefetch?: number }
  ): Promise<() => Promise<void>> {
    const entry = {
      handler,
      prefetch: opts?.prefetch ?? 4,
      active: 0,
      stopped: false,
    };
    const list = this.consumers.get(queue) || [];
    list.push(entry);
    this.consumers.set(queue, list);
    this.drainQueue(queue);

    return async () => {
      entry.stopped = true;
    };
  }

  private drainQueue(queue: string): void {
    const q = this.queues.get(queue);
    const list = this.consumers.get(queue);
    if (!q || q.length === 0 || !list || list.length === 0) return;

    for (const consumer of list) {
      if (consumer.stopped) continue;
      while (consumer.active < consumer.prefetch && q.length > 0) {
        const job = q.shift()!;
        consumer.active++;
        setImmediate(async () => {
          try {
            job.attempts++;
            await consumer.handler(job);
          } catch (err) {
            if (job.attempts < job.maxAttempts) {
              const backoffMs = Math.min(200 * Math.pow(2, job.attempts - 1), 2000);
              setTimeout(() => {
                const retryQ = this.queues.get(queue) || [];
                retryQ.push(job);
                retryQ.sort((a, b) => b.priority - a.priority);
                this.queues.set(queue, retryQ);
                this.drainQueue(queue);
              }, backoffMs);
            } else {
              const dlq = this.dlqs.get(queue) || [];
              dlq.push(job);
              this.dlqs.set(queue, dlq);
              console.error(`[InMemoryBroker] Job moved to DLQ (${queue}, ${job.jobId}):`, err);
            }
          } finally {
            consumer.active--;
            this.drainQueue(queue);
          }
        });
      }
    }
  }

  async getDlqMessages(queue: string): Promise<Array<JobEnvelope | EventEnvelope>> {
    return [...(this.dlqs.get(queue) || [])];
  }

  getStats(): BrokerStats {
    const dlqCounts: Record<string, number> = {};
    for (const [k, v] of this.dlqs.entries()) dlqCounts[k] = v.length;
    const queueDepths: Record<string, number> = {};
    for (const [k, v] of this.queues.entries()) queueDepths[k] = v.length;
    return {
      mode: 'memory',
      publishedEvents: this.publishedEvents,
      enqueuedJobs: this.enqueuedJobs,
      dlqCounts,
      queueDepths,
    };
  }

  async close(): Promise<void> {
    for (const list of this.consumers.values()) {
      for (const c of list) c.stopped = true;
    }
  }
}

export class RabbitMqBroker implements BrokerAdapter {
  private url: string;
  private conn: ChannelModel | null = null;
  private ch: Channel | null = null;
  private readonly eventExchange = 'parikshahub.events';
  private readonly dlxExchange = 'parikshahub.dlx';
  private publishedEvents = 0;
  private enqueuedJobs = 0;
  private dlqs = new Map<string, Array<JobEnvelope | EventEnvelope>>();

  constructor(url: string) {
    this.url = url;
  }

  private async ensureChannel(): Promise<Channel> {
    if (this.ch) return this.ch;
    this.conn = await amqplib.connect(this.url);
    this.ch = await this.conn.createChannel();
    await this.ch.assertExchange(this.eventExchange, 'topic', { durable: true });
    await this.ch.assertExchange(this.dlxExchange, 'direct', { durable: true });
    return this.ch;
  }

  async publishEvent<T>(event: EventEnvelope<T>): Promise<void> {
    const ch = await this.ensureChannel();
    const routingKey = `${event.eventType}.v${event.version}`;
    ch.publish(this.eventExchange, routingKey, Buffer.from(JSON.stringify(event)), {
      persistent: true,
      messageId: event.eventId,
      headers: { traceId: event.traceId, version: event.version },
    });
    this.publishedEvents++;
  }

  async subscribeEvent<T = unknown>(
    consumerName: string,
    routingPattern: string,
    handler: EventHandler<T>
  ): Promise<void> {
    const ch = await this.ensureChannel();
    const qName = `events.${consumerName}`;
    const dlqName = `${qName}.dlq`;
    await ch.assertQueue(dlqName, { durable: true });
    await ch.bindQueue(dlqName, this.dlxExchange, qName);
    await ch.assertQueue(qName, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': this.dlxExchange,
        'x-dead-letter-routing-key': qName,
      },
    });
    await ch.bindQueue(qName, this.eventExchange, routingPattern);
    await ch.prefetch(10);
    await ch.consume(qName, async (msg: ConsumeMessage | null) => {
      if (!msg) return;
      try {
        const event = JSON.parse(msg.content.toString('utf8')) as EventEnvelope<T>;
        await handler(event);
        ch.ack(msg);
      } catch (err) {
        console.error(`[RabbitMQ] Event handler failed (${qName}):`, err);
        ch.nack(msg, false, false);
      }
    });
  }

  async enqueueJob<T>(
    queue: string,
    payload: T,
    opts?: { priority?: number; maxAttempts?: number; traceId?: string; idempotencyKey?: string }
  ): Promise<string> {
    const ch = await this.ensureChannel();
    const dlqName = `${queue}.dlq`;
    await ch.assertQueue(dlqName, { durable: true });
    await ch.bindQueue(dlqName, this.dlxExchange, queue);
    await ch.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-max-priority': 10,
        'x-dead-letter-exchange': this.dlxExchange,
        'x-dead-letter-routing-key': queue,
      },
    });
    const job: JobEnvelope<T> = {
      jobId: `job-${randomUUID()}`,
      queue,
      priority: opts?.priority ?? 1,
      attempts: 0,
      maxAttempts: opts?.maxAttempts ?? 4,
      traceId: opts?.traceId || `tr-${randomUUID()}`,
      idempotencyKey: opts?.idempotencyKey || randomUUID(),
      payload,
      createdAt: new Date().toISOString(),
    };
    ch.sendToQueue(queue, Buffer.from(JSON.stringify(job)), {
      persistent: true,
      priority: Math.min(Math.max(job.priority, 0), 10),
      messageId: job.jobId,
    });
    this.enqueuedJobs++;
    return job.jobId;
  }

  async consumeQueue<T = unknown>(
    queue: string,
    handler: JobHandler<T>,
    opts?: { prefetch?: number }
  ): Promise<() => Promise<void>> {
    const ch = await this.ensureChannel();
    const dlqName = `${queue}.dlq`;
    await ch.assertQueue(dlqName, { durable: true });
    await ch.bindQueue(dlqName, this.dlxExchange, queue);
    await ch.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-max-priority': 10,
        'x-dead-letter-exchange': this.dlxExchange,
        'x-dead-letter-routing-key': queue,
      },
    });
    await ch.prefetch(opts?.prefetch ?? 4);
    const { consumerTag } = await ch.consume(queue, async (msg: ConsumeMessage | null) => {
      if (!msg) return;
      const job = JSON.parse(msg.content.toString('utf8')) as JobEnvelope<T>;
      try {
        job.attempts++;
        await handler(job);
        ch.ack(msg);
      } catch (err) {
        if (job.attempts < job.maxAttempts) {
          const backoffMs = Math.min(200 * Math.pow(2, job.attempts - 1), 3000);
          setTimeout(() => {
            ch.sendToQueue(queue, Buffer.from(JSON.stringify(job)), {
              persistent: true,
              priority: Math.min(Math.max(job.priority, 0), 10),
              messageId: job.jobId,
            });
            ch.ack(msg);
          }, backoffMs);
        } else {
          const dlq = this.dlqs.get(queue) || [];
          dlq.push(job);
          this.dlqs.set(queue, dlq);
          console.error(`[RabbitMQ] Job to DLQ (${queue}, ${job.jobId}):`, err);
          ch.nack(msg, false, false);
        }
      }
    });
    return async () => {
      await ch.cancel(consumerTag);
    };
  }

  async getDlqMessages(queue: string): Promise<Array<JobEnvelope | EventEnvelope>> {
    return [...(this.dlqs.get(queue) || [])];
  }

  getStats(): BrokerStats {
    const dlqCounts: Record<string, number> = {};
    for (const [k, v] of this.dlqs.entries()) dlqCounts[k] = v.length;
    return {
      mode: 'rabbitmq',
      publishedEvents: this.publishedEvents,
      enqueuedJobs: this.enqueuedJobs,
      dlqCounts,
      queueDepths: {},
    };
  }

  async close(): Promise<void> {
    if (this.ch) await this.ch.close();
    if (this.conn) await this.conn.close();
  }
}

let sharedInMemoryBroker: InMemoryBroker | null = null;

export function createBrokerAdapter(rabbitmqUrl?: string): BrokerAdapter {
  const url = rabbitmqUrl || process.env.RABBITMQ_URL;
  if (!url || process.env.RUNTIME_MODE === 'local') {
    if (!sharedInMemoryBroker) sharedInMemoryBroker = new InMemoryBroker();
    return sharedInMemoryBroker;
  }
  return new RabbitMqBroker(url);
}
