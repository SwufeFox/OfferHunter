import type { lookup as lookupFn } from "node:dns/promises";
import type { IncomingMessage, request as httpRequestFn } from "node:http";
import type { request as httpsRequestFn } from "node:https";
import type { Readable } from "node:stream";
import type {
  createBrotliDecompress as createBrotliDecompressFn,
  createGunzip as createGunzipFn,
  createInflate as createInflateFn,
} from "node:zlib";
import ipaddr from "ipaddr.js";

export type SafeUrlErrorCode =
  | "INVALID_URL"
  | "DISALLOWED_PROTOCOL"
  | "CREDENTIALS_NOT_ALLOWED"
  | "PORT_NOT_ALLOWED"
  | "PRIVATE_HOST"
  | "DNS_LOOKUP_FAILED"
  | "TOO_MANY_REDIRECTS"
  | "INVALID_REDIRECT"
  | "RESPONSE_TOO_LARGE"
  | "TIMEOUT"
  | "NETWORK_ERROR";

export class SafeUrlError extends Error {
  readonly code: SafeUrlErrorCode;

  constructor(code: SafeUrlErrorCode, message: string) {
    super(message);
    this.name = "SafeUrlError";
    this.code = code;
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; order: "ipv4first" },
) => Promise<ResolvedAddress[]>;

export interface SafeUrlOptions {
  allowedProtocols?: readonly ("https:" | "http:")[];
  allowNonStandardPorts?: boolean;
  dnsLookup?: DnsLookupFn;
  skipDnsLookup?: boolean;
}

export interface ValidatedSafeUrl {
  url: URL;
  hostname: string;
  addresses: ResolvedAddress[];
}

export interface SafeFetchOptions extends SafeUrlOptions {
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  truncateBody?: boolean;
  signal?: AbortSignal;
  /** Optional already-validated URL for hop 0 to avoid duplicate DNS lookups. Redirect hops always re-validate. */
  prevalidatedUrl?: ValidatedSafeUrl;
  /** @internal Test hook to exercise the Cloudflare Workers fetch path in Node.js. */
  _forceWorkersFetch?: boolean;
  /** @internal Test hook to intercept Node http/https request creation. */
  _requestFactory?: (isHttps: boolean) => typeof httpRequestFn;
}

export interface SafeFetchResponse {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Headers;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  arrayBuffer(): Promise<ArrayBuffer>;
  cancel(): Promise<void>;
}

const DEFAULT_ALLOWED_PROTOCOLS: readonly ("https:" | "http:")[] = ["https:"];
const DEFAULT_TIMEOUT_MS = 6500;
const DEFAULT_MAX_REDIRECTS = 3;
const HARD_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 1_048_576; // 1 MiB
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isCloudflareWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

function getNodeRequire(): NodeRequire {
  const builtinModule = (
    process as unknown as {
      getBuiltinModule?: (id: string) => { createRequire(filename: string): NodeRequire };
    }
  ).getBuiltinModule?.("module");
  if (!builtinModule) {
    throw new SafeUrlError("NETWORK_ERROR", "当前运行环境不支持安全网络请求。");
  }
  return builtinModule.createRequire(`${process.cwd()}/package.json`);
}

let cachedNodeModules: {
  lookup: typeof lookupFn;
  httpRequest: typeof httpRequestFn;
  httpsRequest: typeof httpsRequestFn;
  createGunzip: typeof createGunzipFn;
  createInflate: typeof createInflateFn;
  createBrotliDecompress: typeof createBrotliDecompressFn;
} | null = null;

function loadNodeModules() {
  if (cachedNodeModules) return cachedNodeModules;
  const load = getNodeRequire();
  const dns = load("node:dns/promises") as { lookup: typeof lookupFn };
  const http = load("node:http") as { request: typeof httpRequestFn };
  const https = load("node:https") as { request: typeof httpsRequestFn };
  const zlib = load("node:zlib") as {
    createGunzip: typeof createGunzipFn;
    createInflate: typeof createInflateFn;
    createBrotliDecompress: typeof createBrotliDecompressFn;
  };
  cachedNodeModules = {
    lookup: dns.lookup,
    httpRequest: http.request,
    httpsRequest: https.request,
    createGunzip: zlib.createGunzip,
    createInflate: zlib.createInflate,
    createBrotliDecompress: zlib.createBrotliDecompress,
  };
  return cachedNodeModules;
}

