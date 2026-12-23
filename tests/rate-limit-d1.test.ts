import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { POST as accountPost } from "@/app/api/account/route";
import { getRateLimitKeys, guardApiRequest } from "@/lib/security/access";
import { getTierConfig } from "@/lib/security/tiers";
import {
  checkRateLimit,
  checkRateLimits,
  peekRateLimitCount,
  resetLocalRateLimitStore,
} from "@/lib/security/rate-limit";
import {
  cfD1CleanupExpiredRateLimits,
  cfD1RateLimitCheck,
  cfD1RateLimitCheckBatch,
  cfD1RateLimitPeek,
} from "@/lib/storage/cf-store";

const cfContextALS = new AsyncLocalStorage<Record<string, unknown>>();
Object.defineProperty(globalThis, Symbol.for("__cloudflare-context__"), {
  configurable: true,
  get() {
    return cfContextALS.getStore();
  },
});

const MIGRATION_SQL = readFileSync(
  path.join(process.cwd(), "migrations", "0001_rate_limit_counters.sql"),
  "utf8",
);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Etag = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);

interface D1CallLog {
  op: "first" | "all" | "run" | "batch";
  sqls: string[];
}

function createSqliteD1(options?: { rttMs?: number; forbidKvBlobs?: boolean }) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_SQL);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS kv_blobs (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      etag TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const calls: D1CallLog[] = [];
  const waitUntilPromises: Promise<unknown>[] = [];
  const rttMs = options?.rttMs ?? 0;

  function checkKvBlobsGuard(sql: string) {
    if (options?.forbidKvBlobs && /\bkv_blobs\b/i.test(sql)) {
      throw new Error(`Regression: D1 rate limiting must not touch kv_blobs (${sql})`);
    }
  }

  function execStatement(sql: string, params: unknown[]) {
    checkKvBlobsGuard(sql);
    const stmt = sqlite.prepare(sql);
    const trimmed = sql.trim().toUpperCase();
    const returnsRows = trimmed.startsWith("SELECT") || /\bRETURNING\b/i.test(sql);
    if (returnsRows) {
      const rows = stmt.all(...(params as (string | number | null | Uint8Array)[]));
      return { results: rows, changes: 0 };
    }
    const info = stmt.run(...(params as (string | number | null | Uint8Array)[]));
    return { results: [], changes: Number(info.changes ?? 0) };
  }

  interface BoundStmt {
    __sql: string;
    __params: unknown[];
    bind(...values: unknown[]): BoundStmt;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
    run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
  }

  const db = {
    prepare(sql: string): BoundStmt {
      const stmt: BoundStmt = {
        __sql: sql,
        __params: [],
        bind(...values: unknown[]) {
          stmt.__params = values;
          return stmt;
        },
        async first<T>() {
          calls.push({ op: "first", sqls: [sql] });
          if (rttMs > 0) await sleep(rttMs);
          const { results } = execStatement(sql, stmt.__params);
          return (results[0] ?? null) as T | null;
        },
        async all<T>() {
          calls.push({ op: "all", sqls: [sql] });
          if (rttMs > 0) await sleep(rttMs);
          const { results } = execStatement(sql, stmt.__params);
          return { results: results as T[] };
        },
        async run() {
          calls.push({ op: "run", sqls: [sql] });
          if (rttMs > 0) await sleep(rttMs);
          const { changes } = execStatement(sql, stmt.__params);
          return { success: true, meta: { changes } };
        },
      };
      return stmt;
    },
    async batch<T = Record<string, unknown>>(statements: BoundStmt[]) {
      calls.push({ op: "batch", sqls: statements.map((s) => s.__sql) });
      if (rttMs > 0) await sleep(rttMs);
      sqlite.exec("BEGIN");
      try {
        const out = statements.map((s) => {
          const { results, changes } = execStatement(s.__sql, s.__params);
          return { results: results as T[], success: true, meta: { changes } };
        });
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      waitUntilPromises.push(promise);
    },
  };

  return {
    sqlite,
    env: { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
    ctx,
    calls,
    waitUntilPromises,
    clearCalls() {
      calls.length = 0;
    },
    async flushWaitUntil() {
      while (waitUntilPromises.length > 0) {
        const batch = waitUntilPromises.splice(0, waitUntilPromises.length);
        await Promise.all(batch);
      }
    },
    countRows(): number {
      const row = sqlite.prepare("SELECT COUNT(*) AS cnt FROM rate_limit_counters").get() as {
        cnt: number;
      };
      return Number(row.cnt);
    },
    getRow(key: string) {
      return sqlite
        .prepare("SELECT key, window_start, count, prev_count, expires_at FROM rate_limit_counters WHERE key = ?")
        .get(key) as
        | { key: string; window_start: number; count: number; prev_count: number; expires_at: number }
        | undefined;
    },
    close() {
      sqlite.close();
    },
  };
}

function createMockR2() {
  const objects = new Map<string, { value: string; etag: string }>();
  const ops: Array<{ op: "get" | "put"; key: string; onlyIf?: unknown }> = [];

  const bucket = {
    async get(key: string) {
      ops.push({ op: "get", key });
      const obj = objects.get(key);
      if (!obj) return null;
      return {
        httpEtag: obj.etag,
        etag: obj.etag,
        async text() {
          return obj.value;
        },
      };
    },
    async head(key: string) {
      const obj = objects.get(key);
      return obj ? { httpEtag: obj.etag, etag: obj.etag } : null;
    },
    async put(
      key: string,
      value: string,
      options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } },
    ) {
      ops.push({ op: "put", key, onlyIf: options?.onlyIf });
      const cur = objects.get(key);
      if (options?.onlyIf?.etagDoesNotMatch === "*" && cur) return null;
      if (options?.onlyIf?.etagMatches && (!cur || cur.etag !== options.onlyIf.etagMatches)) {
        return null;
      }
      const etag = sha256Etag(value);
      objects.set(key, { value, etag });
      return { httpEtag: etag, etag };
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list() {
      return { objects: [...objects.keys()].map((k) => ({ key: k })) };
    },
  };

  return {
    env: { OFFERHUNT_STORAGE: "r2", STORE_BUCKET: bucket },
    ops,
  };
}

test("D1 atomic SQL upsert enforces limits, avoids over-counting rejections, and weights sliding-window rollovers", async () => {
  const d1 = createSqliteD1({ forbidKvBlobs: true });
  try {
    await cfContextALS.run({ env: d1.env, ctx: d1.ctx }, async () => {
      const windowMs = 60_000;
      const t0 = 600_000; // aligned window start

      // 3 requests allowed in window 0 (limit = 3)
      for (let i = 1; i <= 3; i++) {
        const res = await cfD1RateLimitCheck("rl/test-key", 3, windowMs, {
          now: t0 + i * 1000,
          cleanupProbability: 0,
        });
        assert.equal(res.allowed, true);
        assert.equal(res.retryAfterSec, 0);
        assert.equal(res.remaining, 3 - i);
      }

      // 4th request rejected without incrementing count beyond 3
      const rejected = await cfD1RateLimitCheck("rl/test-key", 3, windowMs, {
        now: t0 + 10_000,
        cleanupProbability: 0,
      });
      assert.equal(rejected.allowed, false);
      assert.equal(rejected.remaining, 0);
      assert.equal(rejected.retryAfterSec, 50);
      assert.equal(d1.getRow("rl/test-key")?.count, 3);

      // Move to 10s into the next window: prevWeight = 50/60 = 0.8333, weighted = 3 * 0.8333 = 2.5
      // 2.5 + 1 = 3.5 > 3 => still rejected (prevents boundary burst!)
      const boundaryBlocked = await cfD1RateLimitCheck("rl/test-key", 3, windowMs, {
        now: t0 + windowMs + 10_000,
        cleanupProbability: 0,
      });
      assert.equal(boundaryBlocked.allowed, false);

      // Move to 30s into the next window: prevWeight = 0.5, weighted = 3 * 0.5 = 1.5
      // 1.5 + 1 = 2.5 <= 3 => allowed! count rolls to 1, prev_count becomes 3
      const boundaryAllowed = await cfD1RateLimitCheck("rl/test-key", 3, windowMs, {
        now: t0 + windowMs + 30_000,
        cleanupProbability: 0,
      });
      assert.equal(boundaryAllowed.allowed, true);
      assert.equal(boundaryAllowed.remaining, 0); // floor(3 - 2.5) = 0
      const rolledRow = d1.getRow("rl/test-key");
      assert.equal(rolledRow?.window_start, t0 + windowMs);
      assert.equal(rolledRow?.count, 1);
      assert.equal(rolledRow?.prev_count, 3);

      // Peek at the exact same timestamp matches: ceil(1 + 3 * 0.5) = 3
      const peeked = await cfD1RateLimitPeek("rl/test-key", windowMs, t0 + windowMs + 30_000);
      assert.equal(peeked, 3);

      // Jump 2+ windows ahead: stale row resets cleanly
      const fresh = await cfD1RateLimitCheck("rl/test-key", 3, windowMs, {
        now: t0 + windowMs * 4 + 5_000,
        cleanupProbability: 0,
      });
      assert.equal(fresh.allowed, true);
      assert.equal(fresh.remaining, 2);
      assert.equal(d1.getRow("rl/test-key")?.count, 1);
      assert.equal(d1.getRow("rl/test-key")?.prev_count, 0);
    });
  } finally {
    d1.close();
  }
});

test("guardApiRequest on rateLimit: 'ai' runs 1 D1 batch round-trip, preserves error precedence, and prevents cross-window over-counting", async () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
  const prevTrustProxy = process.env.OFFERHUNT_TRUST_PROXY;
  process.env.OFFERHUNT_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.OFFERHUNT_TRUST_PROXY = "1";
  const d1 = createSqliteD1({ forbidKvBlobs: true });

  try {
    await cfContextALS.run({ env: d1.env, ctx: d1.ctx }, async () => {
      const makeReq = (ip: string) =>
        new Request("https://example.test/api/hunt", {
          method: "POST",
          headers: { "x-forwarded-for": ip },
        });

      // Uncontended AI route check: 1 D1 batch round-trip (principal short/day + IP-ceiling short/day = 4 statements), 0 kv_blobs ops
      d1.clearCalls();
      const first = await guardApiRequest(makeReq("198.51.100.10"), {
        rateLimit: "ai",
        requireAuth: false,
      });
      assert.equal(first.ok, true);
      const aiForegroundCalls = d1.calls.filter(
        (c) => !c.sqls.every((s) => s.trim().startsWith("DELETE")),
      );
      assert.equal(aiForegroundCalls.length, 1, "Expected exactly 1 D1 round-trip for AI rate-limit check");
      assert.equal(aiForegroundCalls[0].op, "batch");
      assert.equal(aiForegroundCalls[0].sqls.length, 4);

      // Verify peekRateLimitCount matches checkRateLimit in D1 mode
      const { shortKey, dailyKey } = getRateLimitKeys("ai", {
        ip: "198.51.100.10",
        accountId: null,
      });
      assert.equal(await peekRateLimitCount(shortKey, 10 * 60 * 1000), 1);
      assert.equal(await peekRateLimitCount(dailyKey, 24 * 60 * 60 * 1000), 1);

      const freeCfg = getTierConfig("free");

      // Exhaust free tier short window (1 already used, aiPer10m - 1 more allowed)
      for (let i = 0; i < freeCfg.aiPer10m - 1; i++) {
        const res = await guardApiRequest(makeReq("198.51.100.10"), {
          rateLimit: "ai",
          requireAuth: false,
        });
        assert.equal(res.ok, true);
      }

      // Next 3 requests are rejected by short window -> RATE_LIMITED, and daily count stays at aiPer10m (rolled back!)
      for (let i = 0; i < 3; i++) {
        const res = await guardApiRequest(makeReq("198.51.100.10"), {
          rateLimit: "ai",
          requireAuth: false,
        });
        assert.equal(res.ok, false);
        assert.equal(res.response.status, 429);
        assert.ok(Number(res.response.headers.get("retry-after")) >= 1);
        const body = (await res.response.json()) as { code: string };
        assert.equal(body.code, "RATE_LIMITED");
      }
      await d1.flushWaitUntil();
      assert.equal(
        await peekRateLimitCount(dailyKey, 24 * 60 * 60 * 1000),
        freeCfg.aiPer10m,
        "Rejected short-window requests must not burn daily quota",
      );

      // Now test already-exhausted daily quota on a fresh IP:
      // Pre-fill dailyKey to free tier aiPerDay while shortKey is at 0
      const { shortKey: shortKey2, dailyKey: dailyKey2 } = getRateLimitKeys("ai", {
        ip: "198.51.100.11",
        accountId: null,
      });
      for (let i = 0; i < freeCfg.aiPerDay; i++) {
        const r = await checkRateLimit(dailyKey2, freeCfg.aiPerDay, 24 * 60 * 60 * 1000);
        assert.equal(r.allowed, true);
      }

      // Send aiPer10m + 2 consecutive requests while daily quota is exhausted:
      // Every single one MUST return DAILY_LIMIT_REACHED (never flipping to RATE_LIMITED)
      for (let i = 0; i < freeCfg.aiPer10m + 2; i++) {
        const res = await guardApiRequest(makeReq("198.51.100.11"), {
          rateLimit: "ai",
          requireAuth: false,
        });
        assert.equal(res.ok, false);
        assert.equal(res.response.status, 429);
        assert.ok(Number(res.response.headers.get("retry-after")) >= 1);
        const body = (await res.response.json()) as { code: string };
        assert.equal(body.code, "DAILY_LIMIT_REACHED");
        await d1.flushWaitUntil();
      }
      assert.equal(
        await peekRateLimitCount(shortKey2, 10 * 60 * 1000),
        0,
        "Rejected daily-limit requests must not accumulate on short-window counter",
      );
    });
  } finally {
    await d1.flushWaitUntil();
    d1.close();
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    if (prevTrustProxy === undefined) delete process.env.OFFERHUNT_TRUST_PROXY;
    else process.env.OFFERHUNT_TRUST_PROXY = prevTrustProxy;
  }
});

