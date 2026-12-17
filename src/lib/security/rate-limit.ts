interface BucketState {
  timestamps: number[];
}

interface RateLimitStore {
  buckets: Map<string, BucketState>;
  activeRuns: Map<string, number>;
}

const MAX_BUCKETS = 2000;

function getStore(): RateLimitStore {
  const holder = globalThis as typeof globalThis & { __offerhuntRateLimit?: RateLimitStore };
  return (holder.__offerhuntRateLimit ??= {
    buckets: new Map(),
    activeRuns: new Map(),
  });
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): RateLimitResult {
  const store = getStore();
  const now = Date.now();
  const cutoff = now - windowMs;

  let bucket = store.buckets.get(key);
  if (!bucket) {
    if (store.buckets.size >= MAX_BUCKETS) {
      const oldestKey = store.buckets.keys().next().value;
      if (oldestKey) store.buckets.delete(oldestKey);
    }
    bucket = { timestamps: [] };
    store.buckets.set(key, bucket);
  }

  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

  if (bucket.timestamps.length >= limit) {
    const oldest = bucket.timestamps[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { allowed: false, retryAfterSec, remaining: 0 };
  }

  bucket.timestamps.push(now);
  return {
    allowed: true,
    retryAfterSec: 0,
    remaining: Math.max(0, limit - bucket.timestamps.length),
  };
}

export function peekRateLimitCount(key: string, windowMs: number): number {
  const store = getStore();
  const bucket = store.buckets.get(key);
  if (!bucket) return 0;
  const cutoff = Date.now() - windowMs;
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
  return bucket.timestamps.length;
}

/**
 * Prevents a single workspace from stacking concurrent long-running LLM/Agent calls.
 * Auto-expires after ttlMs in case a request terminates unexpectedly.
 */
export function acquireRunSlot(workspaceId: string, ttlMs = 190_000): (() => void) | null {
  const store = getStore();
  const now = Date.now();
  const existing = store.activeRuns.get(workspaceId);
  if (existing && existing > now) {
    return null;
  }
  const expiresAt = now + ttlMs;
  store.activeRuns.set(workspaceId, expiresAt);
  return () => {
    if (store.activeRuns.get(workspaceId) === expiresAt) {
      store.activeRuns.delete(workspaceId);
    }
  };
}