export function stripIpv6Brackets(hostname: string): string {
  return hostname.trim().replace(/^\[|\]$/g, "");
}

export function isUnicastIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip);
  if (!ipaddr.isValid(clean)) return false;
  try {
    return ipaddr.process(clean).range() === "unicast";
  } catch {
    return false;
  }
}

export function isBlockedHostname(hostname: string): boolean {
  const clean = stripIpv6Brackets(hostname).toLowerCase().replace(/\.+$/, "");
  if (!clean) return true;
  if (/[\s%]/.test(clean)) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".arpa")
  ) {
    return true;
  }
  return false;
}

export async function validateSafeUrl(
  rawUrl: string,
  options: SafeUrlOptions = {},
): Promise<ValidatedSafeUrl> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SafeUrlError("INVALID_URL", "请输入有效的公开网址。");
  }

  const allowedProtocols = options.allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS;
  if (!allowedProtocols.includes(parsed.protocol as "https:" | "http:")) {
    const msg = allowedProtocols.includes("http:")
      ? "仅支持 HTTP/HTTPS 公开链接。"
      : "请输入公开的 HTTPS 官网地址。";
    throw new SafeUrlError("DISALLOWED_PROTOCOL", msg);
  }

  if (parsed.username || parsed.password) {
    throw new SafeUrlError("CREDENTIALS_NOT_ALLOWED", "出于安全限制，链接中不能包含认证信息。");
  }

  if (!options.allowNonStandardPorts && parsed.port) {
    throw new SafeUrlError("PORT_NOT_ALLOWED", "出于安全限制，不支持访问非标准端口。");
  }

  const host = stripIpv6Brackets(parsed.hostname).toLowerCase();
  if (isBlockedHostname(host)) {
    throw new SafeUrlError("PRIVATE_HOST", "出于安全限制，不允许访问内网或本机地址。");
  }

  if (ipaddr.isValid(host)) {
    if (!isUnicastIp(host)) {
      throw new SafeUrlError("PRIVATE_HOST", "出于安全限制，不允许访问内网或本机地址。");
    }
    const family: 4 | 6 = ipaddr.IPv6.isValid(host) ? 6 : 4;
    return {
      url: parsed,
      hostname: host,
      addresses: [{ address: host, family }],
    };
  }

  if (options.skipDnsLookup || isCloudflareWorkersRuntime()) {
    return {
      url: parsed,
      hostname: host,
      addresses: [],
    };
  }

  const lookupFnToUse: DnsLookupFn =
    options.dnsLookup ??
    (async (hostname, opts) => {
      const { lookup } = loadNodeModules();
      const results = await lookup(hostname, opts);
      return results.map((entry) => ({
        address: entry.address,
        family: entry.family === 6 ? 6 : 4,
      }));
    });

  let resolved: ResolvedAddress[];
  try {
    resolved = await lookupFnToUse(host, { all: true, order: "ipv4first" });
  } catch {
    throw new SafeUrlError("DNS_LOOKUP_FAILED", "无法解析目标域名，请检查网址是否正确。");
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new SafeUrlError("DNS_LOOKUP_FAILED", "无法解析目标域名，请检查网址是否正确。");
  }

  for (const entry of resolved) {
    if (!isUnicastIp(entry.address)) {
      throw new SafeUrlError("PRIVATE_HOST", "出于安全限制，不允许访问内网或本机地址。");
    }
  }

  return {
    url: parsed,
    hostname: host,
    addresses: resolved,
  };
}

function createAbortScope(timeoutMs: number, externalSignal?: AbortSignal) {
  const controller = new AbortController();
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new SafeUrlError("TIMEOUT", "请求已取消。"));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new SafeUrlError("TIMEOUT", "请求目标网页超时。"));
  }, timeoutMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  };
  return { signal: controller.signal, cleanup };
}

