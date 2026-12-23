import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, before, beforeEach, describe, it } from "node:test";
import { getRateLimitKeys, guardApiRequest, type RateLimitProfile } from "@/lib/security/access";
import {
  ACCOUNT_CACHE_TTL_MS,
  buildAccountSessionCookie,
  getAccountById,
  resetAccountCache,
  updateAccountTier,
  type AccountRecord,
} from "@/lib/security/accounts";
import { resetLocalRateLimitStore } from "@/lib/security/rate-limit";
import { getDefaultTier } from "@/lib/security/tiers";

const cfContextALS = new AsyncLocalStorage<Record<string, unknown>>();
Object.defineProperty(globalThis, Symbol.for("__cloudflare-context__"), {
  configurable: true,
  get() {
    return cfContextALS.getStore();
  },
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Etag = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const toCloudRlKey = (key: string) =>
  `rl/${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;

interface D1AuditEvent {
  table: "kv_blobs" | "rate_limit_counters";
  op: "get" | "put" | "batch";
  key: string;
  wave: number;
}

function createInstrumentedD1(options?: { rttMs?: number }) {
  const rows = new Map<string, { value: string; etag: string }>();
  const rlDb = new DatabaseSync(":memory:");
  rlDb.exec(`
    CREATE TABLE IF NOT EXISTS rate_limit_counters (
      key TEXT PRIMARY KEY,
      window_start INTEGER NOT NULL,
      count INTEGER NOT NULL,
      prev_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_expires_at
      ON rate_limit_counters (expires_at);
  `);

  const events: D1AuditEvent[] = [];
  const rttMs = options?.rttMs ?? 0;
  let inFlight = 0;
  let currentWave = 0;
  let completedWaves = 0;
  let lastCompletedWave = 0;

  async function trackOp<T>(
    table: "kv_blobs" | "rate_limit_counters",
    op: "get" | "put" | "batch",
    key: string,
    fn: () => T,
  ): Promise<T> {
    if (inFlight === 0) {
      currentWave += 1;
    }
    const wave = currentWave;
    events.push({ table, op, key, wave });
    inFlight += 1;
    try {
      if (rttMs > 0) await sleep(rttMs);
      const result = fn();
      if (wave > lastCompletedWave) {
        completedWaves += 1;
        lastCompletedWave = wave;
      }
      return result;
    } finally {
      inFlight -= 1;
    }
  }

  interface MockPreparedStmt {
    __sql: string;
    __params: () => unknown[];
    bind(...values: unknown[]): MockPreparedStmt;
    first<T>(): Promise<T | null>;
    all<T>(): Promise<{ results: T[] }>;
    run(): Promise<{ success: boolean; meta?: { changes: number } }>;
  }

  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt: MockPreparedStmt = {
        __sql: sql,
        __params: () => params,
        bind(...values: unknown[]) {
          params = values;
          return stmt;
        },
        async first<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm === "SELECT value, etag FROM kv_blobs WHERE key = ?") {
            const [key] = params as [string];
            return trackOp("kv_blobs", "get", key, () => {
              const row = rows.get(key);
              return (row ? { value: row.value, etag: row.etag } : null) as unknown as T;
            });
          }
          if (norm.includes("rate_limit_counters")) {
            const key = typeof params[0] === "string" ? params[0] : "rl";
            const op: "get" | "put" = norm.startsWith("SELECT") ? "get" : "put";
            return trackOp("rate_limit_counters", op, key, () => {
              const row = rlDb.prepare(sql).get(...(params as SQLInputValue[]));
              return (row ?? null) as unknown as T;
            });
          }
          throw new Error(`Unexpected D1 first() SQL: ${norm}`);
        },
        async all<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm.includes("rate_limit_counters")) {
            const key = typeof params[0] === "string" ? params[0] : "rl";
            const op: "get" | "put" = norm.startsWith("SELECT") ? "get" : "put";
            return trackOp("rate_limit_counters", op, key, () => {
              const results = rlDb.prepare(sql).all(...(params as SQLInputValue[])) as T[];
              return { results };
            });
          }
          return { results: [] as T[] };
        },
        async run() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm.includes("rate_limit_counters")) {
            const key = typeof params[0] === "string" ? params[0] : "rl";
            if (norm.startsWith("DELETE FROM rate_limit_counters")) {
              const res = rlDb.prepare(sql).run(...(params as SQLInputValue[]));
              return { success: true, meta: { changes: Number(res.changes ?? 0) } };
            }
            return trackOp("rate_limit_counters", "put", key, () => {
              const res = rlDb.prepare(sql).run(...(params as SQLInputValue[]));
              return { success: true, meta: { changes: Number(res.changes ?? 0) } };
            });
          }
          if (norm.startsWith("INSERT INTO kv_blobs")) {
            const [key, value, etag] = params as [string, string, string];
            return trackOp("kv_blobs", "put", key, () => {
              rows.set(key, { value, etag });
              return { success: true, meta: { changes: 1 } };
            });
          }
          throw new Error(`Unexpected D1 run() SQL: ${norm}`);
        },
      };
      return stmt;
    },
    async batch<T>(stmts: MockPreparedStmt[]) {
      return trackOp("rate_limit_counters", "batch", "rl:batch", () =>
        stmts.map((stmt) => {
          const norm = stmt.__sql.replace(/\s+/g, " ").trim();
          const p = stmt.__params() as SQLInputValue[];
          if (norm.includes("RETURNING") || norm.startsWith("SELECT")) {
            const results = rlDb.prepare(stmt.__sql).all(...p) as T[];
            return { results, success: true };
          }
          const res = rlDb.prepare(stmt.__sql).run(...p);
          return { results: [] as T[], success: true, meta: { changes: Number(res.changes ?? 0) } };
        }),
      );
    },
  };

  return {
    env: { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
    seedAccount(account: AccountRecord) {
      const text = JSON.stringify(account);
      rows.set(`accounts/by-id/${account.id}.json`, { value: text, etag: sha256Etag(text) });
    },
    deleteAccount(accountId: string) {
      rows.delete(`accounts/by-id/${accountId}.json`);
    },
    seedRateLimit(storageKey: string, count: number, windowMs: number, now = Date.now()) {
      const windowStart = Math.floor(now / windowMs) * windowMs;
      rlDb
        .prepare(
          "INSERT INTO rate_limit_counters (key, window_start, count, prev_count, expires_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count, prev_count = 0, expires_at = excluded.expires_at",
        )
        .run(storageKey, windowStart, count, windowStart + windowMs * 2);
    },
    get events() {
      return events;
    },
    get completedWaves() {
      return completedWaves;
    },
    resetTrace() {
      events.length = 0;
      inFlight = 0;
      currentWave = 0;
      completedWaves = 0;
      lastCompletedWave = 0;
    },
    close() {
      rlDb.close();
    },
  };
}

function makeAccount(
  id: string,
  workspaceId: string,
  tier: AccountRecord["tier"] = "pro",
): AccountRecord {
  const now = Date.now();
  return {
    id,
    email: `${id}@example.test`,
    name: "Cache Test User",
    passwordHash: "0".repeat(64),
    passwordSalt: "1".repeat(32),
    tier,
    workspaceId,
    createdAt: now,
    updatedAt: now,
  };
}

function makeReq(cookie: string, ip = "198.51.100.42"): Request {
  return new Request("https://example.test/api/store", {
    headers: {
      cookie,
      "x-forwarded-for": ip,
    },
  });
}

function runInCf<T>(env: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  return cfContextALS.run(
    {
      env,
      ctx: {
        waitUntil(p: Promise<unknown>) {
          void p.catch(() => undefined);
        },
      },
    },
    fn,
  );
}

describe("guardApiRequest isolate account cache & parallel cold-miss checks", () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
  const prevTrustProxy = process.env.OFFERHUNT_TRUST_PROXY;
  const prevInviteCodes = process.env.OFFERHUNT_INVITE_CODES;

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = "test-guard-account-cache-secret-0123456789abcdef";
    process.env.OFFERHUNT_TRUST_PROXY = "1";
    delete process.env.OFFERHUNT_INVITE_CODES;
  });

  beforeEach(() => {
    resetAccountCache();
    resetLocalRateLimitStore();
  });

  after(() => {
    resetAccountCache();
    resetLocalRateLimitStore();
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    if (prevTrustProxy === undefined) delete process.env.OFFERHUNT_TRUST_PROXY;
    else process.env.OFFERHUNT_TRUST_PROXY = prevTrustProxy;
    if (prevInviteCodes === undefined) delete process.env.OFFERHUNT_INVITE_CODES;
    else process.env.OFFERHUNT_INVITE_CODES = prevInviteCodes;
  });

  it("executes 1 D1 round-trip (rate_limit_counters only) on warm-isolate requests across store, telemetry, upload, and ai", async () => {
    const d1 = createInstrumentedD1({ rttMs: 5 });
    const acct = makeAccount("a0b1c2d3e4f50617", "ws0000000000000000000101", "pro");
    d1.seedAccount(acct);
    const cookie = buildAccountSessionCookie(acct).split(";")[0]!;

    try {
      await runInCf(d1.env, async () => {
        // Prime isolate cache with one initial request
        const cold = await guardApiRequest(makeReq(cookie), { rateLimit: "store" });
        assert.equal(cold.ok, true);
        assert.equal(cold.accountId, acct.id);
        assert.equal(cold.tier, "pro");

        // Warm-isolate repeat across all 4 rate-limit profiles
        const profiles: RateLimitProfile[] = ["store", "telemetry", "upload", "ai"];
        for (const profile of profiles) {
          d1.resetTrace();
          const res = await guardApiRequest(makeReq(cookie), { rateLimit: profile });
          assert.equal(res.ok, true, `Expected warm ${profile} guard to succeed`);
          assert.equal(res.accountId, acct.id);
          assert.equal(res.tier, "pro");
          assert.equal(
            d1.events.filter((e) => e.table === "kv_blobs").length,
            0,
            `Warm ${profile} request must not read kv_blobs`,
          );
          assert.equal(
            d1.events.filter((e) => e.table === "rate_limit_counters").length,
            1,
            `Warm ${profile} request must execute exactly 1 rate_limit_counters round-trip`,
          );
          assert.equal(
            d1.completedWaves,
            1,
            `Warm ${profile} request must complete in 1 D1 wave`,
          );
        }
      });
    } finally {
      d1.close();
    }
  });

  it("overlaps kv_blobs and rate_limit_counters in 1 parallel wave on cold misses for store and telemetry, while keeping ai and upload tier-verified first", async () => {
    const d1 = createInstrumentedD1({ rttMs: 15 });
    const acct = makeAccount("b1c2d3e4f5061728", "ws0000000000000000000102", "ultra");
    d1.seedAccount(acct);
    const cookie = buildAccountSessionCookie(acct).split(";")[0]!;

    try {
      await runInCf(d1.env, async () => {
        for (const profile of ["store", "telemetry"] as const) {
          resetAccountCache();
          d1.resetTrace();

          const res = await guardApiRequest(makeReq(cookie), { rateLimit: profile });
          assert.equal(res.ok, true);
          assert.equal(res.accountId, acct.id);
          assert.equal(res.tier, "ultra");

          const kvEvents = d1.events.filter((e) => e.table === "kv_blobs");
          const rlEvents = d1.events.filter((e) => e.table === "rate_limit_counters");
          assert.equal(kvEvents.length, 1, `Cold ${profile} must read account from kv_blobs once`);
          assert.equal(rlEvents.length, 1, `Cold ${profile} must check rate_limit_counters once`);
          assert.equal(
            d1.completedWaves,
            1,
            `Cold ${profile} must overlap kv_blobs and rate_limit_counters in 1 parallel wave`,
          );
          assert.equal(kvEvents[0].wave, 1);
          assert.equal(rlEvents[0].wave, 1);
        }

        // Tier-dependent profiles ("ai" and "upload") must verify account before rate-limit checks on cold miss
        for (const profile of ["upload", "ai"] as const) {
          resetAccountCache();
          d1.resetTrace();

          const res = await guardApiRequest(makeReq(cookie), { rateLimit: profile });
          assert.equal(res.ok, true);
          assert.equal(res.accountId, acct.id);
          assert.equal(res.tier, "ultra");

          const kvEvents = d1.events.filter((e) => e.table === "kv_blobs");
          const rlEvents = d1.events.filter((e) => e.table === "rate_limit_counters");
          assert.equal(kvEvents.length, 1);
          assert.equal(rlEvents.length, 1);
          assert.equal(
            d1.completedWaves,
            2,
            `Cold ${profile} must resolve authoritative account tier before rate-limit check`,
          );
          assert.equal(kvEvents[0].wave, 1);
          assert.equal(rlEvents[0].wave, 2);
        }
      });
    } finally {
      d1.close();
    }
  });

  it("updates isolate cache immediately on updateAccountTier and re-reads from storage after TTL expiry", async () => {
    const d1 = createInstrumentedD1();
    const acct = makeAccount("c2d3e4f506172839", "ws0000000000000000000103", "free");
    d1.seedAccount(acct);
    const oldFreeCookie = buildAccountSessionCookie(acct).split(";")[0]!;

    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;

    try {
      await runInCf(d1.env, async () => {
        // Warm cache as "free"
        const initial = await guardApiRequest(makeReq(oldFreeCookie), { rateLimit: "store" });
        assert.equal(initial.ok, true);
        assert.equal(initial.tier, "free");

        // Same-isolate updateAccountTier -> bypasses cache on read, writes through on save
        d1.resetTrace();
        const updated = await updateAccountTier(acct.id, "pro");
        assert.ok(updated);
        assert.equal(updated.tier, "pro");
        assert.equal(
          d1.events.filter((e) => e.table === "kv_blobs" && e.op === "get").length,
          1,
          "updateAccountTier must bypass cache and read authoritative storage",
        );

        // Next guardApiRequest in same isolate immediately sees "pro" with 0 kv_blobs reads
        d1.resetTrace();
        const afterUpgrade = await guardApiRequest(makeReq(oldFreeCookie), { rateLimit: "ai" });
        assert.equal(afterUpgrade.ok, true);
        assert.equal(afterUpgrade.tier, "pro");
        assert.equal(d1.events.filter((e) => e.table === "kv_blobs").length, 0);

        // Simulate cross-isolate tier downgrade directly in storage
        d1.seedAccount({ ...updated, tier: "free", updatedAt: fakeNow + 1_000 });

        // Still within TTL -> serves cached "pro"
        fakeNow += ACCOUNT_CACHE_TTL_MS - 1_000;
        d1.resetTrace();
        const beforeExpiry = await guardApiRequest(makeReq(oldFreeCookie), { rateLimit: "store" });
        assert.equal(beforeExpiry.ok, true);
        assert.equal(beforeExpiry.tier, "pro");
        assert.equal(d1.events.filter((e) => e.table === "kv_blobs").length, 0);

        // Explicit bypassCache sees authoritative "free" immediately even before TTL expiry
        const bypassed = await getAccountById(acct.id, { bypassCache: true });
        assert.equal(bypassed?.tier, "free");

        // Advance past TTL -> re-reads from storage and converges to "free"
        fakeNow += 2_000;
        d1.resetTrace();
        const afterExpiry = await guardApiRequest(makeReq(oldFreeCookie), { rateLimit: "store" });
        assert.equal(afterExpiry.ok, true);
        assert.equal(afterExpiry.tier, "free");
        assert.equal(d1.events.filter((e) => e.table === "kv_blobs").length, 1);
      });
    } finally {
      Date.now = realNow;
      d1.close();
    }
  });

  it("falls back to guest ip:<ip> rate limiting and default tier for deleted accounts on both cold and post-TTL warm paths", async () => {
    const d1 = createInstrumentedD1({ rttMs: 5 });
    const acct = makeAccount("d3e4f5061728394a", "ws0000000000000000000104", "ultra");
    const staleCookie = buildAccountSessionCookie(acct).split(";")[0]!;
    const ip = "198.51.100.91";

    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;

    try {
      await runInCf(d1.env, async () => {
        // Path 1: Cold miss on already-deleted account (not seeded in D1)
        const coldDeleted = await guardApiRequest(makeReq(staleCookie, ip), { rateLimit: "store" });
        assert.equal(coldDeleted.ok, true);
        assert.equal(coldDeleted.accountId, null);
        assert.equal(coldDeleted.tier, getDefaultTier());
        assert.notEqual(coldDeleted.workspaceId, acct.workspaceId);

        // Negative lookups must NOT be cached: creating the account recovers immediately
        d1.seedAccount(acct);
        const recovered = await guardApiRequest(makeReq(staleCookie, ip), { rateLimit: "store" });
        assert.equal(recovered.ok, true);
        assert.equal(recovered.accountId, acct.id);
        assert.equal(recovered.tier, "ultra");

        // Path 2: Warm account gets deleted out-of-band; after TTL expires, falls back to guest IP rate limit
        d1.deleteAccount(acct.id);
        fakeNow += ACCOUNT_CACHE_TTL_MS + 1_000;

        // Exhaust the guest ip:<ip> bucket for "store" (120/60s)
        const guestKeys = getRateLimitKeys("store", { ip, accountId: null });
        d1.seedRateLimit(toCloudRlKey(guestKeys.shortKey), 120, 60_000, fakeNow);

        const rateLimitedGuest = await guardApiRequest(makeReq(staleCookie, ip), {
          rateLimit: "store",
        });
        assert.equal(rateLimitedGuest.ok, false);
        assert.equal(rateLimitedGuest.response.status, 429);
        assert.ok(Number(rateLimitedGuest.response.headers.get("retry-after")) >= 1);
        const body = (await rateLimitedGuest.response.json()) as { code: string; tier: string };
        assert.equal(body.code, "RATE_LIMITED");
        assert.equal(body.tier, getDefaultTier());
      });
    } finally {
      Date.now = realNow;
      d1.close();
    }
  });

  it("bounds isolate cache at 512 entries with oldest-entry eviction, returns isolated copies, and works in R2 mode", async () => {
    const d1 = createInstrumentedD1();

    try {
      await runInCf(d1.env, async () => {
        // Seed and load 513 distinct accounts -> 1st account must be evicted
        const ids: string[] = [];
        for (let i = 0; i < 513; i++) {
          const id = `acct${String(i).padStart(16, "0")}`;
          ids.push(id);
          d1.seedAccount(makeAccount(id, `ws${String(i).padStart(20, "0")}`, "free"));
          const loaded = await getAccountById(id);
          assert.ok(loaded);
        }

        // Latest account (512th) should be a warm cache hit
        d1.resetTrace();
        const hit = await getAccountById(ids[512]);
        assert.ok(hit);
        assert.equal(d1.events.length, 0, "Most recent account must remain cached");

        // Mutating the returned object must not corrupt the cached copy
        hit.tier = "ultra";
        const secondHit = await getAccountById(ids[512]);
        assert.equal(secondHit?.tier, "free", "Cached account must be isolated from caller mutations");

        // Oldest account (0th) must have been evicted and re-read from D1
        d1.resetTrace();
        const evicted = await getAccountById(ids[0]);
        assert.ok(evicted);
        assert.equal(
          d1.events.filter((e) => e.table === "kv_blobs").length,
          1,
          "Oldest entry beyond 512 limit must be evicted",
        );
      });
    } finally {
      d1.close();
    }

    // Verify R2 storage mode compatibility (cache hit + updateAccountTier write-through)
    resetAccountCache();
    const r2Objects = new Map<string, string>();
    let r2GetCount = 0;
    const r2Env = {
      OFFERHUNT_STORAGE: "r2",
      STORE_BUCKET: {
        async get(key: string) {
          r2GetCount += 1;
          const text = r2Objects.get(key);
          if (text === undefined) return null;
          return { etag: sha256Etag(text), async text() { return text; } };
        },
        async put(key: string, value: string) {
          r2Objects.set(key, value);
          return { etag: sha256Etag(value) };
        },
      },
    };
    const r2Acct = makeAccount("e4f5061728394a5b", "ws0000000000000000000105", "free");
    r2Objects.set(`accounts/by-id/${r2Acct.id}.json`, JSON.stringify(r2Acct));

    await runInCf(r2Env, async () => {
      const first = await getAccountById(r2Acct.id);
      assert.equal(first?.tier, "free");
      assert.equal(r2GetCount, 1);

      const cached = await getAccountById(r2Acct.id);
      assert.equal(cached?.tier, "free");
      assert.equal(r2GetCount, 1, "Second read in R2 mode must hit isolate cache");

      const upgraded = await updateAccountTier(r2Acct.id, "ultra");
      assert.equal(upgraded?.tier, "ultra");
      assert.equal(r2GetCount, 2, "updateAccountTier must bypass cache on read");

      const afterUpdate = await getAccountById(r2Acct.id);
      assert.equal(afterUpdate?.tier, "ultra");
      assert.equal(r2GetCount, 2, "saveAccount must write-through to isolate cache in R2 mode");
    });
  });
});
