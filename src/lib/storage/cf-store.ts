import { getCloudflareContext } from "@opennextjs/cloudflare";

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

interface D1BatchResult<T = Record<string, unknown>> {
  results?: T[];
  success: boolean;
  meta?: { changes?: number };
}

interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
  batch?<T = Record<string, unknown>>(
    statements: D1PreparedStatement[],
  ): Promise<D1BatchResult<T>[]>;
}

interface R2ObjectLike {
  httpEtag?: string;
  etag?: string;
}

interface R2ObjectBodyLike extends R2ObjectLike {
  text(): Promise<string>;
}

interface R2BucketLike {
  get(
    key: string,
    options?: {
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    },
  ): Promise<R2ObjectBodyLike | R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: string,
    options?: {
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
      httpMetadata?: { contentType?: string };
    },
  ): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{ objects: Array<{ key: string }> }>;
}

interface CfEnvBindings {
  STORE_DB?: D1DatabaseLike;
  STORE_BUCKET?: R2BucketLike;
  OFFERHUNT_STORAGE?: string;
}

export function getCloudRequestContext(): object | null {
  try {
    const ctx = getCloudflareContext();
    return ctx && typeof ctx === "object" ? ctx : null;
  } catch {
    return null;
  }
}

export function scheduleCloudBackgroundTask(task: Promise<unknown>): boolean {
  const reqCtx = getCloudRequestContext() as {
    ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
  } | null;
  const execCtx = reqCtx?.ctx;
  if (execCtx && typeof execCtx.waitUntil === "function") {
    try {
      execCtx.waitUntil(task);
      return true;
    } catch {
      // Fall through to safe non-blocking handling
    }
  }
  void task.catch(() => undefined);
  return false;
}

function getCfEnv(): CfEnvBindings {
  try {
    return (getCloudflareContext().env ?? {}) as unknown as CfEnvBindings;
  } catch {
    return {};
  }
}

export function getCloudStorageMode(): "d1" | "r2" | "local" {
  const env = getCfEnv();
  const configured = (process.env.OFFERHUNT_STORAGE ?? env.OFFERHUNT_STORAGE ?? "")
    .trim()
    .toLowerCase();
  if (configured === "d1") return "d1";
  if (configured === "r2") return "r2";
  if (env.STORE_DB) return "d1";
  if (env.STORE_BUCKET) return "r2";
  return "local";
}

export function usesCloudStorage(): boolean {
  return getCloudStorageMode() !== "local";
}

let lastRevisionMs = 0;
let revisionCounter = 0;

export function createRevisionToken(): string {
  const now = Date.now();
  if (now > lastRevisionMs) {
    lastRevisionMs = now;
    revisionCounter = 0;
  } else {
    revisionCounter += 1;
  }
  const randomSuffix = globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `${lastRevisionMs.toString(36)}-${revisionCounter.toString(36)}-${randomSuffix}`;
}

export type CloudConditionalGetResult =
  | { status: "missing" }
  | { status: "unchanged"; etag: string }
  | { status: "changed"; text: string; etag: string };

export async function cfStoreGet(key: string): Promise<{ text: string; etag: string } | null> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const row = await env.STORE_DB.prepare("SELECT value, etag FROM kv_blobs WHERE key = ?")
      .bind(key)
      .first<{ value: string; etag: string }>();
    if (!row) return null;
    return { text: row.value, etag: row.etag };
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const obj = await env.STORE_BUCKET.get(key);
    if (!obj || !("text" in obj) || typeof obj.text !== "function") return null;
    const text = await obj.text();
    return { text, etag: obj.httpEtag ?? obj.etag ?? createRevisionToken() };
  }

  return null;
}

export async function cfStoreGetIfChanged(
  key: string,
  knownEtag: string,
): Promise<CloudConditionalGetResult> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const row = await env.STORE_DB.prepare(
      "SELECT etag, CASE WHEN etag = ? THEN NULL ELSE value END AS value FROM kv_blobs WHERE key = ?",
    )
      .bind(knownEtag, key)
      .first<{ etag: string; value: string | null }>();
    if (!row) return { status: "missing" };
    if (row.value === null) return { status: "unchanged", etag: row.etag };
    return { status: "changed", text: row.value, etag: row.etag };
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const obj = await env.STORE_BUCKET.get(key, {
      onlyIf: { etagDoesNotMatch: knownEtag },
    });
    if (!obj) return { status: "missing" };
    if (!("text" in obj) || typeof obj.text !== "function") {
      return { status: "unchanged", etag: obj.httpEtag ?? obj.etag ?? knownEtag };
    }
    const text = await obj.text();
    return { status: "changed", text, etag: obj.httpEtag ?? obj.etag ?? createRevisionToken() };
  }

  return { status: "missing" };
}