function incomingHeadersToHeaders(rawHeaders: IncomingMessage["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function readNodeStreamWithLimit(
  stream: Readable,
  maxBytes: number,
  truncateBody: boolean,
  signal: AbortSignal,
  onDone: () => void,
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (err?: Error, data?: Uint8Array) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      onDone();
      if (err) {
        stream.destroy();
        reject(err);
      } else {
        resolve(data ?? new Uint8Array());
      }
    };

    const onAbort = () => {
      const reason = signal.reason;
      finish(
        reason instanceof SafeUrlError
          ? reason
          : new SafeUrlError("TIMEOUT", "请求目标网页超时。"),
      );
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buf.length > maxBytes) {
        if (truncateBody) {
          const remaining = Math.max(0, maxBytes - total);
          if (remaining > 0) chunks.push(buf.subarray(0, remaining));
          const merged = Buffer.concat(chunks);
          stream.destroy();
          finish(undefined, new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
        } else {
          finish(new SafeUrlError("RESPONSE_TOO_LARGE", "目标网页内容过大，已停止读取。"));
        }
        return;
      }
      chunks.push(buf);
      total += buf.length;
    });

    stream.on("end", () => {
      const merged = Buffer.concat(chunks);
      finish(undefined, new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
    });

    stream.on("error", () => {
      finish(new SafeUrlError("NETWORK_ERROR", "读取目标网页失败，请稍后重试。"));
    });
  });
}

async function readWebResponseWithLimit(
  res: Response,
  maxBytes: number,
  truncateBody: boolean,
  onDone: () => void,
): Promise<Uint8Array> {
  try {
    if (!res.body) return new Uint8Array();
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        if (truncateBody) {
          const remaining = Math.max(0, maxBytes - total);
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          await reader.cancel().catch(() => undefined);
          break;
        }
        await reader.cancel().catch(() => undefined);
        throw new SafeUrlError("RESPONSE_TOO_LARGE", "目标网页内容过大，已停止读取。");
      }
      chunks.push(value);
      total += value.byteLength;
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch (err) {
    if (err instanceof SafeUrlError) throw err;
    throw new SafeUrlError("NETWORK_ERROR", "读取目标网页失败，请稍后重试。");
  } finally {
    onDone();
  }
}

function buildSafeFetchResponse(params: {
  url: string;
  status: number;
  statusText: string;
  headers: Headers;
  readBytes: () => Promise<Uint8Array>;
  cancelBody: () => Promise<void>;
}): SafeFetchResponse {
  let bytesPromise: Promise<Uint8Array> | null = null;
  const loadBytes = () => {
    if (!bytesPromise) {
      bytesPromise = params.readBytes();
    }
    return bytesPromise;
  };
  return {
    url: params.url,
    status: params.status,
    statusText: params.statusText,
    ok: params.status >= 200 && params.status < 300,
    headers: params.headers,
    async text() {
      const bytes = await loadBytes();
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    },
    async json<T = unknown>() {
      const text = await this.text();
      return JSON.parse(text) as T;
    },
    async arrayBuffer() {
      const bytes = await loadBytes();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    },
    async cancel() {
      await params.cancelBody();
    },
  };
}

function performNodePinnedRequest(
  validated: ValidatedSafeUrl,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  signal: AbortSignal,
  requestFactory?: (isHttps: boolean) => typeof httpRequestFn,
): Promise<IncomingMessage> {
  const pinned = validated.addresses[0];
  if (!pinned) {
    return Promise.reject(new SafeUrlError("DNS_LOOKUP_FAILED", "无法解析目标域名，请检查网址是否正确。"));
  }

  const isHttps = validated.url.protocol === "https:";
  const requestFn = requestFactory
    ? requestFactory(isHttps)
    : isHttps
      ? loadNodeModules().httpsRequest
      : loadNodeModules().httpRequest;

  const pinnedLookup = (
    _hostname: string,
    lookupOpts:
      | { all?: boolean }
      | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
    cb?: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ) => {
    const wantsAll = typeof lookupOpts === "object" && Boolean(lookupOpts?.all);
    if (wantsAll && cb) {
      cb(null, [{ address: pinned.address, family: pinned.family }]);
    } else if (typeof lookupOpts === "function") {
      lookupOpts(null, pinned.address, pinned.family);
    } else if (cb) {
      cb(null, pinned.address, pinned.family);
    }
  };

  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = requestFn(
      validated.url,
      {
        method,
        headers: {
          "Accept-Encoding": "gzip, deflate, br",
          ...headers,
        },
        signal,
        lookup: pinnedLookup as never,
        ...(isHttps && !ipaddr.isValid(validated.hostname)
          ? { servername: validated.hostname }
          : {}),
      },
      (res) => {
        resolve(res);
      },
    );

    req.on("error", () => {
      if (signal.aborted) {
        const reason = signal.reason;
        reject(
          reason instanceof SafeUrlError
            ? reason
            : new SafeUrlError("TIMEOUT", "请求目标网页超时。"),
        );
      } else {
        reject(new SafeUrlError("NETWORK_ERROR", "无法连接目标网页，请检查网址是否公开可访问。"));
      }
    });

    req.end();
  });
}

