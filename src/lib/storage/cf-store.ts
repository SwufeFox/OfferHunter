import { getCloudflareContext } from "@opennextjs/cloudflare";

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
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

async function fetchR2ValuesBounded(
  bucket: R2BucketLike,
  keys: string[],
): Promise<Array<{ key: string; text: string }>> {
  if (keys.length === 0) return [];

  const results: Array<{ key: string; text: string } | null> = new Array(keys.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(R2_LIST_VALUES_CONCURRENCY, keys.length);

  async function worker(): Promise<void> {
    while (nextIndex < keys.length) {
      const idx = nextIndex++;
      const key = keys[idx];
      const obj = await bucket.get(key);
      if (!obj || !("text" in obj) || typeof obj.text !== "function") continue;
      const text = await obj.text();
      results[idx] = { key, text };
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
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
    const results: Array<{ key: string; text: string }> = [];
    for (const prefix of prefixes) {
      const items = await cfStoreListValues(prefix, limitPerPrefix);
      for (const item of items) {
        results.push(item);
      }
    }
    return results;
  }

  return [];
}