export async function cfStoreHead(key: string): Promise<string | null> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const row = await env.STORE_DB.prepare("SELECT etag FROM kv_blobs WHERE key = ?")
      .bind(key)
      .first<{ etag: string }>();
    return row ? row.etag : null;
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const head = await env.STORE_BUCKET.head(key);
    return head ? (head.httpEtag ?? head.etag ?? "present") : null;
  }

  return null;
}

export async function cfStorePut(
  key: string,
  value: string,
  options?: { expectedEtag?: string; onlyIfMissing?: boolean },
): Promise<string | null> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();
  const nextEtag = createRevisionToken();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const now = Date.now();
    if (options?.onlyIfMissing) {
      const res = await env.STORE_DB.prepare(
        "INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?)",
      )
        .bind(key, value, nextEtag, now)
        .run();
      return (res.meta?.changes ?? 0) > 0 ? nextEtag : null;
    }
    if (options?.expectedEtag) {
      const res = await env.STORE_DB.prepare(
        "UPDATE kv_blobs SET value = ?, etag = ?, updated_at = ? WHERE key = ? AND etag = ?",
      )
        .bind(value, nextEtag, now, key, options.expectedEtag)
        .run();
      return (res.meta?.changes ?? 0) > 0 ? nextEtag : null;
    }
    await env.STORE_DB.prepare(
      "INSERT INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
    )
      .bind(key, value, nextEtag, now)
      .run();
    return nextEtag;
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const onlyIf = options?.onlyIfMissing
      ? { etagDoesNotMatch: "*" }
      : options?.expectedEtag
        ? { etagMatches: options.expectedEtag }
        : undefined;
    const saved = await env.STORE_BUCKET.put(key, value, {
      ...(onlyIf ? { onlyIf } : {}),
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
    if (!saved) return null;
    return saved.httpEtag ?? saved.etag ?? nextEtag;
  }

  return null;
}

export async function cfStoreDelete(key: string): Promise<void> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    await env.STORE_DB.prepare("DELETE FROM kv_blobs WHERE key = ?").bind(key).run();
    return;
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    await env.STORE_BUCKET.delete(key);
  }
}

export async function cfStoreListKeys(prefix: string, limit = 500): Promise<string[]> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const res = await env.STORE_DB.prepare(
      "SELECT key FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?",
    )
      .bind(prefix, `${prefix}\uffff`, limit)
      .all<{ key: string }>();
    return (res.results ?? []).map((r) => r.key);
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const listed = await env.STORE_BUCKET.list({ prefix, limit });
    return listed.objects.map((o) => o.key);
  }

  return [];
}

const R2_LIST_VALUES_CONCURRENCY = 6;
const D1_RANGE_PAGE_SIZE = 15000;
const D1_IN_CHUNK_SIZE = 90;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++;
        await fn(items[idx]!, idx);
      }
    }),
  );
}

async function fetchR2ValuesBounded(
  bucket: R2BucketLike,
  keys: string[],
): Promise<Array<{ key: string; text: string }>> {
  if (keys.length === 0) return [];

  const results: Array<{ key: string; text: string } | null> = new Array(keys.length).fill(null);
  await runWithConcurrency(keys, R2_LIST_VALUES_CONCURRENCY, async (key, idx) => {
    const obj = await bucket.get(key);
    if (!obj || !("text" in obj) || typeof obj.text !== "function") return;
    const text = await obj.text();
    results[idx] = { key, text };
  });
  return results.filter((item): item is { key: string; text: string } => item !== null);
}

