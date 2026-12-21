import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { cfStoreGetIfChanged } from "@/lib/storage/cf-store";
import {
  deleteStore,
  getStoreSnapshot,
  readStore,
  updateStore,
  writeStore,
  type OfferHuntDatabase,
} from "@/lib/storage/db";

const cfContextALS = new AsyncLocalStorage<Record<string, unknown>>();
Object.defineProperty(globalThis, Symbol.for("__cloudflare-context__"), {
  configurable: true,
  get() {
    return cfContextALS.getStore();
  },
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Etag = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);

interface StoreCacheInternal {
  byWorkspace: Map<string, { snapshot: unknown; pending: unknown; lastCheckedAt: number }>;
  snapshotsByDb: WeakMap<object, unknown>;
  requestPending: WeakMap<object, Map<string, Promise<unknown>>>;
}

function getInternalStoreCache(): StoreCacheInternal | undefined {
  return (globalThis as unknown as { __offerhuntStoreCache?: StoreCacheInternal })
    .__offerhuntStoreCache;
}

function resetGlobalStoreState(): void {
  const holder = globalThis as unknown as Record<string, unknown>;
  delete holder.__offerhuntStoreCache;
  delete holder.__offerhuntStoreLocks;
}

function makePayload(name: string): string {
  const db: OfferHuntDatabase = {
    profile: {
      name,
      contact: "dev@example.com",
      education: "BS CS",
      targetRoles: ["Backend Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/example" }],
      skills: ["TypeScript", "Node.js", "SQL"],
      experiences: [],
      facts: [],
      completeness: 50,
      missingSlots: [],
      updatedAt: 1700000000000,
    },
    materials: [],
    dialog: [],
    generatedResumes: [],
    offers: [],
    latestPlaybook: null,
  };
  return JSON.stringify(db);
}

interface MockD1Call {
  sql: string;
  params: unknown[];
  op: "first" | "all" | "run";
}

function createMockD1(options?: { rttMs?: number; forbidHead?: boolean }) {
  const rows = new Map<string, { value: string; etag: string }>();
  const calls: MockD1Call[] = [];
  const rttMs = options?.rttMs ?? 0;

  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          params = values;
          return stmt;
        },
        async first<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          calls.push({ sql: norm, params: [...params], op: "first" });
          if (rttMs > 0) await sleep(rttMs);

          if (
            norm ===
            "SELECT etag, CASE WHEN etag = ? THEN NULL ELSE value END AS value FROM kv_blobs WHERE key = ?"
          ) {
            const [knownEtag, key] = params as [string, string];
            const row = rows.get(key);
            if (!row) return null;
            return {
              etag: row.etag,
              value: row.etag === knownEtag ? null : row.value,
            } as unknown as T;
          }
          if (norm === "SELECT value, etag FROM kv_blobs WHERE key = ?") {
            const [key] = params as [string];
            const row = rows.get(key);
            return (row ? { value: row.value, etag: row.etag } : null) as unknown as T;
          }
          if (norm === "SELECT etag FROM kv_blobs WHERE key = ?") {
            if (options?.forbidHead) {
              throw new Error("Regression: cfStoreHead (SELECT etag) must not be called");
            }
            const [key] = params as [string];
            const row = rows.get(key);
            return (row ? { etag: row.etag } : null) as unknown as T;
          }
          throw new Error(`Unexpected D1 first() SQL: ${norm}`);
        },
        async all<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          calls.push({ sql: norm, params: [...params], op: "all" });
          if (rttMs > 0) await sleep(rttMs);
          return { results: [] as T[] };
        },
        async run() {
          const norm = sql.replace(/\s+/g, " ").trim();
          calls.push({ sql: norm, params: [...params], op: "run" });
          if (rttMs > 0) await sleep(rttMs);

          if (norm.startsWith("INSERT OR IGNORE INTO kv_blobs")) {
            const [key, value, etag] = params as [string, string, string];
            if (rows.has(key)) return { success: true, meta: { changes: 0 } };
            rows.set(key, { value, etag });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith("UPDATE kv_blobs SET value = ?, etag = ?, updated_at = ? WHERE key = ? AND etag = ?")) {
            const [value, etag, , key, expectedEtag] = params as [
              string,
              string,
              number,
              string,
              string,
            ];
            const cur = rows.get(key);
            if (!cur || cur.etag !== expectedEtag) {
              return { success: true, meta: { changes: 0 } };
            }
            rows.set(key, { value, etag });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith("INSERT INTO kv_blobs")) {
            const [key, value, etag] = params as [string, string, string];
            rows.set(key, { value, etag });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith("DELETE FROM kv_blobs WHERE key = ?")) {
            const [key] = params as [string];
            rows.delete(key);
            return { success: true, meta: { changes: 1 } };
          }
          throw new Error(`Unexpected D1 run() SQL: ${norm}`);
        },
      };
      return stmt;
    },
  };

  return {
    env: { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
    calls,
    seed(key: string, value: string): string {
      const etag = sha256Etag(value);
      rows.set(key, { value, etag });
      return etag;
    },
    remove(key: string): void {
      rows.delete(key);
    },
    clearCalls(): void {
      calls.length = 0;
    },
  };
}