function canReusePrevalidatedUrl(
  currentUrl: string,
  prevalidated: ValidatedSafeUrl,
  options: SafeFetchOptions,
  useWorkersPath: boolean,
): boolean {
  let parsedCurrent: URL;
  try {
    parsedCurrent = new URL(currentUrl.trim());
  } catch {
    return false;
  }
  if (parsedCurrent.href !== prevalidated.url.href) return false;

  const allowedProtocols = options.allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS;
  if (!allowedProtocols.includes(prevalidated.url.protocol as "https:" | "http:")) {
    return false;
  }
  if (prevalidated.url.username || prevalidated.url.password) {
    return false;
  }
  if (!options.allowNonStandardPorts && prevalidated.url.port) {
    return false;
  }
  const host = stripIpv6Brackets(prevalidated.hostname).toLowerCase();
  if (isBlockedHostname(host)) {
    return false;
  }
  if (ipaddr.isValid(host) && !isUnicastIp(host)) {
    return false;
  }
  if (!useWorkersPath && !options.skipDnsLookup && prevalidated.addresses.length === 0) {
    return false;
  }
  for (const entry of prevalidated.addresses) {
    if (!isUnicastIp(entry.address)) {
      return false;
    }
  }
  return true;
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = Math.min(
    Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECTS),
    HARD_MAX_REDIRECTS,
  );
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const truncateBody = Boolean(options.truncateBody);
  const useWorkersPath = Boolean(options._forceWorkersFetch) || isCloudflareWorkersRuntime();

  const { signal, cleanup } = createAbortScope(timeoutMs, options.signal);
  let currentUrl = rawUrl;
  let currentMethod: "GET" | "HEAD" = options.method ?? "GET";

  try {
    for (let hop = 0; ; hop++) {
      if (signal.aborted) {
        const reason = signal.reason;
        throw reason instanceof SafeUrlError
          ? reason
          : new SafeUrlError("TIMEOUT", "请求已取消。");
      }

      const validated =
        hop === 0 &&
        options.prevalidatedUrl &&
        canReusePrevalidatedUrl(currentUrl, options.prevalidatedUrl, options, useWorkersPath)
          ? options.prevalidatedUrl
          : await validateSafeUrl(currentUrl, options);

      if (useWorkersPath) {
        let res: Response;
        try {
          res = await fetch(validated.url.href, {
            method: currentMethod,
            headers: options.headers,
            redirect: "manual",
            signal,
          });
        } catch {
          if (signal.aborted) {
            const reason = signal.reason;
            throw reason instanceof SafeUrlError
              ? reason
              : new SafeUrlError("TIMEOUT", "请求目标网页超时。");
          }
          throw new SafeUrlError("NETWORK_ERROR", "无法连接目标网页，请检查网址是否公开可访问。");
        }

        if (REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers.get("location");
          void res.body?.cancel().catch(() => undefined);
          if (!location) {
            cleanup();
            return buildSafeFetchResponse({
              url: validated.url.href,
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
              readBytes: async () => new Uint8Array(),
              cancelBody: async () => undefined,
            });
          }
          if (hop >= maxRedirects) {
            throw new SafeUrlError("TOO_MANY_REDIRECTS", "网页重定向次数过多，已停止访问。");
          }
          try {
            currentUrl = new URL(location, validated.url).href;
          } catch {
            throw new SafeUrlError("INVALID_REDIRECT", "目标网页返回了无效的重定向地址。");
          }
          if (res.status === 303 && currentMethod !== "HEAD") {
            currentMethod = "GET";
          }
          continue;
        }

        const contentLengthHeader = res.headers.get("content-length");
        if (!truncateBody && contentLengthHeader) {
          const declaredSize = Number(contentLengthHeader);
          if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
            void res.body?.cancel().catch(() => undefined);
            throw new SafeUrlError("RESPONSE_TOO_LARGE", "目标网页内容过大，已停止读取。");
          }
        }

        if (currentMethod === "HEAD") {
          void res.body?.cancel().catch(() => undefined);
          cleanup();
          return buildSafeFetchResponse({
            url: validated.url.href,
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
            readBytes: async () => new Uint8Array(),
            cancelBody: async () => undefined,
          });
        }

        return buildSafeFetchResponse({
          url: validated.url.href,
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
          readBytes: () => readWebResponseWithLimit(res, maxBytes, truncateBody, cleanup),
          cancelBody: async () => {
            await res.body?.cancel().catch(() => undefined);
            cleanup();
          },
        });
      }

      // Node.js DNS-pinned request path
      const res = await performNodePinnedRequest(
        validated,
        currentMethod,
        options.headers ?? {},
        signal,
        options._requestFactory,
      );
      const status = res.statusCode ?? 0;
      const statusText = res.statusMessage ?? "";
      const headers = incomingHeadersToHeaders(res.headers);

      if (REDIRECT_STATUSES.has(status)) {
        const location = headers.get("location");
        res.resume();
        res.destroy();
        if (!location) {
          cleanup();
          return buildSafeFetchResponse({
            url: validated.url.href,
            status,
            statusText,
            headers,
            readBytes: async () => new Uint8Array(),
            cancelBody: async () => undefined,
          });
        }
        if (hop >= maxRedirects) {
          throw new SafeUrlError("TOO_MANY_REDIRECTS", "网页重定向次数过多，已停止访问。");
        }
        try {
          currentUrl = new URL(location, validated.url).href;
        } catch {
          throw new SafeUrlError("INVALID_REDIRECT", "目标网页返回了无效的重定向地址。");
        }
        if (status === 303 && currentMethod !== "HEAD") {
          currentMethod = "GET";
        }
        continue;
      }

      const contentLengthHeader = headers.get("content-length");
      if (!truncateBody && contentLengthHeader) {
        const declaredSize = Number(contentLengthHeader);
        if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
          res.resume();
          res.destroy();
          throw new SafeUrlError("RESPONSE_TOO_LARGE", "目标网页内容过大，已停止读取。");
        }
      }

      if (currentMethod === "HEAD") {
        res.resume();
        res.destroy();
        cleanup();
        return buildSafeFetchResponse({
          url: validated.url.href,
          status,
          statusText,
          headers,
          readBytes: async () => new Uint8Array(),
          cancelBody: async () => undefined,
        });
      }

      const encoding = (headers.get("content-encoding") ?? "").toLowerCase().trim();
      const getDecodedStream = (): Readable => {
        const { createGunzip, createInflate, createBrotliDecompress } = loadNodeModules();
        if (encoding === "gzip" || encoding === "x-gzip") {
          return res.pipe(createGunzip());
        }
        if (encoding === "deflate") {
          return res.pipe(createInflate());
        }
        if (encoding === "br") {
          return res.pipe(createBrotliDecompress());
        }
        return res;
      };

      return buildSafeFetchResponse({
        url: validated.url.href,
        status,
        statusText,
        headers,
        readBytes: () => {
          const decoded = getDecodedStream();
          if (decoded !== res) {
            res.on("error", () => decoded.destroy());
          }
          return readNodeStreamWithLimit(decoded, maxBytes, truncateBody, signal, () => {
            if (decoded !== res) res.destroy();
            cleanup();
          });
        },
        cancelBody: async () => {
          res.resume();
          res.destroy();
          cleanup();
        },
      });
    }
  } catch (err) {
    cleanup();
    throw err;
  }
}