function commonPrefix(a: string, b: string): string {
  const maxLen = Math.min(a.length, b.length);
  let i = 0;
  while (i < maxLen && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  return a.slice(0, i);
}

export async function cfStoreListRange(
  startKey: string,
  endKey: string,
  limit = D1_RANGE_PAGE_SIZE,
  pageSize = D1_RANGE_PAGE_SIZE,
): Promise<Array<{ key: string; text: string }>> {
  const safeLimit = Math.floor(limit);
  if (safeLimit <= 0 || startKey >= endKey) return [];

  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const safePageSize = Math.max(1, Math.floor(pageSize));
    const results: Array<{ key: string; text: string }> = [];
    let cursorStart = startKey;
    let isFirstPage = true;

    while (results.length < safeLimit) {
      const remaining = safeLimit - results.length;
      const fetchLimit = Math.min(safePageSize, remaining);
      const sql = isFirstPage
        ? "SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?"
        : "SELECT key, value FROM kv_blobs WHERE key > ? AND key < ? ORDER BY key ASC LIMIT ?";
      const res = await env.STORE_DB.prepare(sql)
        .bind(cursorStart, endKey, fetchLimit)
        .all<{ key: string; value: string }>();
      const rows = res.results ?? [];
      for (const r of rows) {
        results.push({ key: r.key, text: r.value });
      }
      if (rows.length < fetchLimit) {
        break;
      }
      const nextCursor = rows[rows.length - 1].key;
      if (!isFirstPage && nextCursor <= cursorStart) {
        break;
      }
      cursorStart = nextCursor;
      isFirstPage = false;
    }

    return results;
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const bucket = env.STORE_BUCKET;
    const prefix = commonPrefix(startKey, endKey);
    const listed = await bucket.list({ prefix, limit: safeLimit });
    const keys = listed.objects
      .map((o) => o.key)
      .filter((key) => key >= startKey && key < endKey)
      .slice(0, safeLimit);
    return fetchR2ValuesBounded(bucket, keys);
  }

  return [];
}

export async function cfStoreGetMany(
  keys: readonly string[],
): Promise<Map<string, { text: string; etag: string }>> {
  const uniqueKeys = [...new Set(keys)];
  const result = new Map<string, { text: string; etag: string }>();
  if (uniqueKeys.length === 0) return result;

  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const db = env.STORE_DB;
    const statements: D1PreparedStatement[] = [];
    for (let i = 0; i < uniqueKeys.length; i += D1_IN_CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + D1_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      statements.push(
        db
          .prepare(`SELECT key, value, etag FROM kv_blobs WHERE key IN (${placeholders})`)
          .bind(...chunk),
      );
    }
    const queryResults =
      statements.length === 1
        ? [await statements[0]!.all<{ key: string; value: string; etag: string }>()]
        : typeof db.batch === "function"
          ? await db.batch<{ key: string; value: string; etag: string }>(statements)
          : await Promise.all(
              statements.map((stmt) => stmt.all<{ key: string; value: string; etag: string }>()),
            );
    for (const res of queryResults) {
      for (const row of res?.results ?? []) {
        result.set(row.key, { text: row.value, etag: row.etag });
      }
    }
    return result;
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const bucket = env.STORE_BUCKET;
    await runWithConcurrency(uniqueKeys, R2_LIST_VALUES_CONCURRENCY, async (key) => {
      const obj = await bucket.get(key);
      if (!obj || !("text" in obj) || typeof obj.text !== "function") return;
      const text = await obj.text();
      result.set(key, { text, etag: obj.httpEtag ?? obj.etag ?? createRevisionToken() });
    });
    return result;
  }

  return result;
}

export async function cfStoreDeletePrefix(prefix: string): Promise<void> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    await env.STORE_DB.prepare("DELETE FROM kv_blobs WHERE key >= ? AND key < ?")
      .bind(prefix, `${prefix}\uffff`)
      .run();
    return;
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const bucket = env.STORE_BUCKET;
    for (let guard = 0; guard < 100; guard++) {
      const listed = await bucket.list({ prefix, limit: 500 });
      const keys = listed.objects.map((o) => o.key);
      if (keys.length === 0) break;
      await runWithConcurrency(keys, R2_LIST_VALUES_CONCURRENCY, async (key) => {
        await bucket.delete(key);
      });
      if (keys.length < 500) break;
    }
  }
}

export interface CloudBatchCommitOptions {
  manifestKey: string;
  manifestValue: string;
  expectedEtag?: string;
  onlyIfMissing?: boolean;
  legacyGuard?: { key: string; expectedEtag: string };
  replacePrefix?: string;
  puts: Array<{ key: string; value: string }>;
  blobs?: Array<{ key: string; value: string }>;
  deletes?: string[];
}