test("POST /api/account claim_referral executes 1 D1 batch round-trip and enforces IP and ref-code limits", async () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
  const prevTrustProxy = process.env.OFFERHUNT_TRUST_PROXY;
  const prevInvite = process.env.OFFERHUNT_INVITE_CODES;
  process.env.OFFERHUNT_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.OFFERHUNT_TRUST_PROXY = "1";
  delete process.env.OFFERHUNT_INVITE_CODES;
  const d1 = createSqliteD1({ forbidKvBlobs: true });

  try {
    await cfContextALS.run({ env: d1.env, ctx: d1.ctx }, async () => {
      const makeClaimReq = (ip: string, refCode: string) =>
        new Request("https://example.test/api/account", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": ip,
          },
          body: JSON.stringify({ action: "claim_referral", refCode }),
        });

      // Uncontended call: 1 D1 batch round-trip (returns 401 ACCOUNT_REQUIRED after passing rate limits)
      d1.clearCalls();
      const first = await accountPost(makeClaimReq("198.51.100.20", "OH-TEST01"));
      assert.equal(first.status, 401);
      const claimForegroundCalls = d1.calls.filter(
        (c) => !c.sqls.every((s) => s.trim().startsWith("DELETE")),
      );
      assert.equal(claimForegroundCalls.length, 1, "Expected exactly 1 D1 batch round-trip for claim_referral");
      assert.equal(claimForegroundCalls[0].op, "batch");
      assert.equal(claimForegroundCalls[0].sqls.length, 2);

      // 4 more calls from same IP succeed rate limit (total 5/5)
      for (let i = 0; i < 4; i++) {
        const res = await accountPost(makeClaimReq("198.51.100.20", "OH-TEST01"));
        assert.equal(res.status, 401);
      }

      // 6th call from same IP hits per-IP 429
      const ipBlocked = await accountPost(makeClaimReq("198.51.100.20", "OH-TEST01"));
      assert.equal(ipBlocked.status, 429);
      assert.ok(Number(ipBlocked.headers.get("retry-after")) >= 1);
      const ipBody = (await ipBlocked.json()) as { error: string };
      assert.match(ipBody.error, /邀请码核验过于频繁/);

      // 10 calls from distinct IPs for the same refCode pass, 11th hits per-refCode 429
      for (let i = 0; i < 10; i++) {
        const res = await accountPost(makeClaimReq(`198.51.101.${i + 1}`, "OH-CODE99"));
        assert.equal(res.status, 401);
      }
      const refBlocked = await accountPost(makeClaimReq("198.51.101.99", "OH-CODE99"));
      assert.equal(refBlocked.status, 429);
      assert.ok(Number(refBlocked.headers.get("retry-after")) >= 1);
      const refBody = (await refBlocked.json()) as { error: string };
      assert.match(refBody.error, /该邀请码当前请求过多/);
    });
  } finally {
    await d1.flushWaitUntil();
    d1.close();
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    if (prevTrustProxy === undefined) delete process.env.OFFERHUNT_TRUST_PROXY;
    else process.env.OFFERHUNT_TRUST_PROXY = prevTrustProxy;
    if (prevInvite === undefined) delete process.env.OFFERHUNT_INVITE_CODES;
    else process.env.OFFERHUNT_INVITE_CODES = prevInvite;
  }
});