interface MockR2Call {
  op: "get" | "head" | "put" | "delete" | "list";
  key?: string;
  options?: unknown;
}

function createMockR2(options?: { rttMs?: number; forbidHead?: boolean }) {
  const objects = new Map<string, { value: string; etag: string }>();
  const calls: MockR2Call[] = [];
  const rttMs = options?.rttMs ?? 0;

  const bucket = {
    async get(key: string, getOpts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      calls.push({ op: "get", key, options: getOpts });
      if (rttMs > 0) await sleep(rttMs);
      const obj = objects.get(key);
      if (!obj) return null;
      if (getOpts?.onlyIf?.etagDoesNotMatch && getOpts.onlyIf.etagDoesNotMatch === obj.etag) {
        // Cloudflare R2 returns R2Object (without body/text()) when onlyIf fails
        return { httpEtag: obj.etag, etag: obj.etag };
      }
      return {
        httpEtag: obj.etag,
        etag: obj.etag,
        async text() {
          return obj.value;
        },
      };
    },
    async head(key: string) {
      calls.push({ op: "head", key });
      if (options?.forbidHead) {
        throw new Error("Regression: R2 head() must not be called in cloud read path");
      }
      if (rttMs > 0) await sleep(rttMs);
      const obj = objects.get(key);
      return obj ? { httpEtag: obj.etag, etag: obj.etag } : null;
    },
    async put(
      key: string,
      value: string,
      putOpts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } },
    ) {
      calls.push({ op: "put", key, options: putOpts });
      if (rttMs > 0) await sleep(rttMs);
      const cur = objects.get(key);
      if (putOpts?.onlyIf?.etagDoesNotMatch === "*" && cur) return null;
      if (putOpts?.onlyIf?.etagMatches && (!cur || cur.etag !== putOpts.onlyIf.etagMatches)) {
        return null;
      }
      const etag = sha256Etag(value);
      objects.set(key, { value, etag });
      return { httpEtag: etag, etag };
    },
    async delete(key: string) {
      calls.push({ op: "delete", key });
      if (rttMs > 0) await sleep(rttMs);
      objects.delete(key);
    },
    async list() {
      calls.push({ op: "list" });
      if (rttMs > 0) await sleep(rttMs);
      return { objects: [...objects.keys()].map((k) => ({ key: k })) };
    },
  };

  return {
    env: { OFFERHUNT_STORAGE: "r2", STORE_BUCKET: bucket },
    calls,
    seed(key: string, value: string): string {
      const etag = sha256Etag(value);
      objects.set(key, { value, etag });
      return etag;
    },
    remove(key: string): void {
      objects.delete(key);
    },
    clearCalls(): void {
      calls.length = 0;
    },
  };
}

function runInRequest<T>(env: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  return cfContextALS.run({ env, ctx: {}, cf: {} }, fn);
}

const WS_ID = "0123456789abcdef0123456789abcdef";
const WS_KEY = `workspaces/${WS_ID}/store.json`;

test("D1 stale cached snapshot triggers 1 conditional query instead of head + get", async () => {
  resetGlobalStoreState();
  const d1 = createMockD1({ forbidHead: true });
  const etag1 = d1.seed(WS_KEY, makePayload("Alice v1"));

  const snap1 = await runInRequest(d1.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap1.db.profile.name, "Alice v1");
  assert.equal(snap1.fingerprint, etag1);

  // Simulate another isolate updating D1 and cache becoming stale
  const etag2 = d1.seed(WS_KEY, makePayload("Alice v2"));
  getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
  d1.clearCalls();

  const snap2 = await runInRequest(d1.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap2.db.profile.name, "Alice v2");
  assert.equal(snap2.fingerprint, etag2);
  assert.equal(d1.calls.length, 1);
  assert.equal(
    d1.calls[0].sql,
    "SELECT etag, CASE WHEN etag = ? THEN NULL ELSE value END AS value FROM kv_blobs WHERE key = ?",
  );
  assert.deepEqual(d1.calls[0].params, [etag1, WS_KEY]);
});

