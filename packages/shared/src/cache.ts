import Redis from 'ioredis';

export interface CacheAdapter {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  getJson<T>(key: string): Promise<T | null>;
  setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  consumeRateLimit(key: string, limitPerSecond: number): Promise<boolean>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export class RedisCacheAdapter implements CacheAdapter {
  private client: Redis;

  constructor(redisUrl: string) {
    this.client = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: true });
  }

  async connect(): Promise<void> {
    if (this.client.status === 'wait') {
      await this.client.connect();
    }
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds && ttlSeconds > 0) {
      await this.client.set(key, value, 'EX', ttlSeconds);
    } else {
      await this.client.set(key, value);
    }
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  async setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.set(key, JSON.stringify(value), ttlSeconds);
  }

  async consumeRateLimit(key: string, limitPerSecond: number): Promise<boolean> {
    const secBucket = Math.floor(Date.now() / 1000);
    const bucketKey = `rl:${key}:${secBucket}`;
    const count = await this.client.incr(bucketKey);
    if (count === 1) {
      await this.client.expire(bucketKey, 3);
    }
    return count <= limitPerSecond;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.client.ping();
      return res === 'PONG';
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}

export class InMemoryCacheAdapter implements CacheAdapter {
  private store = new Map<string, { value: string; expiresAt: number | null }>();
  private rateBuckets = new Map<string, number>();

  async get(key: string): Promise<string | null> {
    const item = this.store.get(key);
    if (!item) return null;
    if (item.expiresAt !== null && Date.now() > item.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return item.value;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : null;
    this.store.set(key, { value, expiresAt });
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  async setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.set(key, JSON.stringify(value), ttlSeconds);
  }

  async consumeRateLimit(key: string, limitPerSecond: number): Promise<boolean> {
    const secBucket = Math.floor(Date.now() / 1000);
    const bucketKey = `rl:${key}:${secBucket}`;
    const next = (this.rateBuckets.get(bucketKey) || 0) + 1;
    this.rateBuckets.set(bucketKey, next);
    // Prune old buckets occasionally
    if (this.rateBuckets.size > 200) {
      const cutoff = `rl:${key}:${secBucket - 5}`;
      for (const k of this.rateBuckets.keys()) {
        if (k.startsWith(`rl:${key}:`) && k < cutoff) this.rateBuckets.delete(k);
      }
    }
    return next <= limitPerSecond;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.store.clear();
  }
}

let sharedInMemoryCache: InMemoryCacheAdapter | null = null;

export async function createCacheAdapter(redisUrl?: string): Promise<CacheAdapter> {
  const url = redisUrl || process.env.REDIS_URL;
  if (!url || process.env.RUNTIME_MODE === 'local') {
    if (!sharedInMemoryCache) sharedInMemoryCache = new InMemoryCacheAdapter();
    return sharedInMemoryCache;
  }
  const adapter = new RedisCacheAdapter(url);
  await adapter.connect();
  return adapter;
}