export async function cfStoreBatchCommit(options: CloudBatchCommitOptions): Promise<string | null> {
  const mode = getCloudStorageMode();
  const env = getCfEnv();
  const nextEtag = createRevisionToken();
  const blobs = options.blobs ?? [];
  const deletes = options.deletes ?? [];

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const db = env.STORE_DB;
    const now = Date.now();
    const statements: D1PreparedStatement[] = [];
    let manifestStmtIndex = -1;

    if (options.replacePrefix) {
      statements.push(
        db
          .prepare("DELETE FROM kv_blobs WHERE key >= ? AND key < ?")
          .bind(options.replacePrefix, `${options.replacePrefix}\uffff`),
      );
      for (const blob of blobs) {
        statements.push(
          db
            .prepare("INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?)")
            .bind(blob.key, blob.value, nextEtag, now),
        );
      }
      for (const item of options.puts) {
        statements.push(
          db
            .prepare(
              "INSERT INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
            )
            .bind(item.key, item.value, nextEtag, now),
        );
      }
      manifestStmtIndex = statements.length;
      statements.push(
        db
          .prepare(
            "INSERT INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
          )
          .bind(options.manifestKey, options.manifestValue, nextEtag, now),
      );
    } else if (options.onlyIfMissing && options.legacyGuard) {
      const legacy = options.legacyGuard;
      for (const blob of blobs) {
        statements.push(
          db
            .prepare("INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?)")
            .bind(blob.key, blob.value, nextEtag, now),
        );
      }
      for (const item of options.puts) {
        statements.push(
          db
            .prepare(
              "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
            )
            .bind(item.key, item.value, nextEtag, now, options.manifestKey, legacy.key, legacy.expectedEtag),
        );
      }
      manifestStmtIndex = statements.length;
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
          )
          .bind(
            options.manifestKey,
            options.manifestValue,
            nextEtag,
            now,
            options.manifestKey,
            legacy.key,
            legacy.expectedEtag,
          ),
      );
      statements.push(
        db
          .prepare("DELETE FROM kv_blobs WHERE key = ? AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)")
          .bind(legacy.key, options.manifestKey, nextEtag),
      );
    } else if (options.onlyIfMissing) {
      for (const blob of blobs) {
        statements.push(
          db
            .prepare("INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?)")
            .bind(blob.key, blob.value, nextEtag, now),
        );
      }
      for (const item of options.puts) {
        statements.push(
          db
            .prepare(
              "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
            )
            .bind(item.key, item.value, nextEtag, now, options.manifestKey),
        );
      }
      for (const key of deletes) {
        statements.push(
          db
            .prepare("DELETE FROM kv_blobs WHERE key = ? AND NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?)")
            .bind(key, options.manifestKey),
        );
      }
      manifestStmtIndex = statements.length;
      statements.push(
        db
          .prepare("INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?)")
          .bind(options.manifestKey, options.manifestValue, nextEtag, now),
      );
    } else if (options.expectedEtag) {
      for (const blob of blobs) {
        statements.push(
          db
            .prepare("INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?)")
            .bind(blob.key, blob.value, nextEtag, now),
        );
      }
      for (const item of options.puts) {
        statements.push(
          db
            .prepare(
              "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
            )
            .bind(item.key, item.value, nextEtag, now, options.manifestKey, options.expectedEtag),
        );
      }
      for (const key of deletes) {
        statements.push(
          db
            .prepare("DELETE FROM kv_blobs WHERE key = ? AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)")
            .bind(key, options.manifestKey, options.expectedEtag),
        );
      }
      manifestStmtIndex = statements.length;
      statements.push(
        db
          .prepare("UPDATE kv_blobs SET value = ?, etag = ?, updated_at = ? WHERE key = ? AND etag = ?")
          .bind(options.manifestValue, nextEtag, now, options.manifestKey, options.expectedEtag),
      );
    } else {
      for (const blob of blobs) {
        statements.push(
          db
            .prepare("INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?)")
            .bind(blob.key, blob.value, nextEtag, now),
        );
      }
      for (const item of options.puts) {
        statements.push(
          db
            .prepare(
              "INSERT INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
            )
            .bind(item.key, item.value, nextEtag, now),
        );
      }
      for (const key of deletes) {
        statements.push(db.prepare("DELETE FROM kv_blobs WHERE key = ?").bind(key));
      }
      manifestStmtIndex = statements.length;
      statements.push(
        db
          .prepare(
            "INSERT INTO kv_blobs (key, value, etag, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag, updated_at = excluded.updated_at",
          )
          .bind(options.manifestKey, options.manifestValue, nextEtag, now),
      );
    }

    if (typeof db.batch === "function") {
      const results = await db.batch(statements);
      const manifestRes = results[manifestStmtIndex];
      return (manifestRes?.meta?.changes ?? 0) > 0 ? nextEtag : null;
    }

    let manifestChanges = 0;
    for (let i = 0; i < statements.length; i++) {
      const res = await statements[i]!.run();
      if (i === manifestStmtIndex) {
        manifestChanges = res.meta?.changes ?? 0;
      }
    }
    return manifestChanges > 0 ? nextEtag : null;
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const bucket = env.STORE_BUCKET;

    if (options.onlyIfMissing && options.legacyGuard) {
      const legacyCheck = await cfStoreGetIfChanged(
        options.legacyGuard.key,
        options.legacyGuard.expectedEtag,
      );
      if (legacyCheck.status !== "unchanged") {
        return null;
      }
    }

    // Write blobs and entities BEFORE updating manifest so readers never observe dangling refs.
    await runWithConcurrency(blobs, R2_LIST_VALUES_CONCURRENCY, async (blob) => {
      await bucket.put(blob.key, blob.value, {
        httpMetadata: { contentType: "text/plain; charset=utf-8" },
      });
    });
    await runWithConcurrency(options.puts, R2_LIST_VALUES_CONCURRENCY, async (item) => {
      await bucket.put(item.key, item.value, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
    });

    const onlyIf = options.onlyIfMissing
      ? { etagDoesNotMatch: "*" }
      : options.expectedEtag
        ? { etagMatches: options.expectedEtag }
        : undefined;

    const saved = await bucket.put(options.manifestKey, options.manifestValue, {
      ...(onlyIf ? { onlyIf } : {}),
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
    if (!saved) return null;

    const committedEtag = saved.httpEtag ?? saved.etag ?? nextEtag;

    if (options.replacePrefix) {
      const keepKeys = new Set<string>([
        options.manifestKey,
        ...blobs.map((b) => b.key),
        ...options.puts.map((p) => p.key),
      ]);
      const existingKeys = await cfStoreListKeys(options.replacePrefix, 1000);
      const staleKeys = existingKeys.filter((k) => !keepKeys.has(k));
      await runWithConcurrency(staleKeys, R2_LIST_VALUES_CONCURRENCY, async (key) => {
        await bucket.delete(key);
      });
    } else {
      const toDelete = [...deletes];
      if (options.legacyGuard) toDelete.push(options.legacyGuard.key);
      await runWithConcurrency(toDelete, R2_LIST_VALUES_CONCURRENCY, async (key) => {
        await bucket.delete(key);
      });
    }

    return committedEtag;
  }

  return null;
}

export async function cfStoreListValues(
  prefix: string,
  limit = 500,
): Promise<Array<{ key: string; text: string }>> {
  if (limit <= 0) return [];
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const res = await env.STORE_DB.prepare(
      "SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?",
    )
      .bind(prefix, `${prefix}\uffff`, limit)
      .all<{ key: string; value: string }>();
    return (res.results ?? []).map((r) => ({ key: r.key, text: r.value }));
  }

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const bucket = env.STORE_BUCKET;
    const listed = await bucket.list({ prefix, limit });
    const keys = listed.objects.map((o) => o.key);
    return fetchR2ValuesBounded(bucket, keys);
  }

  return [];
}

