import { createHash } from "node:crypto";
import {
  cfD1RateLimitCheck,
  cfD1RateLimitCheckBatch,
  cfD1RateLimitPeek,
  cfStoreGet,
  cfStorePut,
  getCloudStorageMode,
  usesCloudStorage,
} from "@/lib/storage/cf-store";

interface BucketState {
  timestamps: number[];
  expiresAt: number;
}

interface ActiveRunSlot {
  token: symbol;
  expiresAt: number;
}

interface LocalRateLimitState {
  buckets: Map<string, BucketState>;
  activeRuns: Map<string, ActiveRunSlot[]>;
  lastPrunedAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export interface RateLimitCheckEntry {
  key: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitBackend {
  check(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
  checkBatch?(entries: RateLimitCheckEntry[]): Promise<RateLimitResult[]>;
  peek(key: string, windowMs: number): Promise<number>;
}

const PRUNE_THRESHOLD = 512;
const PRUNE_INTERVAL_MS = 10_000;
const MAX_CAS_RETRIES = 5;

function getLocalState(): LocalRateLimitState {
  const holder = globalThis as typeof globalThis & {
    __offerhuntRateLimit?: LocalRateLimitState;
  };
  return (holder.__offerhuntRateLimit ??= {
    buckets: new Map(),
    activeRuns: new Map(),
    lastPrunedAt: 0,
  });
}

function getBackendHolder(): { customBackend: RateLimitBackend | null } {
  const holder = globalThis as typeof globalThis & {
    __offerhuntRateLimitBackend?: { customBackend: RateLimitBackend | null };
  };
  return (holder.__offerhuntRateLimitBackend ??= { customBackend: null });
}

function pruneExpiredBuckets(state: LocalRateLimitState, now: number): void {
  if (state.buckets.size < PRUNE_THRESHOLD) return;
  if (now - state.lastPrunedAt < PRUNE_INTERVAL_MS) return;
  state.lastPrunedAt = now;
  for (const [k, bucket] of state.buckets) {
    if (bucket.expiresAt <= now) {
      state.buckets.delete(k);
    }
  }
}

export class MemoryRateLimitBackend implements RateLimitBackend {
  async check(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const state = getLocalState();
    const now = Date.now();
    const cutoff = now - windowMs;

    pruneExpiredBuckets(state, now);

    let bucket = state.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [], expiresAt: now + windowMs };
      state.buckets.set(key, bucket);
    }

    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

    if (bucket.timestamps.length >= limit) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      bucket.expiresAt = Math.max(bucket.expiresAt, oldest + windowMs);
      return { allowed: false, retryAfterSec, remaining: 0 };
    }

    bucket.timestamps.push(now);
    bucket.expiresAt = Math.max(bucket.expiresAt, now + windowMs);
    return {
      allowed: true,
      retryAfterSec: 0,
      remaining: Math.max(0, limit - bucket.timestamps.length),
    };
  }

  async checkBatch(entries: RateLimitCheckEntry[]): Promise<RateLimitResult[]> {
    if (entries.length === 0) return [];
    const state = getLocalState();
    const now = Date.now();
    pruneExpiredBuckets(state, now);

    const prepared = entries.map((entry) => {
      const cutoff = now - entry.windowMs;
      let bucket = state.buckets.get(entry.key);
      if (!bucket) {
        bucket = { timestamps: [], expiresAt: now + entry.windowMs };
        state.buckets.set(entry.key, bucket);
      }
      bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
      const allowed = bucket.timestamps.length < entry.limit;
      return { entry, bucket, allowed };
    });

    const allAllowed = prepared.every((p) => p.allowed);
    return prepared.map(({ entry, bucket, allowed }) => {
      if (!allowed) {
        const oldest = bucket.timestamps[0] ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + entry.windowMs - now) / 1000));
        bucket.expiresAt = Math.max(bucket.expiresAt, oldest + entry.windowMs);
        return { allowed: false, retryAfterSec, remaining: 0 };
      }
      if (allAllowed) {
        bucket.timestamps.push(now);
        bucket.expiresAt = Math.max(bucket.expiresAt, now + entry.windowMs);
      }
      return {
        allowed: true,
        retryAfterSec: 0,
        remaining: Math.max(0, entry.limit - bucket.timestamps.length),
      };
    });
  }

  async peek(key: string, windowMs: number): Promise<number> {
    const state = getLocalState();
    const bucket = state.buckets.get(key);
    if (!bucket) return 0;
    const now = Date.now();
    const cutoff = now - windowMs;
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
    if (bucket.timestamps.length === 0) {
      if (bucket.expiresAt <= now) {
        state.buckets.delete(key);
      }
      return 0;
    }
    return bucket.timestamps.length;
  }
}

function toCloudBucketKey(key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 40);
  return `rl/${hash}`;
}

function parseCloudTimestamps(raw: string, cutoff: number): number[] {
  try {
    const parsed = JSON.parse(raw) as { timestamps?: unknown };
    if (!Array.isArray(parsed.timestamps)) return [];
    return parsed.timestamps.filter(
      (t): t is number => typeof t === "number" && Number.isFinite(t) && t > cutoff,
    );
  } catch {
    return [];
  }
}

export class CloudRateLimitBackend implements RateLimitBackend {
  private readonly fallback: RateLimitBackend;

  constructor(fallback: RateLimitBackend = memoryBackend) {
    this.fallback = fallback;
  }

