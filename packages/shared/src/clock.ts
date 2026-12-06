import type { CacheAdapter } from './cache.js';

const CLOCK_CACHE_KEY = 'system:simulated_clock_iso';

let inProcessClockOverride: string | null = null;

export async function getSystemTime(cache?: CacheAdapter): Promise<Date> {
  if (cache) {
    const cached = await cache.get(CLOCK_CACHE_KEY);
    if (cached) return new Date(cached);
  }
  if (inProcessClockOverride) return new Date(inProcessClockOverride);
  return new Date();
}

export async function setSystemTime(isoTimestamp: string | null, cache?: CacheAdapter): Promise<void> {
  inProcessClockOverride = isoTimestamp;
  if (cache) {
    if (isoTimestamp) {
      await cache.set(CLOCK_CACHE_KEY, isoTimestamp);
    } else {
      await cache.del(CLOCK_CACHE_KEY);
    }
  }
}