test("R2 stale cached snapshot triggers 1 conditional get with etagDoesNotMatch instead of head + get", async () => {
  resetGlobalStoreState();
  const r2 = createMockR2({ forbidHead: true });
  const etag1 = r2.seed(WS_KEY, makePayload("Bob v1"));

  const snap1 = await runInRequest(r2.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap1.db.profile.name, "Bob v1");
  assert.equal(snap1.fingerprint, etag1);

  const etag2 = r2.seed(WS_KEY, makePayload("Bob v2"));
  getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
  r2.clearCalls();

  const snap2 = await runInRequest(r2.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap2.db.profile.name, "Bob v2");
  assert.equal(snap2.fingerprint, etag2);
  assert.equal(r2.calls.length, 1);
  assert.equal(r2.calls[0].op, "get");
  assert.deepEqual(r2.calls[0].options, { onlyIf: { etagDoesNotMatch: etag1 } });
});

test("Unchanged cached snapshot in D1 and R2 runs 1 conditional query, returns existing frozen reference, and skips JSON.parse", async () => {
  for (const mode of ["d1", "r2"] as const) {
    resetGlobalStoreState();
    const store = mode === "d1" ? createMockD1({ forbidHead: true }) : createMockR2({ forbidHead: true });
    store.seed(WS_KEY, makePayload(`Unchanged-${mode}`));

    const snap1 = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.ok(Object.isFrozen(snap1.db));

    const entry = getInternalStoreCache()!.byWorkspace.get(WS_ID)!;
    entry.lastCheckedAt = 0;
    store.clearCalls();

    let parseCalls = 0;
    const origParse = JSON.parse;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls++;
      return origParse(...args);
    }) as typeof JSON.parse;

    try {
      const snap2 = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
      assert.equal(snap2, snap1, `${mode}: must return exact cached StoreSnapshot reference`);
      assert.equal(parseCalls, 0, `${mode}: must skip JSON.parse on unchanged revalidation`);
      assert.equal(store.calls.length, 1, `${mode}: must execute exactly 1 conditional query`);
      assert.ok(entry.lastCheckedAt > 0, `${mode}: must refresh cache.lastCheckedAt`);
    } finally {
      JSON.parse = origParse;
    }
  }
});

test("Missing keys return empty database with fingerprint 'missing' across cold, unchanged-missing, and remote-delete paths", async () => {
  for (const mode of ["d1", "r2"] as const) {
    resetGlobalStoreState();
    const store = mode === "d1" ? createMockD1({ forbidHead: true }) : createMockR2({ forbidHead: true });

    // 1. Cold read on missing key
    const missingSnap1 = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.equal(missingSnap1.fingerprint, "missing");
    assert.equal(missingSnap1.db.profile.name, "");

    // 2. Stale revalidation while still missing -> reuses existing snapshot in 1 call
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.clearCalls();
    const missingSnap2 = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.equal(missingSnap2, missingSnap1);
    assert.equal(store.calls.length, 1);

    // 3. Another isolate creates the key -> single conditional query fetches it
    store.seed(WS_KEY, makePayload("CreatedRemotely"));
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.clearCalls();
    const createdSnap = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.equal(createdSnap.db.profile.name, "CreatedRemotely");
    assert.notEqual(createdSnap.fingerprint, "missing");
    assert.equal(store.calls.length, 1);

    // 4. Another isolate deletes the key -> single conditional query returns empty missing snapshot
    store.remove(WS_KEY);
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.clearCalls();
    const deletedSnap = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.equal(deletedSnap.fingerprint, "missing");
    assert.equal(deletedSnap.db.profile.name, "");
    assert.equal(store.calls.length, 1);
  }
});

