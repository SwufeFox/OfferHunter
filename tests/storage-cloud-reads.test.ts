import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  cfStoreGetIfChanged,
  cfStoreGetMany,
  cfStoreListValuesByPrefixes,
} from "@/lib/storage/cf-store";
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

function makePartitionedSeed(name: string): {
  manifest: string;
  profile: string;
  dialog: string;
  latestPlaybook: string;
} {
  const db = JSON.parse(makePayload(name)) as OfferHuntDatabase;
  const profile = JSON.stringify(db.profile);
  const dialog = JSON.stringify(db.dialog);
  const latestPlaybook = JSON.stringify(db.latestPlaybook);
  const manifest = JSON.stringify({
    version: 2,
    updatedAt: db.profile.updatedAt,
    branches: {
      profile: sha256Etag(profile),
      dialog: sha256Etag(dialog),
      latestPlaybook: sha256Etag(latestPlaybook),
    },
    offerOrder: [],
    offerRevs: {},
    materialOrder: [],
    materialRevs: {},
    resumeOrder: [],
    resumeRevs: {},
  });
  return { manifest, profile, dialog, latestPlaybook };
}

interface MockD1Call {
  sql: string;
  params: unknown[];
  op: "first" | "all" | "run" | "batch";
}

function createMockD1(options?: { rttMs?: number; forbidHead?: boolean; omitBatch?: boolean }) {
  const rows = new Map<string, { value: string; etag: string }>();
  const calls: MockD1Call[] = [];
  const rttMs = options?.rttMs ?? 0;

  function querySelectSql(norm: string, params: unknown[]) {
    if (norm.startsWith("SELECT key, value, etag FROM kv_blobs WHERE key IN")) {
      const results: Array<{ key: string; value: string; etag: string }> = [];
      for (const k of params as string[]) {
        const row = rows.get(k);
        if (row) results.push({ key: k, value: row.value, etag: row.etag });
      }
      return results;
    }
    if (
      norm ===
      "SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?"
    ) {
      const [start, end, limit] = params as [string, string, number];
      const matchedKeys = [...rows.keys()]
        .filter((k) => k >= start && k < end)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, Math.max(0, Math.floor(limit)));
      return matchedKeys.map((k) => ({ key: k, value: rows.get(k)!.value }));
    }
    return [];
  }

  function runSql(norm: string, params: unknown[]) {
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key >= ? AND key < ?")) {
      const [start, end] = params as [string, string];
      let changes = 0;
      for (const k of [...rows.keys()]) {
        if (k >= start && k < end) {
          rows.delete(k);
          changes++;
        }
      }
      return { success: true, meta: { changes } };
    }
    if (
      norm.startsWith(
        "INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, value, etag, , manifestKey, legacyKey, legacyEtag] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
      ];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      const legacy = rows.get(legacyKey);
      if (!legacy || legacy.etag !== legacyEtag) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (norm.startsWith("INSERT OR IGNORE INTO kv_blobs")) {
      const [key, value, etag] = params as [string, string, string];
      if (rows.has(key)) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, value, etag, , manifestKey, legacyKey, legacyEtag] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
      ];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      const legacy = rows.get(legacyKey);
      if (!legacy || legacy.etag !== legacyEtag) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?)",
      )
    ) {
      const [key, value, etag, , manifestKey] = params as [string, string, string, number, string];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, value, etag, , manifestKey, expectedEtag] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
      ];
      const cur = rows.get(manifestKey);
      if (!cur || cur.etag !== expectedEtag) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "UPDATE kv_blobs SET value = ?, etag = ?, updated_at = ? WHERE key = ? AND etag = ?",
      )
    ) {
      const [value, etag, , key, expectedEtag] = params as [string, string, number, string, string];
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
    if (
      norm.startsWith(
        "DELETE FROM kv_blobs WHERE key = ? AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, manifestKey, expectedEtag] = params as [string, string, string];
      const cur = rows.get(manifestKey);
      if (!cur || cur.etag !== expectedEtag) return { success: true, meta: { changes: 0 } };
      rows.delete(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "DELETE FROM kv_blobs WHERE key = ? AND NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?)",
      )
    ) {
      const [key, manifestKey] = params as [string, string];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      rows.delete(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key = ?")) {
      const [key] = params as [string];
      rows.delete(key);
      return { success: true, meta: { changes: 1 } };
    }
    throw new Error(`Unexpected D1 run() SQL: ${norm}`);
  }

  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        sql,
        getParams: () => params,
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
          return { results: querySelectSql(norm, params) as T[] };
        },
        async run() {
          const norm = sql.replace(/\s+/g, " ").trim();
          calls.push({ sql: norm, params: [...params], op: "run" });
          if (rttMs > 0) await sleep(rttMs);
          return runSql(norm, params);
        },
      };
      return stmt;
    },
    ...(options?.omitBatch
      ? {}
      : {
          async batch(statements: Array<{ sql: string; getParams: () => unknown[] }>) {
            calls.push({ sql: `BATCH(${statements.length})`, params: [], op: "batch" });
            if (rttMs > 0) await sleep(rttMs);
            return statements.map((s) => {
              const norm = s.sql.replace(/\s+/g, " ").trim();
              if (norm.startsWith("SELECT ")) {
                return { success: true, results: querySelectSql(norm, s.getParams()) };
              }
              return runSql(norm, s.getParams());
            });
          },
        }),
  };

  function seed(key: string, value: string): string {
    const etag = sha256Etag(value);
    rows.set(key, { value, etag });
    return etag;
  }

  return {
    env: { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
    calls,
    seed,
    seedPartitioned(wsId: string, name: string): string {
      const parts = makePartitionedSeed(name);
      seed(`workspaces/${wsId}/profile.json`, parts.profile);
      seed(`workspaces/${wsId}/dialog.json`, parts.dialog);
      seed(`workspaces/${wsId}/latestPlaybook.json`, parts.latestPlaybook);
      return seed(`workspaces/${wsId}/manifest.json`, parts.manifest);
    },
    remove(key: string): void {
      rows.delete(key);
    },
    removeWorkspace(wsId: string): void {
      const prefix = `workspaces/${wsId}/`;
      for (const k of [...rows.keys()]) {
        if (k.startsWith(prefix)) rows.delete(k);
      }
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

  function seed(key: string, value: string): string {
    const etag = sha256Etag(value);
    objects.set(key, { value, etag });
    return etag;
  }

  return {
    env: { OFFERHUNT_STORAGE: "r2", STORE_BUCKET: bucket },
    calls,
    seed,
    seedPartitioned(wsId: string, name: string): string {
      const parts = makePartitionedSeed(name);
      seed(`workspaces/${wsId}/profile.json`, parts.profile);
      seed(`workspaces/${wsId}/dialog.json`, parts.dialog);
      seed(`workspaces/${wsId}/latestPlaybook.json`, parts.latestPlaybook);
      return seed(`workspaces/${wsId}/manifest.json`, parts.manifest);
    },
    remove(key: string): void {
      objects.delete(key);
    },
    removeWorkspace(wsId: string): void {
      const prefix = `workspaces/${wsId}/`;
      for (const k of [...objects.keys()]) {
        if (k.startsWith(prefix)) objects.delete(k);
      }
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
const WS_MANIFEST_KEY = `workspaces/${WS_ID}/manifest.json`;

test("D1 stale cached snapshot checks manifest with 1 conditional query and fetches only changed entity keys", async () => {
  resetGlobalStoreState();
  const d1 = createMockD1({ forbidHead: true });
  const etag1 = d1.seedPartitioned(WS_ID, "Alice v1");

  const snap1 = await runInRequest(d1.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap1.db.profile.name, "Alice v1");
  assert.equal(snap1.fingerprint, etag1);

  // Simulate another isolate updating only profile and manifest in D1
  const etag2 = d1.seedPartitioned(WS_ID, "Alice v2");
  getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
  d1.clearCalls();

  const snap2 = await runInRequest(d1.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap2.db.profile.name, "Alice v2");
  assert.equal(snap2.fingerprint, etag2);
  // 1 conditional query for manifest + 1 IN query for only the changed profile.json
  assert.equal(d1.calls.length, 2);
  assert.equal(
    d1.calls[0].sql,
    "SELECT etag, CASE WHEN etag = ? THEN NULL ELSE value END AS value FROM kv_blobs WHERE key = ?",
  );
  assert.deepEqual(d1.calls[0].params, [etag1, WS_MANIFEST_KEY]);
  assert.deepEqual(d1.calls[1].params, [`workspaces/${WS_ID}/profile.json`]);
  assert.strictEqual(snap2.db.dialog, snap1.db.dialog);
  assert.strictEqual(snap2.db.offers, snap1.db.offers);
});

test("R2 stale cached snapshot checks manifest with etagDoesNotMatch and fetches only changed entity keys", async () => {
  resetGlobalStoreState();
  const r2 = createMockR2({ forbidHead: true });
  const etag1 = r2.seedPartitioned(WS_ID, "Bob v1");

  const snap1 = await runInRequest(r2.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap1.db.profile.name, "Bob v1");
  assert.equal(snap1.fingerprint, etag1);

  const etag2 = r2.seedPartitioned(WS_ID, "Bob v2");
  getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
  r2.clearCalls();

  const snap2 = await runInRequest(r2.env, () => getStoreSnapshot(WS_ID));
  assert.equal(snap2.db.profile.name, "Bob v2");
  assert.equal(snap2.fingerprint, etag2);
  assert.equal(r2.calls.length, 2);
  assert.equal(r2.calls[0].op, "get");
  assert.equal(r2.calls[0].key, WS_MANIFEST_KEY);
  assert.deepEqual(r2.calls[0].options, { onlyIf: { etagDoesNotMatch: etag1 } });
  assert.equal(r2.calls[1].key, `workspaces/${WS_ID}/profile.json`);
});

test("Unchanged cached snapshot in D1 and R2 runs 1 conditional manifest query, returns existing frozen reference, and skips JSON.parse", async () => {
  for (const mode of ["d1", "r2"] as const) {
    resetGlobalStoreState();
    const store = mode === "d1" ? createMockD1({ forbidHead: true }) : createMockR2({ forbidHead: true });
    store.seedPartitioned(WS_ID, `Unchanged-${mode}`);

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

    // 2. Stale revalidation while still missing -> reuses existing snapshot
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.clearCalls();
    const missingSnap2 = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.equal(missingSnap2, missingSnap1);

    // 3. Another isolate creates the partitioned workspace -> fetches it
    store.seedPartitioned(WS_ID, "CreatedRemotely");
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.clearCalls();
    const createdSnap = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.equal(createdSnap.db.profile.name, "CreatedRemotely");
    assert.notEqual(createdSnap.fingerprint, "missing");

    // 4. Another isolate deletes the workspace -> returns empty missing snapshot
    store.removeWorkspace(WS_ID);
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.clearCalls();
    const deletedSnap = await runInRequest(store.env, () => getStoreSnapshot(WS_ID));
    assert.equal(deletedSnap.fingerprint, "missing");
    assert.equal(deletedSnap.db.profile.name, "");
  }
});

test("Concurrent readStore calls in same request coalesce remote loads, while distinct requests do not share I/O promises", async () => {
  for (const mode of ["d1", "r2"] as const) {
    resetGlobalStoreState();
    const store =
      mode === "d1"
        ? createMockD1({ rttMs: 15, forbidHead: true })
        : createMockR2({ rttMs: 15, forbidHead: true });
    store.seedPartitioned(WS_ID, "ConcurrentTest");

    // Part A: 4 concurrent calls in the SAME request context coalesce into a single load
    store.clearCalls();
    const sameReqResults = await runInRequest(store.env, () =>
      Promise.all([readStore(WS_ID), readStore(WS_ID), readStore(WS_ID), readStore(WS_ID)]),
    );
    const singleLoadCalls = store.calls.length;
    assert.ok(singleLoadCalls <= (mode === "d1" ? 2 : 4), `${mode}: same-request reads must coalesce`);
    assert.equal(sameReqResults[0], sameReqResults[1]);
    assert.equal(sameReqResults[1], sameReqResults[2]);
    assert.equal(sameReqResults[2], sameReqResults[3]);

    // Part B: 2 concurrent calls in DIFFERENT request contexts -> 2 separate remote revalidations (no cross-request I/O)
    getInternalStoreCache()!.byWorkspace.get(WS_ID)!.lastCheckedAt = 0;
    store.seedPartitioned(WS_ID, "ConcurrentCrossRequest");
    store.clearCalls();

    const [resA, resB] = await Promise.all([
      runInRequest(store.env, () => readStore(WS_ID)),
      runInRequest(store.env, () => readStore(WS_ID)),
    ]);

    assert.equal(resA.profile.name, "ConcurrentCrossRequest");
    assert.equal(resB.profile.name, "ConcurrentCrossRequest");
    const manifestGets = store.calls.filter((c) =>
      "params" in c ? c.params.includes(WS_MANIFEST_KEY) : c.key === WS_MANIFEST_KEY,
    );
    assert.equal(
      manifestGets.length,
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

test("D1 cfStoreGetMany keeps single-chunk on stmt.all() and batches multi-chunk reads in one db.batch() call", async () => {
  const d1 = createMockD1();
  const expectedEtags = new Map<string, string>();
  for (let i = 0; i < 193; i++) {
    const key = `k/${String(i).padStart(3, "0")}`;
    const value = `val-${i}`;
    expectedEtags.set(key, d1.seed(key, value));
  }

  // Empty input returns early without touching D1
  const emptyRes = await runInRequest(d1.env, () => cfStoreGetMany([]));
  assert.equal(emptyRes.size, 0);
  assert.equal(d1.calls.length, 0);

  // 90 keys (1 chunk) stays on stmt.all()
  const keys90 = Array.from({ length: 90 }, (_, i) => `k/${String(i).padStart(3, "0")}`);
  const res90 = await runInRequest(d1.env, () => cfStoreGetMany(keys90));
  assert.equal(res90.size, 90);
  assert.equal(d1.calls.length, 1);
  assert.equal(d1.calls[0].op, "all");
  assert.deepEqual(res90.get("k/000"), { text: "val-0", etag: expectedEtags.get("k/000") });
  assert.deepEqual(res90.get("k/089"), { text: "val-89", etag: expectedEtags.get("k/089") });

  // 180 keys (2 chunks) uses one db.batch() call
  d1.clearCalls();
  const keys180 = Array.from({ length: 180 }, (_, i) => `k/${String(i).padStart(3, "0")}`);
  const res180 = await runInRequest(d1.env, () => cfStoreGetMany(keys180));
  assert.equal(res180.size, 180);
  assert.equal(d1.calls.length, 1);
  assert.equal(d1.calls[0].op, "batch");
  assert.equal(d1.calls[0].sql, "BATCH(2)");
  assert.deepEqual(res180.get("k/179"), { text: "val-179", etag: expectedEtags.get("k/179") });

  // 193 keys (3 chunks: 90 + 90 + 3) + duplicates + missing key uses one db.batch() call
  d1.clearCalls();
  const keys193 = Array.from({ length: 193 }, (_, i) => `k/${String(i).padStart(3, "0")}`);
  const res193 = await runInRequest(d1.env, () =>
    cfStoreGetMany([...keys193, "k/000", "k/missing"]),
  );
  assert.equal(res193.size, 193);
  assert.equal(res193.has("k/missing"), false);
  assert.equal(d1.calls.length, 1);
  assert.equal(d1.calls[0].op, "batch");
  assert.equal(d1.calls[0].sql, "BATCH(3)");
  for (let i = 0; i < 193; i++) {
    const key = `k/${String(i).padStart(3, "0")}`;
    assert.deepEqual(res193.get(key), { text: `val-${i}`, etag: expectedEtags.get(key) });
  }
});

test("D1 cfStoreGetMany falls back to Promise.all when db.batch is omitted and tolerates missing results entries", async () => {
  const d1 = createMockD1({ omitBatch: true });
  const expectedEtags = new Map<string, string>();
  for (let i = 0; i < 193; i++) {
    const key = `fb/${String(i).padStart(3, "0")}`;
    expectedEtags.set(key, d1.seed(key, `v-${i}`));
  }

  const keys193 = Array.from({ length: 193 }, (_, i) => `fb/${String(i).padStart(3, "0")}`);
  const res = await runInRequest(d1.env, () => cfStoreGetMany(keys193));
  assert.equal(res.size, 193);
  assert.equal(d1.calls.length, 3);
  assert.ok(d1.calls.every((c) => c.op === "all"));
  assert.deepEqual(res.get("fb/192"), { text: "v-192", etag: expectedEtags.get("fb/192") });

  // Missing res?.results entry from db.batch() defaults to empty array
  const sparseEnv = {
    OFFERHUNT_STORAGE: "d1",
    STORE_DB: {
      prepare(sql: string) {
        let params: unknown[] = [];
        const stmt = {
          sql,
          bind(...values: unknown[]) {
            params = values;
            return stmt;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            return { success: true };
          },
          getParams: () => params,
        };
        return stmt;
      },
      async batch() {
        return [
          { success: true },
          { success: true, results: [{ key: "fb/090", value: "v-90", etag: "etag-90" }] },
        ];
      },
    },
  };
  const sparseRes = await runInRequest(sparseEnv, () => cfStoreGetMany(keys193.slice(0, 120)));
  assert.equal(sparseRes.size, 1);
  assert.deepEqual(sparseRes.get("fb/090"), { text: "v-90", etag: "etag-90" });
});

test("D1 cfStoreListValuesByPrefixes keeps single-prefix on stmt.all() and batches multi-prefix queries preserving order", async () => {
  const d1 = createMockD1();
  // Seed 7 prefixes out of order with 3 keys each
  const prefixes = [
    "telemetry/2026-01-07/",
    "telemetry/2026-01-06/",
    "telemetry/2026-01-05/",
    "telemetry/2026-01-04/",
    "telemetry/2026-01-03/",
    "telemetry/2026-01-02/",
    "telemetry/2026-01-01/",
  ];
  for (const prefix of prefixes) {
    d1.seed(`${prefix}c.json`, `${prefix}c`);
    d1.seed(`${prefix}a.json`, `${prefix}a`);
    d1.seed(`${prefix}b.json`, `${prefix}b`);
  }

  // Early returns before touching D1
  assert.deepEqual(
    await runInRequest(d1.env, () => cfStoreListValuesByPrefixes([], 10)),
    [],
  );
  assert.deepEqual(
    await runInRequest(d1.env, () => cfStoreListValuesByPrefixes(prefixes, 0)),
    [],
  );
  assert.deepEqual(
    await runInRequest(d1.env, () => cfStoreListValuesByPrefixes(prefixes, -3)),
    [],
  );
  assert.equal(d1.calls.length, 0);

  // 1 prefix stays on stmt.all()
  const single = await runInRequest(d1.env, () =>
    cfStoreListValuesByPrefixes([prefixes[0]], 2),
  );
  assert.equal(d1.calls.length, 1);
  assert.equal(d1.calls[0].op, "all");
  assert.deepEqual(single, [
    { key: `${prefixes[0]}a.json`, text: `${prefixes[0]}a` },
    { key: `${prefixes[0]}b.json`, text: `${prefixes[0]}b` },
  ]);

  // 7 prefixes uses one db.batch() call and preserves exact prefix order + per-prefix ASC LIMIT order
  d1.clearCalls();
  const multi = await runInRequest(d1.env, () => cfStoreListValuesByPrefixes(prefixes, 2));
  assert.equal(d1.calls.length, 1);
  assert.equal(d1.calls[0].op, "batch");
  assert.equal(d1.calls[0].sql, "BATCH(7)");

  const expected = prefixes.flatMap((prefix) => [
    { key: `${prefix}a.json`, text: `${prefix}a` },
    { key: `${prefix}b.json`, text: `${prefix}b` },
  ]);
  assert.deepEqual(multi, expected);
});

test("D1 cfStoreListValuesByPrefixes falls back to Promise.all when db.batch is omitted and tolerates missing results entries", async () => {
  const d1 = createMockD1({ omitBatch: true });
  const prefixes = Array.from({ length: 7 }, (_, i) => `p/${6 - i}/`);
  for (const prefix of prefixes) {
    d1.seed(`${prefix}2`, `${prefix}v2`);
    d1.seed(`${prefix}1`, `${prefix}v1`);
  }

  const items = await runInRequest(d1.env, () => cfStoreListValuesByPrefixes(prefixes, 1));
  assert.equal(d1.calls.length, 7);
  assert.ok(d1.calls.every((c) => c.op === "all"));
  assert.deepEqual(
    items,
    prefixes.map((prefix) => ({ key: `${prefix}1`, text: `${prefix}v1` })),
  );

  // Missing res?.results entry from db.batch() defaults to empty array
  const sparseEnv = {
    OFFERHUNT_STORAGE: "d1",
    STORE_DB: {
      prepare() {
        const stmt = {
          bind() {
            return stmt;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            return { success: true };
          },
        };
        return stmt;
      },
      async batch() {
        return [
          { success: true },
          { success: true, results: [{ key: "p/1/a", value: "ok" }] },
        ];
      },
    },
  };
  const sparseRes = await runInRequest(sparseEnv, () =>
    cfStoreListValuesByPrefixes(["p/0/", "p/1/"], 10),
  );
  assert.deepEqual(sparseRes, [{ key: "p/1/a", text: "ok" }]);
});

test("D1 batched reads collapse multi-chunk and multi-prefix latency to a single RTT", async () => {
  const rttMs = 25;
  const d1 = createMockD1({ rttMs });

  const keys270 = Array.from({ length: 270 }, (_, i) => `rtt/k/${String(i).padStart(3, "0")}`);
  for (const key of keys270) {
    d1.seed(key, `v-${key}`);
  }
  const prefixes7 = Array.from({ length: 7 }, (_, i) => `rtt/p/${i}/`);
  for (const prefix of prefixes7) {
    d1.seed(`${prefix}item`, `v-${prefix}`);
  }

  d1.clearCalls();
  const t0 = performance.now();
  const manyRes = await runInRequest(d1.env, () => cfStoreGetMany(keys270));
  const getManyElapsed = performance.now() - t0;
  assert.equal(manyRes.size, 270);
  assert.equal(d1.calls.length, 1);
  assert.equal(d1.calls[0].op, "batch");
  assert.equal(d1.calls[0].sql, "BATCH(3)");
  assert.ok(
    getManyElapsed < rttMs * 2.5,
    `expected 1 RTT (~${rttMs}ms) for 3-chunk cfStoreGetMany, got ${getManyElapsed.toFixed(1)}ms`,
  );

  d1.clearCalls();
  const t1 = performance.now();
  const prefixRes = await runInRequest(d1.env, () => cfStoreListValuesByPrefixes(prefixes7, 10));
  const prefixElapsed = performance.now() - t1;
  assert.equal(prefixRes.length, 7);
  assert.equal(d1.calls.length, 1);
  assert.equal(d1.calls[0].op, "batch");
  assert.equal(d1.calls[0].sql, "BATCH(7)");
  assert.ok(
    prefixElapsed < rttMs * 3,
    `expected 1 RTT (~${rttMs}ms) for 7-prefix cfStoreListValuesByPrefixes, got ${prefixElapsed.toFixed(1)}ms`,
  );
});
