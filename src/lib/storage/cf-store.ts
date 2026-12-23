import { getCloudflareContext } from "@opennextjs/cloudflare";

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
  batch?<T = Record<string, unknown>>(
    statements: D1PreparedStatement[],
  ): Promise<Array<{ success: boolean; results?: T[]; meta?: { changes?: number } }>>;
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
    for (let i = 0; i < uniqueKeys.length; i += D1_IN_CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + D1_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const res = await db
        .prepare(`SELECT key, value, etag FROM kv_blobs WHERE key IN (${placeholders})`)
        .bind(...chunk)
        .all<{ key: string; value: string; etag: string }>();
      for (const row of res.results ?? []) {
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

  return [];
}