export async function cfStoreListValuesByPrefixes(
  prefixes: string[],
  limitPerPrefix = 500,
): Promise<Array<{ key: string; text: string }>> {
  if (prefixes.length === 0 || limitPerPrefix <= 0) return [];
  const mode = getCloudStorageMode();
  const env = getCfEnv();

  if (mode === "r2") {
    if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET R2 绑定缺失");
    const bucket = env.STORE_BUCKET;
    const keysByPrefix: string[][] = new Array(prefixes.length);
    let nextPrefixIdx = 0;
    const listWorkerCount = Math.min(R2_LIST_VALUES_CONCURRENCY, prefixes.length);

    async function listWorker(): Promise<void> {
      while (nextPrefixIdx < prefixes.length) {
        const idx = nextPrefixIdx++;
        const listed = await bucket.list({ prefix: prefixes[idx], limit: limitPerPrefix });
        keysByPrefix[idx] = listed.objects.map((o) => o.key);
      }
    }

    await Promise.all(Array.from({ length: listWorkerCount }, () => listWorker()));

    const allKeys: string[] = [];
    for (const keys of keysByPrefix) {
      if (!keys) continue;
      for (const key of keys) {
        allKeys.push(key);
      }
    }
    return fetchR2ValuesBounded(bucket, allKeys);
  }

  if (mode === "d1") {
    if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
    const db = env.STORE_DB;
    const statements = prefixes.map((prefix) =>
      db
        .prepare("SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?")
        .bind(prefix, `${prefix}\uffff`, limitPerPrefix),
    );
    const queryResults =
      statements.length === 1
        ? [await statements[0]!.all<{ key: string; value: string }>()]
        : typeof db.batch === "function"
          ? await db.batch<{ key: string; value: string }>(statements)
          : await Promise.all(
              statements.map((stmt) => stmt.all<{ key: string; value: string }>()),
            );
    const results: Array<{ key: string; text: string }> = [];
    for (const res of queryResults) {
      for (const r of res?.results ?? []) {
        results.push({ key: r.key, text: r.value });
      }
    }
    return results;
  }

  return [];
}