test("Concurrency benchmark: 8 concurrent requests on store:short:<principal> have 0 CAS conflicts, 0 false 429s, and 1 D1 round-trip each", async () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
  const prevTrustProxy = process.env.OFFERHUNT_TRUST_PROXY;
  process.env.OFFERHUNT_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.OFFERHUNT_TRUST_PROXY = "1";
  const d1 = createSqliteD1({ rttMs: 10, forbidKvBlobs: true });

  try {
    const start = Date.now();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        cfContextALS.run({ env: d1.env, ctx: d1.ctx }, () =>
          guardApiRequest(
            new Request("https://example.test/api/store", {
              method: "GET",
              headers: { "x-forwarded-for": "203.0.113.42" },
            }),
            { rateLimit: "store", requireAuth: false },
          ),
        ),
      ),
    );
    const elapsedMs = Date.now() - start;

    assert.equal(
      results.every((r) => r.ok),
      true,
      "All 8 concurrent requests under 120/min quota must succeed with 0 false 429s",
    );
    const foregroundCalls = d1.calls.filter(
      (c) => !c.sqls.every((s) => s.trim().startsWith("DELETE")),
    );
    assert.equal(foregroundCalls.length, 8, "Expected exactly 1 foreground D1 round-trip per concurrent request");
    assert.ok(
      foregroundCalls.every((c) => c.op === "first"),
      "Single-window store check should run 1 atomic upsert per request",
    );
    assert.ok(elapsedMs < 80, `Expected parallel ~10ms RTT completion, took ${elapsedMs}ms`);

    // Verify exact counter value is 8 (no lost updates!)
    await cfContextALS.run({ env: d1.env, ctx: d1.ctx }, async () => {
      const { shortKey } = getRateLimitKeys("store", { ip: "203.0.113.42", accountId: null });
      assert.equal(await peekRateLimitCount(shortKey, 60_000), 8);
    });
  } finally {
    await d1.flushWaitUntil();
    d1.close();
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    if (prevTrustProxy === undefined) delete process.env.OFFERHUNT_TRUST_PROXY;
    else process.env.OFFERHUNT_TRUST_PROXY = prevTrustProxy;
  }
});