test("Concurrent readStore calls in same request coalesce to 1 remote query, while distinct requests do not share I/O promises", async () => {
  for (const mode of ["d1", "r2"] as const) {
    resetGlobalStoreState();
    const store =
      mode === "d1"
        ? createMockD1({ rttMs: 15, forbidHead: true })
        : createMockR2({ rttMs: 15, forbidHead: true });
    store.seed(WS_KEY, makePayload("ConcurrentTest"));

    // Part A: 4 concurrent calls in the SAME request context -> 1 remote query
    store.clearCalls();
    const sameReqResults = await runInRequest(store.env, () =>
      Promise.all([readStore(WS_ID), readStore(WS_ID), readStore(WS_ID), readStore(WS_ID)]),
    );
    assert.equal(store.calls.length, 1, `${mode}: same-request reads must share 1 remote query`);
    assert.equal(sameReqResults[0], sameReqResults[1]);
    assert.equal(sameReqResults[1], sameReqResults[2]);
    assert.equal(sameReqResults[2], sameReqResults[3]);

    // Part B: 2 concurrent calls in DIFFERENT request contexts -> 2 separate remote queries (no cross-request I/O)
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.seed(WS_KEY, makePayload("ConcurrentCrossRequest"));
    store.clearCalls();

    const [resA, resB] = await Promise.all([
      runInRequest(store.env, () => readStore(WS_ID)),
      runInRequest(store.env, () => readStore(WS_ID)),
    ]);

    assert.equal(resA.profile.name, "ConcurrentCrossRequest");
    assert.equal(resB.profile.name, "ConcurrentCrossRequest");
    assert.equal(
      store.calls.length,
      2,
      `${mode}: distinct request contexts must never share an in-flight I/O promise`,
    );
  }
});

test("cfStoreGetIfChanged directly returns missing, unchanged, and changed for both D1 and R2", async () => {
  for (const mode of ["d1", "r2"] as const) {
    const store = mode === "d1" ? createMockD1() : createMockR2();

    const r1 = await runInRequest(store.env, () => cfStoreGetIfChanged(WS_KEY, "etag0"));
    assert.deepEqual(r1, { status: "missing" });

    const payload1 = makePayload("DirectCheck1");
    const etag1 = store.seed(WS_KEY, payload1);

    const r2 = await runInRequest(store.env, () => cfStoreGetIfChanged(WS_KEY, etag1));
    assert.deepEqual(r2, { status: "unchanged", etag: etag1 });

    const r3 = await runInRequest(store.env, () => cfStoreGetIfChanged(WS_KEY, "stale-etag"));
    assert.deepEqual(r3, { status: "changed", text: payload1, etag: etag1 });
  }
});

test("updateStore preserves optimistic concurrency retry semantics in D1 and R2 modes", async () => {
  for (const mode of ["d1", "r2"] as const) {
    resetGlobalStoreState();
    const store = mode === "d1" ? createMockD1({ forbidHead: true }) : createMockR2({ forbidHead: true });
    store.seed(WS_KEY, makePayload("Initial"));

    // Populate cache with Initial
    await runInRequest(store.env, () => readStore(WS_ID));

    // Another isolate mutates remote store, making our cached ETag stale for optimistic write
    store.seed(WS_KEY, makePayload("RemoteEdit"));

    let mutatorCalls = 0;
    const updated = await runInRequest(store.env, () =>
      updateStore(WS_ID, (db) => {
        mutatorCalls++;
        db.profile.name = `${db.profile.name}+Local`;
      }),
    );

    assert.equal(mutatorCalls, 2, `${mode}: should retry once after ETag conflict`);
    assert.equal(updated.profile.name, "RemoteEdit+Local");
  }
});

test("Local filesystem mode preserves cache.pending coalescing and CRUD operations", async () => {
  resetGlobalStoreState();
  const localWsId = "fedcba9876543210fedcba9876543210";
  const localDir = path.join(process.cwd(), ".offerhunt-data", "workspaces", localWsId);

  try {
    const initial = JSON.parse(makePayload("LocalUser")) as OfferHuntDatabase;
    await writeStore(localWsId, initial);

    // Clear in-memory snapshot so concurrent reads trigger filesystem load + cache.pending coalescing
    resetGlobalStoreState();
    const [a, b, c] = await Promise.all([
      readStore(localWsId),
      readStore(localWsId),
      readStore(localWsId),
    ]);
    assert.equal(a.profile.name, "LocalUser");
    assert.equal(a, b);
    assert.equal(b, c);

    const updated = await updateStore(localWsId, (db) => {
      db.profile.name = "LocalUserUpdated";
    });
    assert.equal(updated.profile.name, "LocalUserUpdated");

    const deleted = await deleteStore(localWsId);
    assert.equal(deleted.profile.name, "");
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});
