import { createHash } from "node:crypto";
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

interface R2BucketLike {
  get(key: string): Promise<{ text(): Promise<string>; httpEtag?: string; etag?: string } | null>;
  head(key: string): Promise<{ httpEtag?: string; etag?: string } | null>;
  put(
    key: string,
    value: string,
    options?: {
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
      httpMetadata?: { contentType?: string };
    },
  ): Promise<{ httpEtag?: string; etag?: string } | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{ objects: Array<{ key: string }> }>;
}

interface CfEnvBindings {
  STORE_DB?: D1DatabaseLike;
  STORE_BUCKET?: R2BucketLike;
  OFFERHUNT_STORAGE?: string;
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

function computeEtag(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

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
    if (!obj) return null;
    const text = await obj.text();
    return { text, etag: obj.httpEtag ?? obj.etag ?? computeEtag(text) };
  }

  return null;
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
  const nextEtag = computeEtag(value);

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
        if (!obj) continue;
        const text = await obj.text();
        results[idx] = { key, text };
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results.filter((item): item is { key: string; text: string } => item !== null);
  }

  return [];
}