export interface D1RateLimitCheckEntry {
  key: string;
  limit: number;
  windowMs: number;
}

export interface D1RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

interface D1RateLimitCounterRow {
  window_start: number;
  count: number;
  prev_count: number;
}

const SLIDING_WINDOW_EPSILON = 1e-9;
const DEFAULT_RATE_LIMIT_CLEANUP_PROBABILITY = 0.02;
const DEFAULT_RATE_LIMIT_CLEANUP_BATCH_SIZE = 100;

const RATE_LIMIT_UPSERT_SQL = `
INSERT INTO rate_limit_counters (key, window_start, count, prev_count, expires_at)
VALUES (?, ?, 1, 0, ?)
ON CONFLICT(key) DO UPDATE SET
  prev_count = CASE
    WHEN rate_limit_counters.window_start >= ? THEN rate_limit_counters.prev_count
    WHEN rate_limit_counters.window_start = ? THEN rate_limit_counters.count
    ELSE 0
  END,
  count = CASE
    WHEN rate_limit_counters.window_start >= ? THEN rate_limit_counters.count + 1
    ELSE 1
  END,
  window_start = CASE
    WHEN rate_limit_counters.window_start >= ? THEN rate_limit_counters.window_start
    ELSE ?
  END,
  expires_at = MAX(rate_limit_counters.expires_at, ?)
WHERE (
  CASE
    WHEN rate_limit_counters.window_start >= ? THEN rate_limit_counters.count + rate_limit_counters.prev_count * ?
    WHEN rate_limit_counters.window_start = ? THEN rate_limit_counters.count * ?
    ELSE 0
  END
) + 1 <= ?
RETURNING window_start, count, prev_count
`.trim();

const RATE_LIMIT_ROLLBACK_SQL =
  "UPDATE rate_limit_counters SET count = MAX(0, count - 1) WHERE key = ? AND window_start = ?";

const RATE_LIMIT_PEEK_SQL =
  "SELECT window_start, count, prev_count FROM rate_limit_counters WHERE key = ?";

const RATE_LIMIT_CLEANUP_SQL = `
DELETE FROM rate_limit_counters
WHERE key IN (
  SELECT key FROM rate_limit_counters
  WHERE expires_at <= ?
  ORDER BY expires_at ASC
  LIMIT ?
)
`.trim();

function computeSlidingWindowParams(windowMs: number, now: number) {
  const safeWindowMs = Math.max(1, Math.floor(windowMs));
  const windowStart = Math.floor(now / safeWindowMs) * safeWindowMs;
  const prevWindowStart = windowStart - safeWindowMs;
  const elapsed = Math.max(0, now - windowStart);
  const prevWeight = Math.max(0, Math.min(1, (safeWindowMs - elapsed) / safeWindowMs));
  const expiresAt = windowStart + safeWindowMs * 2;
  const retryAfterSec = Math.max(1, Math.ceil((windowStart + safeWindowMs - now) / 1000));
  return { safeWindowMs, windowStart, prevWindowStart, prevWeight, expiresAt, retryAfterSec };
}

