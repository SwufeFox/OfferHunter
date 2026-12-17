import {
  getStoreSnapshot,
  getStoreSnapshotForDb,
  STORE_CACHE_TAG,
  usesR2Storage,
  type OfferHuntDatabase,
  type StoreSnapshot,
} from "./db.ts";

type HeaderSource = { get(name: string): string | null } | Record<string, string | string[] | undefined>;

export interface StorePayloadRequest {
  method?: string;
  headers: HeaderSource;
}

export interface StorePayload {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
}

export interface StorePayloadOptions {
  request?: StorePayloadRequest;
  db?: OfferHuntDatabase;
  cacheControl?: string;
  allowCompression?: boolean;
  edgeCache?: boolean;
}

interface StoreHttpCacheState {
  gzip: WeakMap<StoreSnapshot, Promise<Buffer>>;
}

function getStoreHttpCache(): StoreHttpCacheState {
  const holder = globalThis as typeof globalThis & { __offerhuntStoreHttpCache?: StoreHttpCacheState };
  return (holder.__offerhuntStoreHttpCache ??= { gzip: new WeakMap() });
}

function readHeader(headers: HeaderSource | undefined, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  const value = (headers as Record<string, string | string[] | undefined>)[name.toLowerCase()];
  return Array.isArray(value) ? value.join(",") : (value ?? null);
}

async function compressGzip(body: Buffer): Promise<Buffer> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      controller.close();
    },
  });
  const compressed = source.pipeThrough(
    new CompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  return Buffer.from(await new Response(compressed).arrayBuffer());
}

function encodedGzip(snapshot: StoreSnapshot): Promise<Buffer> {
  const cache = getStoreHttpCache();
  const existing = cache.gzip.get(snapshot);
  if (existing) return existing;
  const pending = compressGzip(snapshot.body).catch((err) => {
    cache.gzip.delete(snapshot);
    throw err;
  });
  cache.gzip.set(snapshot, pending);
  return pending;
}

function acceptsGzip(header: string | null, bytes: Buffer): boolean {
  if (!header || bytes.length < 1024) return false;
  const weights = new Map<string, number>();
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName.trim();
    let quality = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key === "q") {
        const parsed = Number.parseFloat(value);
        quality = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    weights.set(name, quality);
  }
  return (weights.get("gzip") ?? weights.get("*") ?? 0) > 0;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const normalize = (value: string) => value.trim().replace(/^W\//, "");
  const target = normalize(etag);
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || normalize(value) === target;
  });
}

export async function getStorePayload(options: StorePayloadOptions = {}): Promise<StorePayload> {
  const snapshot = options.db
    ? (getStoreSnapshotForDb(options.db) ?? (await getStoreSnapshot()))
    : await getStoreSnapshot();
  const headers: Record<string, string> = { ETag: snapshot.etag };
  if (options.edgeCache && usesR2Storage()) {
    headers["Cache-Control"] = "public, max-age=0, must-revalidate";
    headers["Cloudflare-CDN-Cache-Control"] = "public, max-age=3600, stale-if-error=0";
    headers["Cache-Tag"] = STORE_CACHE_TAG;
  } else {
    headers["Cache-Control"] =
      options.cacheControl ?? (options.request ? "private, no-cache" : "private, no-store");
  }
  if (options.allowCompression) headers.Vary = "Accept-Encoding";
  const method = options.request?.method?.toUpperCase() ?? "GET";
  const conditional =
    Boolean(options.request) &&
    (method === "GET" || method === "HEAD") &&
    etagMatches(readHeader(options.request?.headers, "if-none-match"), snapshot.etag);

  if (conditional) return { status: 304, headers, body: null };

  let body = snapshot.body;
  if (options.allowCompression) {
    const header = readHeader(options.request?.headers, "accept-encoding");
    if (acceptsGzip(header, snapshot.body)) {
      body = await encodedGzip(snapshot);
      headers["Content-Encoding"] = "gzip";
    }
  }
  headers["Content-Type"] = "application/json; charset=utf-8";
  headers["Content-Length"] = String(body.byteLength);
  return { status: 200, headers, body };
}

// App Router transport strips Content-Encoding and Content-Length from streamed
// Web Responses. Return raw bytes here and let the transport handle compression.
export async function storeResponse(
  options: Omit<StorePayloadOptions, "allowCompression"> = {},
): Promise<Response> {
  const payload = await getStorePayload({ ...options, allowCompression: false });
  const body = payload.body ? (payload.body as unknown as BodyInit) : null;
  return new Response(body, { status: payload.status, headers: payload.headers });
}
