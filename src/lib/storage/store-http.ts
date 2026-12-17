import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import {
  getStoreSnapshot,
  getStoreSnapshotForDb,
  type OfferHuntDatabase,
  type StoreSnapshot,
} from "./db.ts";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

type StoreEncoding = "br" | "gzip";
type EncodingCache = Partial<Record<StoreEncoding, Promise<Buffer>>>;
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
}

interface StoreHttpCacheState {
  encodings: WeakMap<StoreSnapshot, EncodingCache>;
}

function getStoreHttpCache(): StoreHttpCacheState {
  const holder = globalThis as typeof globalThis & { __offerhuntStoreHttpCache?: StoreHttpCacheState };
  return (holder.__offerhuntStoreHttpCache ??= { encodings: new WeakMap() });
}

function readHeader(headers: HeaderSource | undefined, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  const value = (headers as Record<string, string | string[] | undefined>)[name.toLowerCase()];
  return Array.isArray(value) ? value.join(",") : (value ?? null);
}

function encodedBody(snapshot: StoreSnapshot, encoding: StoreEncoding): Promise<Buffer> {
  const cache = getStoreHttpCache();
  let entry = cache.encodings.get(snapshot);
  if (!entry) {
    entry = {};
    cache.encodings.set(snapshot, entry);
  }
  if (entry[encoding]) return entry[encoding]!;
  const promise =
    encoding === "br"
      ? brotliAsync(snapshot.body, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: snapshot.body.length,
          },
        })
      : gzipAsync(snapshot.body, { level: 6 });
  const safe = promise.catch((err) => {
    delete entry![encoding];
    throw err;
  });
  entry[encoding] = safe;
  return safe;
}

function chooseEncoding(header: string | null, bytes: Buffer): StoreEncoding | null {
  if (!header || bytes.length < 1024) return null;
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
  const quality = (name: StoreEncoding) => weights.get(name) ?? weights.get("*") ?? 0;
  const br = quality("br");
  const gz = quality("gzip");
  if (br <= 0 && gz <= 0) return null;
  return br >= gz ? "br" : "gzip";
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
  const headers: Record<string, string> = {
    ETag: snapshot.etag,
    "Cache-Control":
      options.cacheControl ?? (options.request ? "private, no-cache" : "private, no-store"),
    Vary: "Accept-Encoding",
  };
  const method = options.request?.method?.toUpperCase() ?? "GET";
  const conditional =
    Boolean(options.request) &&
    (method === "GET" || method === "HEAD") &&
    etagMatches(readHeader(options.request?.headers, "if-none-match"), snapshot.etag);

  if (conditional) return { status: 304, headers, body: null };

  let body = snapshot.body;
  if (options.allowCompression) {
    const encoding = chooseEncoding(
      readHeader(options.request?.headers, "accept-encoding"),
      snapshot.body,
    );
    if (encoding) {
      body = await encodedBody(snapshot, encoding);
      headers["Content-Encoding"] = encoding;
    }
  }
  headers["Content-Type"] = "application/json; charset=utf-8";
  headers["Content-Length"] = String(body.byteLength);
  return { status: 200, headers, body };
}

// App Router transport strips Content-Encoding and Content-Length from streamed
// Web Responses. Return raw bytes here and let Next's transport handle compression.
export async function storeResponse(
  options: Omit<StorePayloadOptions, "allowCompression"> = {},
): Promise<Response> {
  const payload = await getStorePayload({ ...options, allowCompression: false });
  const body = payload.body ? (payload.body as unknown as BodyInit) : null;
  return new Response(body, { status: payload.status, headers: payload.headers });
}