function buildRateLimitUpsertStatement(
  db: D1DatabaseLike,
  entry: D1RateLimitCheckEntry,
  now: number,
) {
  const params = computeSlidingWindowParams(entry.windowMs, now);
  const stmt = db
    .prepare(RATE_LIMIT_UPSERT_SQL)
    .bind(
      entry.key,
      params.windowStart,
      params.expiresAt,
      params.windowStart,
      params.prevWindowStart,
      params.windowStart,
      params.windowStart,
      params.windowStart,
      params.expiresAt,
      params.windowStart,
      params.prevWeight,
      params.prevWindowStart,
      params.prevWeight,
      entry.limit + SLIDING_WINDOW_EPSILON,
    );
  return { stmt, params };
}

function rowToRateLimitResult(
  row: D1RateLimitCounterRow | null | undefined,
  limit: number,
  prevWeight: number,
  retryAfterSec: number,
): D1RateLimitResult {
  if (!row) {
    return { allowed: false, retryAfterSec, remaining: 0 };
  }
  const weighted = Number(row.count) + Number(row.prev_count) * prevWeight;
  return {
    allowed: true,
    retryAfterSec: 0,
    remaining: Math.max(0, Math.floor(limit - weighted + SLIDING_WINDOW_EPSILON)),
  };
}

function getRequestWaitUntil(): ((promise: Promise<unknown>) => void) | null {
  const cfCtx = getCloudRequestContext() as {
    ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
  } | null;
  if (typeof cfCtx?.ctx?.waitUntil === "function") {
    return cfCtx.ctx.waitUntil.bind(cfCtx.ctx);
  }
  return null;
}

async function runD1RateLimitCleanup(
  db: D1DatabaseLike,
  now: number,
  batchSize: number,
): Promise<number> {
  const safeBatchSize = Math.max(1, Math.floor(batchSize));
  const res = await db.prepare(RATE_LIMIT_CLEANUP_SQL).bind(now, safeBatchSize).run();
  return res.meta?.changes ?? 0;
}

function maybeScheduleD1RateLimitCleanup(
  db: D1DatabaseLike,
  now: number,
  options?: { cleanupProbability?: number; cleanupBatchSize?: number },
): void {
  const probability = options?.cleanupProbability ?? DEFAULT_RATE_LIMIT_CLEANUP_PROBABILITY;
  if (probability <= 0) return;
  if (probability < 1 && Math.random() >= probability) return;
  const waitUntil = getRequestWaitUntil();
  if (!waitUntil) return;
  const batchSize = options?.cleanupBatchSize ?? DEFAULT_RATE_LIMIT_CLEANUP_BATCH_SIZE;
  waitUntil(
    runD1RateLimitCleanup(db, now, batchSize).catch((err) => {
      console.error("[cf-store] rate_limit_counters TTL cleanup failed:", err);
    }),
  );
}

export async function cfD1CleanupExpiredRateLimits(
  now = Date.now(),
  batchSize = DEFAULT_RATE_LIMIT_CLEANUP_BATCH_SIZE,
): Promise<number> {
  const env = getCfEnv();
  if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
  return runD1RateLimitCleanup(env.STORE_DB, now, batchSize);
}

export async function cfD1RateLimitCheck(
  key: string,
  limit: number,
  windowMs: number,
  options?: { now?: number; cleanupProbability?: number; cleanupBatchSize?: number },
): Promise<D1RateLimitResult> {
  const now = options?.now ?? Date.now();
  const params = computeSlidingWindowParams(windowMs, now);
  if (limit < 1) {
    return { allowed: false, retryAfterSec: params.retryAfterSec, remaining: 0 };
  }
  const env = getCfEnv();
  if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
  const { stmt } = buildRateLimitUpsertStatement(env.STORE_DB, { key, limit, windowMs }, now);
  const row = await stmt.first<D1RateLimitCounterRow>();
  maybeScheduleD1RateLimitCleanup(env.STORE_DB, now, options);
  return rowToRateLimitResult(row, limit, params.prevWeight, params.retryAfterSec);
}