  async check(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const storageKey = toCloudBucketKey(key);
    try {
      if (getCloudStorageMode() === "d1") {
        return await cfD1RateLimitCheck(storageKey, limit, windowMs);
      }
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const now = Date.now();
        const cutoff = now - windowMs;
        const existing = await cfStoreGet(storageKey);
        const timestamps = existing ? parseCloudTimestamps(existing.text, cutoff) : [];

        if (timestamps.length >= limit) {
          const oldest = timestamps[0] ?? now;
          const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
          return { allowed: false, retryAfterSec, remaining: 0 };
        }

        timestamps.push(now);
        const payload = JSON.stringify({
          timestamps,
          expiresAt: now + windowMs,
        });
        const saved = await cfStorePut(
          storageKey,
          payload,
          existing ? { expectedEtag: existing.etag } : { onlyIfMissing: true },
        );
        if (saved !== null) {
          return {
            allowed: true,
            retryAfterSec: 0,
            remaining: Math.max(0, limit - timestamps.length),
          };
        }
      }
      // Contention exhausted retries: fail closed briefly to prevent race-condition bypass
      return { allowed: false, retryAfterSec: 1, remaining: 0 };
    } catch (err) {
      console.error("[rate-limit] cloud store check failed, using local fallback:", err);
      return this.fallback.check(key, limit, windowMs);
    }
  }

  async checkBatch(entries: RateLimitCheckEntry[]): Promise<RateLimitResult[]> {
    if (entries.length === 0) return [];
    if (entries.length === 1) {
      const entry = entries[0];
      return [await this.check(entry.key, entry.limit, entry.windowMs)];
    }
    if (getCloudStorageMode() === "d1") {
      try {
        return await cfD1RateLimitCheckBatch(
          entries.map((entry) => ({
            key: toCloudBucketKey(entry.key),
            limit: entry.limit,
            windowMs: entry.windowMs,
          })),
        );
      } catch (err) {
        console.error("[rate-limit] cloud store batch check failed, using local fallback:", err);
        if (this.fallback.checkBatch) {
          return this.fallback.checkBatch(entries);
        }
        return Promise.all(
          entries.map((entry) => this.fallback.check(entry.key, entry.limit, entry.windowMs)),
        );
      }
    }
    return Promise.all(entries.map((entry) => this.check(entry.key, entry.limit, entry.windowMs)));
  }

  async peek(key: string, windowMs: number): Promise<number> {
    const storageKey = toCloudBucketKey(key);
    try {
      if (getCloudStorageMode() === "d1") {
        return await cfD1RateLimitPeek(storageKey, windowMs);
      }
      const existing = await cfStoreGet(storageKey);
      if (!existing) return 0;
      const cutoff = Date.now() - windowMs;
      return parseCloudTimestamps(existing.text, cutoff).length;
    } catch (err) {
      console.error("[rate-limit] cloud store peek failed, using local fallback:", err);
      return this.fallback.peek(key, windowMs);
    }
  }
}

const memoryBackend = new MemoryRateLimitBackend();
const cloudBackend = new CloudRateLimitBackend(memoryBackend);

export function setRateLimitBackend(backend: RateLimitBackend | null): void {
  getBackendHolder().customBackend = backend;
}

export function getRateLimitBackend(): RateLimitBackend {
  const custom = getBackendHolder().customBackend;
  if (custom) return custom;
  return usesCloudStorage() ? cloudBackend : memoryBackend;
}

export function resetLocalRateLimitStore(): void {
  const state = getLocalState();
  state.buckets.clear();
  state.activeRuns.clear();
  state.lastPrunedAt = 0;
}

export async function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  return getRateLimitBackend().check(key, limit, windowMs);
}

export async function checkRateLimits(
  entries: RateLimitCheckEntry[],
): Promise<RateLimitResult[]> {
  if (entries.length === 0) return [];
  const backend = getRateLimitBackend();
  if (backend.checkBatch) {
    return backend.checkBatch(entries);
  }
  return Promise.all(entries.map((entry) => backend.check(entry.key, entry.limit, entry.windowMs)));
}

export async function peekRateLimitCount(key: string, windowMs: number): Promise<number> {
  return getRateLimitBackend().peek(key, windowMs);
}

/**
 * Prevents a single workspace from stacking concurrent long-running LLM/Agent calls.
 * Auto-expires after ttlMs in case a request terminates unexpectedly.
 */
export function acquireRunSlot(
  workspaceId: string,
  ttlMs = 190_000,
  maxConcurrent = 1,
): (() => void) | null {
  const store = getLocalState();
  const now = Date.now();
  const cap = Math.max(1, Math.floor(maxConcurrent));
  const current = (store.activeRuns.get(workspaceId) ?? []).filter((slot) => slot.expiresAt > now);
  if (current.length >= cap) {
    if (current.length > 0) {
      store.activeRuns.set(workspaceId, current);
    } else {
      store.activeRuns.delete(workspaceId);
    }
    return null;
  }
  const slot: ActiveRunSlot = { token: Symbol("run-slot"), expiresAt: now + ttlMs };
  current.push(slot);
  store.activeRuns.set(workspaceId, current);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const active = store.activeRuns.get(workspaceId);
    if (!active) return;
    const remaining = active.filter((item) => item.token !== slot.token && item.expiresAt > Date.now());
    if (remaining.length > 0) {
      store.activeRuns.set(workspaceId, remaining);
    } else {
      store.activeRuns.delete(workspaceId);
    }
  };
}

export function buildRunSlotBusyResponse(workspaceCookie?: string | null): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Retry-After": "5",
  });
  if (workspaceCookie) headers.append("Set-Cookie", workspaceCookie);
  return new Response(
    JSON.stringify({
      error: "当前工作区已有正在执行的 AI 任务，请等待完成或取消后再试。",
      code: "RUN_IN_PROGRESS",
    }),
    { status: 429, headers },
  );
}