test("Bounded TTL cleanup deletes expired rate_limit_counters rows directly and via ctx.waitUntil()", async () => {
  const d1 = createSqliteD1({ forbidKvBlobs: true });
  try {
    await cfContextALS.run({ env: d1.env, ctx: d1.ctx }, async () => {
      const now = 1_000_000;
      const insert = d1.sqlite.prepare(
        "INSERT INTO rate_limit_counters (key, window_start, count, prev_count, expires_at) VALUES (?, ?, ?, ?, ?)",
      );
      // 5 expired rows + 2 unexpired rows
      for (let i = 1; i <= 5; i++) {
        insert.run(`rl/expired-${i}`, now - 120_000, 1, 0, now - i * 1000);
      }
      insert.run("rl/active-1", now, 2, 0, now + 60_000);
      insert.run("rl/active-2", now, 4, 1, now + 120_000);
      assert.equal(d1.countRows(), 7);

      // Direct bounded cleanup with batch size 2 deletes 2 oldest expired rows
      const deleted1 = await cfD1CleanupExpiredRateLimits(now, 2);
      assert.equal(deleted1, 2);
      assert.equal(d1.countRows(), 5);

      // Probabilistic cleanup via ctx.waitUntil() with probability = 1 deletes remaining 3 expired rows
      const checkRes = await cfD1RateLimitCheck("rl/active-3", 10, 60_000, {
        now,
        cleanupProbability: 1,
        cleanupBatchSize: 10,
      });
      assert.equal(checkRes.allowed, true);
      assert.equal(d1.waitUntilPromises.length, 1, "Expected cleanup scheduled via ctx.waitUntil()");
      await d1.flushWaitUntil();

      // 3 active rows remain (active-1, active-2, active-3); all 5 expired rows gone
      assert.equal(d1.countRows(), 3);
      assert.ok(d1.getRow("rl/active-1"));
      assert.ok(d1.getRow("rl/active-2"));
      assert.ok(d1.getRow("rl/active-3"));
    });
  } finally {
    d1.close();
  }
});

