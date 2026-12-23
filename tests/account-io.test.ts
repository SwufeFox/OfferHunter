import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { GET as accountGet, POST as accountPost } from "@/app/api/account/route";
import { getRateLimitKeys } from "@/lib/security/access";
import {
  buildAccountSessionCookie,
  type AccountRecord,
} from "@/lib/security/accounts";
import {
  deriveReferralCode,
  getOrCreateReferralStats,
  REFERRAL_IP_COOLDOWN_MS,
  REFERRAL_IP_REFRESH_INTERVAL_MS,
  type ReferralStats,
} from "@/lib/security/referrals";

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

interface StoreOpEvent {
  op: "get" | "put";
  key: string;
  wave: number;
  completed: boolean;
}

function createMockD1(options?: { rttMs?: number; failPutKeyPrefix?: string }) {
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
  const events: StoreOpEvent[] = [];
  const rttMs = options?.rttMs ?? 0;
  let inFlight = 0;
  let currentWave = 0;
  let completedWaves = 0;
  let lastCompletedWave = 0;

  async function trackOp<T>(
    op: "get" | "put",
    key: string,
    fn: () => T,
  ): Promise<T> {
    if (inFlight === 0) {
      currentWave += 1;
    }
    const wave = currentWave;
    const event: StoreOpEvent = { op, key, wave, completed: false };
    events.push(event);
    inFlight += 1;
    try {
      if (rttMs > 0) await sleep(rttMs);
      const result = fn();
      event.completed = true;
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
            return trackOp("get", key, () => {
              const row = rows.get(key);
              return (row ? { value: row.value, etag: row.etag } : null) as unknown as T;
            });
          }
          if (norm.includes("rate_limit_counters")) {
            const key = typeof params[0] === "string" ? params[0] : "rl";
            const op: "get" | "put" = norm.startsWith("SELECT") ? "get" : "put";
            return trackOp(op, key, () => {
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
            return trackOp(op, key, () => {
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
            return trackOp("put", key, () => {
              const res = rlDb.prepare(sql).run(...(params as SQLInputValue[]));
              return { success: true, meta: { changes: Number(res.changes ?? 0) } };
            });
          }
          if (norm.startsWith("INSERT INTO kv_blobs")) {
            const [key, value, etag] = params as [string, string, string];
            return trackOp("put", key, () => {
              if (options?.failPutKeyPrefix && key.startsWith(options.failPutKeyPrefix)) {
                throw new Error(`Simulated D1 put failure for ${key}`);
              }
              rows.set(key, { value, etag });
              return { success: true, meta: { changes: 1 } };
            });
          }
          if (norm.startsWith("INSERT OR IGNORE INTO kv_blobs")) {
            const [key, value, etag] = params as [string, string, string];
            return trackOp("put", key, () => {
              if (rows.has(key)) return { success: true, meta: { changes: 0 } };
              rows.set(key, { value, etag });
              return { success: true, meta: { changes: 1 } };
            });
          }
          if (norm.startsWith("UPDATE kv_blobs SET value = ?, etag = ?, updated_at = ? WHERE key = ? AND etag = ?")) {
            const [value, etag, , key, expectedEtag] = params as [
              string,
              string,
              number,
              string,
              string,
            ];
            return trackOp("put", key, () => {
              const cur = rows.get(key);
              if (!cur || cur.etag !== expectedEtag) {
                return { success: true, meta: { changes: 0 } };
              }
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
      return trackOp("put", "rl:batch", () =>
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
    rows,
    events,
    get completedWaves() {
      return completedWaves;
    },
    seedJson(key: string, value: unknown): void {
      const raw = JSON.stringify(value);
      rows.set(key, { value: raw, etag: sha256Etag(raw) });
    },
    seedRateLimit(key: string, count: number, windowMs: number, now = Date.now()): void {
      const windowStart = Math.floor(now / windowMs) * windowMs;
      rlDb
        .prepare(
          `INSERT INTO rate_limit_counters (key, window_start, count, prev_count, expires_at)
           VALUES (?, ?, ?, 0, ?)
           ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count, prev_count = 0, expires_at = excluded.expires_at`,
        )
        .run(key, windowStart, count, windowStart + windowMs * 2);
    },
    readJson<T>(key: string): T | null {
      const row = rows.get(key);
      return row ? (JSON.parse(row.value) as T) : null;
    },
    resetTrace(): void {
      events.length = 0;
      currentWave = 0;
      completedWaves = 0;
      lastCompletedWave = 0;
    },
  };
}

function runInCfRequest<T>(
  env: Record<string, unknown>,
  fn: () => Promise<T>,
  options?: { withWaitUntil?: boolean },
): { result: Promise<T>; waitUntilTasks: Promise<unknown>[] } {
  const waitUntilTasks: Promise<unknown>[] = [];
  const ctx =
    options?.withWaitUntil === false
      ? {}
      : {
          waitUntil(promise: Promise<unknown>) {
            waitUntilTasks.push(promise);
          },
        };
  const result = cfContextALS.run({ env, ctx, cf: {} }, fn);
  return { result, waitUntilTasks };
}

function makeAccount(id: string, workspaceId: string, tier: AccountRecord["tier"] = "free"): AccountRecord {
  return {
    id,
    email: `${id}@example.test`,
    name: "Test User",
    passwordHash: "0".repeat(64),
    passwordSalt: "1".repeat(32),
    tier,
    workspaceId,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeAccountCookie(account: AccountRecord): string {
  return buildAccountSessionCookie(account).split(";")[0]!;
}

describe("Account API I/O parallelization & referral IP write throttling", () => {
  const prevEnv: Record<string, string | undefined> = {};

  before(() => {
    for (const key of [
      "OFFERHUNT_AUTH_SECRET",
      "OFFERHUNT_INVITE_CODES",
      "OFFERHUNT_PRO_CODES",
      "OFFERHUNT_ULTRA_CODES",
      "OFFERHUNT_TRUST_PROXY",
    ]) {
      prevEnv[key] = process.env[key];
    }
    process.env.OFFERHUNT_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
    process.env.OFFERHUNT_TRUST_PROXY = "1";
    delete process.env.OFFERHUNT_INVITE_CODES;
    delete process.env.OFFERHUNT_PRO_CODES;
    delete process.env.OFFERHUNT_ULTRA_CODES;
  });

  after(() => {
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  it("getOrCreateReferralStats skips unchanged IP within REFERRAL_IP_COOLDOWN_MS/2, writes only stats/ after interval or IP change, and writes codes/ only on creation or accountId change", async () => {
    const store = createMockD1();
    const wid = "refws00000000000000000001";
    const t0 = 1_700_000_000_000;

    // 1. Creation writes both stats/ and codes/ synchronously
    const { result: createPromise } = runInCfRequest(store.env, () =>
      getOrCreateReferralStats(wid, { accountId: "acct0000000000000001", clientIp: "198.51.100.1", now: t0 }),
    );
    const created = await createPromise;
    assert.equal(created.code, deriveReferralCode(wid));
    const createPuts = store.events.filter((e) => e.op === "put").map((e) => e.key).sort();
    assert.deepEqual(createPuts, [
      `referrals/codes/${created.code.toLowerCase()}.json`,
      `referrals/stats/${wid}.json`,
    ]);

    // 2. Unchanged IP at +90s (>60s, <7.5min) and exact boundary +REFERRAL_IP_COOLDOWN_MS/2 -> 0 writes
    store.resetTrace();
    const { result: withinWindow1 } = runInCfRequest(store.env, () =>
      getOrCreateReferralStats(wid, {
        accountId: "acct0000000000000001",
        clientIp: "198.51.100.1",
        now: t0 + 90_000,
      }),
    );
    await withinWindow1;
    assert.equal(store.events.filter((e) => e.op === "put").length, 0);

    store.resetTrace();
    const { result: atBoundary } = runInCfRequest(store.env, () =>
      getOrCreateReferralStats(wid, {
        accountId: "acct0000000000000001",
        clientIp: "198.51.100.1",
        now: t0 + REFERRAL_IP_COOLDOWN_MS / 2,
      }),
    );
    await atBoundary;
    assert.equal(store.events.filter((e) => e.op === "put").length, 0);

    // 3. Unchanged IP after REFERRAL_IP_COOLDOWN_MS/2 -> writes ONLY stats/, 0 codes/ writes
    store.resetTrace();
    const tRefresh = t0 + REFERRAL_IP_REFRESH_INTERVAL_MS + 1;
    const { result: afterInterval } = runInCfRequest(store.env, () =>
      getOrCreateReferralStats(wid, {
        accountId: "acct0000000000000001",
        clientIp: "198.51.100.1",
        now: tRefresh,
      }),
    );
    const refreshed = await afterInterval;
    assert.equal(refreshed.lastSeenIpAt, tRefresh);
    const refreshPuts = store.events.filter((e) => e.op === "put").map((e) => e.key);
    assert.deepEqual(refreshPuts, [`referrals/stats/${wid}.json`]);

    // 4. Changed IP immediately writes ONLY stats/, 0 codes/ writes
    store.resetTrace();
    const tIpChange = tRefresh + 1_000;
    const { result: ipChanged } = runInCfRequest(store.env, () =>
      getOrCreateReferralStats(wid, {
        accountId: "acct0000000000000001",
        clientIp: "198.51.100.2",
        now: tIpChange,
      }),
    );
    const updatedIp = await ipChanged;
    assert.equal(updatedIp.lastSeenIpAt, tIpChange);
    assert.notEqual(updatedIp.lastSeenIpHash, created.lastSeenIpHash);
    const ipChangePuts = store.events.filter((e) => e.op === "put").map((e) => e.key);
    assert.deepEqual(ipChangePuts, [`referrals/stats/${wid}.json`]);

    // 5. accountId change writes BOTH stats/ and codes/ synchronously even if deferIpWrite is true
    store.resetTrace();
    const { result: ownerChange, waitUntilTasks } = runInCfRequest(store.env, () =>
      getOrCreateReferralStats(wid, {
        accountId: "acct0000000000000002",
        clientIp: "198.51.100.2",
        now: tIpChange + 500,
        deferIpWrite: true,
      }),
    );
    await ownerChange;
    assert.equal(waitUntilTasks.length, 0);
    const ownerPuts = store.events.filter((e) => e.op === "put").map((e) => e.key).sort();
    assert.deepEqual(ownerPuts, [
      `referrals/codes/${created.code.toLowerCase()}.json`,
      `referrals/stats/${wid}.json`,
    ]);
  });

  it("logged-in GET /api/account executes in 1 sequential storage hop with 0 synchronous writes after 60s and defers IP heartbeat via ctx.waitUntil", async () => {
    const store = createMockD1({ rttMs: 15 });
    const acct = makeAccount("a1b2c3d4e5f60718", "ws0000000000000000000001", "pro");
    const cookie = makeAccountCookie(acct);
    const ip = "203.0.113.42";
    const now = Date.now();

    store.seedJson(`accounts/by-id/${acct.id}.json`, acct);
    const initialStats = await runInCfRequest(store.env, () =>
      getOrCreateReferralStats(acct.workspaceId, {
        accountId: acct.id,
        clientIp: ip,
        now: now - 90_000, // 90 seconds ago (> 60s, < 7.5 min)
      }),
    ).result;
    assert.ok(initialStats.lastSeenIpHash);

    // Case A: 90s elapsed (>60s, within 7.5 min) -> 1 hop, 0 writes (neither sync nor deferred)
    store.resetTrace();
    const req90s = new Request("http://localhost:3000/api/account", {
      headers: { cookie, "x-forwarded-for": ip },
    });
    const run90s = runInCfRequest(store.env, () => accountGet(req90s));
    const res90s = await run90s.result;
    assert.equal(res90s.status, 200);
    assert.equal(res90s.headers.get("cache-control"), "private, no-store");
    assert.equal(res90s.headers.get("vary"), "Cookie");
    const body90s = (await res90s.json()) as {
      account: { id: string; tier: string } | null;
      tier: string;
      referral?: { code: string };
    };
    assert.equal(body90s.account?.id, acct.id);
    assert.equal(body90s.tier, "pro");
    assert.equal(body90s.referral?.code, initialStats.code);
    assert.equal(store.completedWaves, 1, "Expected 1 sequential storage hop for GET /api/account");
    assert.equal(store.events.filter((e) => e.op === "put").length, 0, "Expected 0 writes at +90s");
    assert.equal(run90s.waitUntilTasks.length, 0);

    // Case B: >7.5 min elapsed -> 1 sequential hop before response, 0 sync writes, 0 codes/ writes, 1 deferred stats/ write via ctx.waitUntil
    const staleStats: ReferralStats = {
      ...initialStats,
      lastSeenIpAt: Date.now() - REFERRAL_IP_REFRESH_INTERVAL_MS - 10_000,
    };
    store.seedJson(`referrals/stats/${acct.workspaceId}.json`, staleStats);
    store.resetTrace();

    const req8m = new Request("http://localhost:3000/api/account", {
      headers: { cookie, "x-forwarded-for": ip },
    });
    const run8m = runInCfRequest(store.env, () => accountGet(req8m));
    const res8m = await run8m.result;
    assert.equal(res8m.status, 200);
    assert.equal(store.completedWaves, 1, "Response must complete in 1 sequential storage hop");
    assert.equal(
      store.events.filter((e) => e.op === "put" && e.completed).length,
      0,
      "Expected 0 synchronous writes before GET response",
    );
    assert.equal(run8m.waitUntilTasks.length, 1, "Expected 1 deferred task scheduled via ctx.waitUntil");

    await Promise.all(run8m.waitUntilTasks);
    const deferredPuts = store.events.filter((e) => e.op === "put").map((e) => e.key);
    assert.deepEqual(deferredPuts, [`referrals/stats/${acct.workspaceId}.json`]);
    const persistedStats = store.readJson<ReferralStats>(`referrals/stats/${acct.workspaceId}.json`);
    assert.ok(persistedStats && (persistedStats.lastSeenIpAt ?? 0) > (staleStats.lastSeenIpAt ?? 0));

    // Case C: Safe fallback when ctx.waitUntil is unavailable (outside Cloudflare Workers)
    store.seedJson(`referrals/stats/${acct.workspaceId}.json`, staleStats);
    store.resetTrace();
    const reqNoWaitUntil = new Request("http://localhost:3000/api/account", {
      headers: { cookie, "x-forwarded-for": "203.0.113.99" },
    });
    const runNoWaitUntil = runInCfRequest(store.env, () => accountGet(reqNoWaitUntil), {
      withWaitUntil: false,
    });
    const resNoWaitUntil = await runNoWaitUntil.result;
    assert.equal(resNoWaitUntil.status, 200);
    assert.equal(store.completedWaves, 1);
    assert.equal(store.events.filter((e) => e.op === "put" && e.completed).length, 0);
    await sleep(35);
    const fallbackPuts = store.events.filter((e) => e.op === "put" && e.completed).map((e) => e.key);
    assert.deepEqual(fallbackPuts, [`referrals/stats/${acct.workspaceId}.json`]);
  });

  it("POST /api/account switch_tier and redeem_code skip redundant getAccountById when updateAccountTier succeeds and fall back on failure", async () => {
    const acct = makeAccount("b2c3d4e5f6071829", "ws0000000000000000000002", "free");
    const cookie = makeAccountCookie(acct);
    const ip = "203.0.113.55";

    // 1. switch_tier success -> only 1 accounts/by-id read (inside updateAccountTier)
    {
      const store = createMockD1();
      store.seedJson(`accounts/by-id/${acct.id}.json`, acct);
      store.seedJson(`referrals/stats/${acct.workspaceId}.json`, {
        code: deriveReferralCode(acct.workspaceId),
        workspaceId: acct.workspaceId,
        accountId: acct.id,
        invitedWorkspaces: [],
        invitedAccountIds: [],
        invitedEmailHashes: [],
        recentClaims: [],
        updatedAt: Date.now(),
      } satisfies ReferralStats);
      store.resetTrace();

      const req = new Request("http://localhost:3000/api/account", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ action: "switch_tier", tier: "pro" }),
      });
      const res = await runInCfRequest(store.env, () => accountPost(req)).result;
      assert.equal(res.status, 200);
      const body = (await res.json()) as { tier: string; account: { tier: string } | null };
      assert.equal(body.tier, "pro");
      assert.equal(body.account?.tier, "pro");

      const acctReads = store.events.filter(
        (e) => e.op === "get" && e.key === `accounts/by-id/${acct.id}.json`,
      );
      assert.equal(acctReads.length, 1, "switch_tier must not re-read account in buildAccountPayload");
    }

    // 2. switch_tier failure -> updateAccountTier fails, buildAccountPayload falls back to reading account
    {
      const store = createMockD1({ failPutKeyPrefix: "accounts/" });
      store.seedJson(`accounts/by-id/${acct.id}.json`, acct);
      store.resetTrace();

      const req = new Request("http://localhost:3000/api/account", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ action: "switch_tier", tier: "pro" }),
      });
      const res = await runInCfRequest(store.env, () => accountPost(req)).result;
      assert.equal(res.status, 200);
      const body = (await res.json()) as { tier: string; account: { tier: string } | null };
      assert.equal(body.tier, "pro");
      assert.equal(body.account?.tier, "pro");

      const acctReads = store.events.filter(
        (e) => e.op === "get" && e.key === `accounts/by-id/${acct.id}.json`,
      );
      assert.equal(acctReads.length, 2, "switch_tier must fall back to reading account when updateAccountTier fails");
    }

    // 3. redeem_code success & failure fallback
    process.env.OFFERHUNT_PRO_CODES = "PRO-TEST-CODE";
    try {
      const storeOk = createMockD1();
      storeOk.seedJson(`accounts/by-id/${acct.id}.json`, acct);
      storeOk.resetTrace();

      const reqOk = new Request("http://localhost:3000/api/account", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ action: "redeem_code", code: "PRO-TEST-CODE" }),
      });
      const resOk = await runInCfRequest(storeOk.env, () => accountPost(reqOk)).result;
      assert.equal(resOk.status, 200);
      const bodyOk = (await resOk.json()) as { tier: string; account: { tier: string } | null };
      assert.equal(bodyOk.tier, "pro");
      assert.equal(bodyOk.account?.tier, "pro");
      const okReads = storeOk.events.filter(
        (e) => e.op === "get" && e.key === `accounts/by-id/${acct.id}.json`,
      );
      assert.equal(okReads.length, 1, "redeem_code must not re-read account in buildAccountPayload");

      const storeFail = createMockD1({ failPutKeyPrefix: "accounts/" });
      storeFail.seedJson(`accounts/by-id/${acct.id}.json`, acct);
      storeFail.resetTrace();

      const reqFail = new Request("http://localhost:3000/api/account", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ action: "redeem_code", code: "PRO-TEST-CODE" }),
      });
      const resFail = await runInCfRequest(storeFail.env, () => accountPost(reqFail)).result;
      assert.equal(resFail.status, 200);
      const bodyFail = (await resFail.json()) as { tier: string; account: { tier: string } | null };
      assert.equal(bodyFail.tier, "pro");
      assert.equal(bodyFail.account?.tier, "pro");
      const failReads = storeFail.events.filter(
        (e) => e.op === "get" && e.key === `accounts/by-id/${acct.id}.json`,
      );
      assert.equal(failReads.length, 2, "redeem_code must fall back to reading account when updateAccountTier fails");
    } finally {
      delete process.env.OFFERHUNT_PRO_CODES;
    }
  });

  it("stale signed oh_acct cookie for a missing account returns account: null, uses IP-based rate limits, and writes no referral records", async () => {
    const store = createMockD1();
    const missingAcct = makeAccount("c3d4e5f60718293a", "ws0000000000000000000003", "pro");
    const cookie = makeAccountCookie(missingAcct);
    const ip = "198.51.100.77";
    const now = Date.now();

    // Seed distinct account vs guest IP rate-limit buckets
    const acctKeys = getRateLimitKeys("ai", { ip, accountId: missingAcct.id });
    const guestKeys = getRateLimitKeys("ai", { ip, accountId: null });
    store.seedRateLimit(toCloudRlKey(acctKeys.dailyKey), 5, 86_400_000, now);
    store.seedRateLimit(toCloudRlKey(acctKeys.shortKey), 4, 600_000, now);
    store.seedRateLimit(toCloudRlKey(guestKeys.dailyKey), 3, 86_400_000, now);
    store.seedRateLimit(toCloudRlKey(guestKeys.shortKey), 2, 600_000, now);

    // Do NOT seed accounts/by-id/<missingAcct.id>.json
    store.resetTrace();
    const req = new Request("http://localhost:3000/api/account", {
      headers: { cookie, "x-forwarded-for": ip },
    });
    const run = runInCfRequest(store.env, () => accountGet(req));
    const res = await run.result;
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      account: unknown;
      referral: unknown;
      usage: { usedToday: number; used10m: number };
    };
    assert.equal(body.account, null);
    assert.equal(body.referral, undefined);
    assert.equal(body.usage.usedToday, 3, "Expected guest IP daily rate-limit count");
    assert.equal(body.usage.used10m, 2, "Expected guest IP 10m rate-limit count");
    assert.equal(run.waitUntilTasks.length, 0);
    assert.equal(
      store.events.filter((e) => e.op === "put" && e.key.startsWith("referrals/")).length,
      0,
      "Must not write any referral stats or codes for a missing account",
    );

    // Even if an orphan referrals/stats record exists for the stale workspace, discard it and never mutate it
    store.seedJson(`referrals/stats/${missingAcct.workspaceId}.json`, {
      code: deriveReferralCode(missingAcct.workspaceId),
      workspaceId: missingAcct.workspaceId,
      accountId: missingAcct.id,
      invitedWorkspaces: [],
      invitedAccountIds: [],
      invitedEmailHashes: [],
      recentClaims: [],
      lastSeenIpHash: "stale-hash",
      lastSeenIpAt: 1,
      updatedAt: 1,
    } satisfies ReferralStats);
    store.resetTrace();

    const runOrphan = runInCfRequest(store.env, () => accountGet(req));
    const resOrphan = await runOrphan.result;
    assert.equal(resOrphan.status, 200);
    const orphanBody = (await resOrphan.json()) as {
      account: unknown;
      referral: unknown;
      usage: { usedToday: number; used10m: number };
    };
    assert.equal(orphanBody.account, null);
    assert.equal(orphanBody.referral, undefined);
    assert.equal(orphanBody.usage.usedToday, 3);
    assert.equal(orphanBody.usage.used10m, 2);
    assert.equal(runOrphan.waitUntilTasks.length, 0);
    assert.equal(
      store.events.filter((e) => e.op === "put" && e.key.startsWith("referrals/")).length,
      0,
      "Must not mutate existing orphan referral stats for a missing account",
    );
  });

  it("keeps synchronous writes on POST register so same_ip_cooldown takes effect immediately, and creates missing stats on GET only after confirming account exists", async () => {
    const store = createMockD1();
    const inviterIp = "203.0.113.88";

    // 1. Register inviter -> synchronous stats/ and codes/ write with lastSeenIpHash
    const regInviterReq = new Request("http://localhost:3000/api/account", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": inviterIp },
      body: JSON.stringify({
        action: "register",
        email: "inviter-sync@example.test",
        password: "password123",
      }),
    });
    const regInviterRun = runInCfRequest(store.env, () => accountPost(regInviterReq));
    const regInviterRes = await regInviterRun.result;
    assert.equal(regInviterRes.status, 200);
    assert.equal(regInviterRun.waitUntilTasks.length, 0, "Registration must write referral stats synchronously");
    const inviterBody = (await regInviterRes.json()) as { referral?: { code: string } };
    assert.ok(inviterBody.referral?.code);

    // 2. Register invitee from same IP and immediately claim referral -> 403 same_ip_cooldown
    const regInviteeReq = new Request("http://localhost:3000/api/account", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": inviterIp },
      body: JSON.stringify({
        action: "register",
        email: "invitee-sync@example.test",
        password: "password123",
      }),
    });
    const regInviteeRes = await runInCfRequest(store.env, () => accountPost(regInviteeReq)).result;
    assert.equal(regInviteeRes.status, 200);
    const inviteeCookie = (regInviteeRes.headers.getSetCookie?.() ?? [])
      .find((c) => c.startsWith("oh_acct="))
      ?.split(";")[0];
    assert.ok(inviteeCookie);

    const claimReq = new Request("http://localhost:3000/api/account", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": inviterIp,
        cookie: inviteeCookie,
      },
      body: JSON.stringify({ action: "claim_referral", refCode: inviterBody.referral.code }),
    });
    const claimRes = await runInCfRequest(store.env, () => accountPost(claimReq)).result;
    assert.equal(claimRes.status, 403);
    assert.equal(((await claimRes.json()) as { reason?: string }).reason, "same_ip_cooldown");

    // 3. Existing account with no referral stats yet -> GET creates stats/ + codes/ synchronously after confirming account
    const noStatsAcct = makeAccount("d4e5f60718293a4b", "ws0000000000000000000004", "free");
    store.seedJson(`accounts/by-id/${noStatsAcct.id}.json`, noStatsAcct);
    store.resetTrace();
    const getMissingStatsReq = new Request("http://localhost:3000/api/account", {
      headers: {
        cookie: makeAccountCookie(noStatsAcct),
        "x-forwarded-for": "203.0.113.89",
      },
    });
    const getMissingStatsRun = runInCfRequest(store.env, () => accountGet(getMissingStatsReq));
    const getMissingStatsRes = await getMissingStatsRun.result;
    assert.equal(getMissingStatsRes.status, 200);
    const missingStatsBody = (await getMissingStatsRes.json()) as { referral?: { code: string } };
    assert.equal(missingStatsBody.referral?.code, deriveReferralCode(noStatsAcct.workspaceId));
    assert.equal(getMissingStatsRun.waitUntilTasks.length, 0);
    const createdPuts = store.events.filter((e) => e.op === "put").map((e) => e.key).sort();
    assert.deepEqual(createdPuts, [
      `referrals/codes/${deriveReferralCode(noStatsAcct.workspaceId).toLowerCase()}.json`,
      `referrals/stats/${noStatsAcct.workspaceId}.json`,
    ]);
  });
});