export async function cfD1RateLimitCheckBatch(
  entries: D1RateLimitCheckEntry[],
  options?: { now?: number; cleanupProbability?: number; cleanupBatchSize?: number },
): Promise<D1RateLimitResult[]> {
  if (entries.length === 0) return [];
  if (entries.length === 1) {
    const entry = entries[0];
    return [await cfD1RateLimitCheck(entry.key, entry.limit, entry.windowMs, options)];
  }

  const now = options?.now ?? Date.now();
  const env = getCfEnv();
  if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
  const db = env.STORE_DB;

  const results: Array<D1RateLimitResult | null> = new Array(entries.length).fill(null);
  const prepared: Array<{
    index: number;
    entry: D1RateLimitCheckEntry;
    stmt: D1PreparedStatement;
    params: ReturnType<typeof computeSlidingWindowParams>;
  }> = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.limit < 1) {
      const params = computeSlidingWindowParams(entry.windowMs, now);
      results[i] = { allowed: false, retryAfterSec: params.retryAfterSec, remaining: 0 };
      continue;
    }
    const built = buildRateLimitUpsertStatement(db, entry, now);
    prepared.push({ index: i, entry, stmt: built.stmt, params: built.params });
  }

  const incremented: Array<{ key: string; windowStart: number }> = [];

  if (prepared.length > 0) {
    const statements = prepared.map((p) => p.stmt);
    const batchResults =
      typeof db.batch === "function"
        ? await db.batch<D1RateLimitCounterRow>(statements)
        : await Promise.all(
            statements.map(async (stmt) => {
              const res = await stmt.all<D1RateLimitCounterRow>();
              return { results: res.results ?? [], success: true };
            }),
          );

    for (let i = 0; i < prepared.length; i++) {
      const item = prepared[i];
      const row = batchResults[i]?.results?.[0] ?? null;
      const result = rowToRateLimitResult(
        row,
        item.entry.limit,
        item.params.prevWeight,
        item.params.retryAfterSec,
      );
      results[item.index] = result;
      if (result.allowed && row) {
        incremented.push({ key: item.entry.key, windowStart: Number(row.window_start) });
      }
    }
  }

  const finalResults = results.map(
    (r) => r ?? { allowed: false, retryAfterSec: 1, remaining: 0 },
  );

  // If any check in this multi-key batch was rejected, roll back increments on sibling keys
  // so rejected requests never over-count or prematurely exhaust other windows.
  const hasRejection = finalResults.some((r) => !r.allowed);
  if (hasRejection && incremented.length > 0) {
    const rollbackStmts = incremented.map((item) =>
      db.prepare(RATE_LIMIT_ROLLBACK_SQL).bind(item.key, item.windowStart),
    );
    const runRollback = async () => {
      if (typeof db.batch === "function") {
        await db.batch(rollbackStmts);
      } else {
        await Promise.all(rollbackStmts.map((s) => s.run()));
      }
    };
    const waitUntil = getRequestWaitUntil();
    if (waitUntil) {
      waitUntil(
        runRollback().catch((err) => {
          console.error("[cf-store] rate_limit_counters rollback failed:", err);
        }),
      );
    } else {
      await runRollback().catch((err) => {
        console.error("[cf-store] rate_limit_counters rollback failed:", err);
      });
    }
  }

  maybeScheduleD1RateLimitCleanup(db, now, options);
  return finalResults;
}

export async function cfD1RateLimitPeek(
  key: string,
  windowMs: number,
  now = Date.now(),
): Promise<number> {
  const env = getCfEnv();
  if (!env.STORE_DB) throw new Error("STORE_DB D1 绑定缺失");
  const row = await env.STORE_DB.prepare(RATE_LIMIT_PEEK_SQL)
    .bind(key)
    .first<D1RateLimitCounterRow>();
  if (!row) return 0;

  const { windowStart, prevWindowStart, prevWeight } = computeSlidingWindowParams(windowMs, now);
  const rowWindowStart = Number(row.window_start);
  let weighted = 0;
  if (rowWindowStart >= windowStart) {
    weighted = Number(row.count) + Number(row.prev_count) * prevWeight;
  } else if (rowWindowStart === prevWindowStart) {
    weighted = Number(row.count) * prevWeight;
  }
  return Math.max(0, Math.ceil(weighted - SLIDING_WINDOW_EPSILON));
}