test("R2 mode preserves conditional-put CAS and Promise.all batching; local mode preserves MemoryRateLimitBackend", async () => {
  // R2 mode
  const r2 = createMockR2();
  await cfContextALS.run({ env: r2.env }, async () => {
    const batchRes = await checkRateLimits([
      { key: "r2:k1", limit: 2, windowMs: 60_000 },
      { key: "r2:k2", limit: 2, windowMs: 60_000 },
    ]);
    assert.equal(batchRes.length, 2);
    assert.equal(batchRes[0].allowed, true);
    assert.equal(batchRes[0].remaining, 1);
    assert.equal(batchRes[1].allowed, true);
    assert.equal(batchRes[1].remaining, 1);
    assert.ok(
      r2.ops.some((o) => o.op === "put" && (o.onlyIf as { etagDoesNotMatch?: string })?.etagDoesNotMatch === "*"),
      "Expected R2 conditional put with etagDoesNotMatch: '*'",
    );
    assert.equal(await peekRateLimitCount("r2:k1", 60_000), 1);
  });

  // Local mode
  resetLocalRateLimitStore();
  const [m1, m2] = await checkRateLimits([
    { key: "local:k1", limit: 2, windowMs: 60_000 },
    { key: "local:k2", limit: 1, windowMs: 60_000 },
  ]);
  assert.equal(m1.allowed, true);
  assert.equal(m1.remaining, 1);
  assert.equal(m2.allowed, true);
  assert.equal(m2.remaining, 0);
  assert.equal(await peekRateLimitCount("local:k1", 60_000), 1);
  assert.equal(await peekRateLimitCount("local:k2", 60_000), 1);
  const m2Second = await checkRateLimit("local:k2", 1, 60_000);
  assert.equal(m2Second.allowed, false);
  resetLocalRateLimitStore();
});

test("cfD1RateLimitCheckBatch handles empty, single-item, and zero-limit edge cases", async () => {
  const d1 = createSqliteD1({ forbidKvBlobs: true });
  try {
    await cfContextALS.run({ env: d1.env, ctx: d1.ctx }, async () => {
      assert.deepEqual(await cfD1RateLimitCheckBatch([]), []);
      const single = await cfD1RateLimitCheckBatch(
        [{ key: "rl/single", limit: 5, windowMs: 60_000 }],
        { cleanupProbability: 0 },
      );
      assert.equal(single.length, 1);
      assert.equal(single[0].allowed, true);
      assert.equal(single[0].remaining, 4);

      const zeroLimit = await cfD1RateLimitCheck("rl/zero", 0, 60_000, { cleanupProbability: 0 });
      assert.equal(zeroLimit.allowed, false);
      assert.equal(zeroLimit.remaining, 0);
    });
  } finally {
    d1.close();
  }
});
