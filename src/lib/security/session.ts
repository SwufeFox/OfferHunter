import { randomBytes } from "node:crypto";
import ipaddr from "ipaddr.js";
import { safeEqual, signCookieToken, verifyCookieToken } from "./signing-secret";

export const WORKSPACE_COOKIE_NAME = "oh_wid";
export const INTERNAL_PEER_IP_HEADER = "x-offerhunt-peer-ip";
export const INTERNAL_PEER_TOKEN_HEADER = "x-offerhunt-peer-token";
const WORKSPACE_ID_RE = /^[a-z0-9]{16,64}$/;
export const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 90; // 90 days

export type HeaderLike =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

export interface WorkspaceSession {
  workspaceId: string;
  isNew: boolean;
}

export function signWorkspaceToken(workspaceId: string, nowMs = Date.now()): string {
  return signCookieToken(workspaceId, "oh_wid", COOKIE_MAX_AGE_SECONDS, nowMs);
}

export function verifySignedWorkspaceToken(
  token: string | undefined,
  nowMs = Date.now(),
): string | null {
  const payload = verifyCookieToken(token, "oh_wid", nowMs);
  return payload && isValidWorkspaceId(payload) ? payload : null;
}

export function readHeaderValue(headers: HeaderLike | undefined, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const value = record[name.toLowerCase()] ?? record[name];
  return Array.isArray(value) ? value.join("; ") : (value ?? null);
}

export function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function isValidWorkspaceId(value: string | undefined): value is string {
  return typeof value === "string" && WORKSPACE_ID_RE.test(value);
}

export function resolveWorkspaceSession(headers: HeaderLike | undefined): WorkspaceSession {
  const cookies = parseCookieHeader(readHeaderValue(headers, "cookie"));
  const verified = verifySignedWorkspaceToken(cookies[WORKSPACE_COOKIE_NAME]);
  if (verified) {
    return { workspaceId: verified, isNew: false };
  }
  return {
    workspaceId: randomBytes(16).toString("hex"),
    isNew: true,
  };
}

function extractTrustedForwardedProto(headers: HeaderLike | undefined): string | null {
  const forwardedProto = readHeaderValue(headers, "x-forwarded-proto");
  if (!forwardedProto) return null;

  const protos = forwardedProto
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (protos.length === 0) return null;

  if (isCloudflareWorkersRuntime()) {
    return protos[protos.length - 1] ?? null;
  }

  const proxyConfig = parseTrustedProxyConfig();
  if (proxyConfig.mode === "none") {
    return null;
  }

  if (proxyConfig.mode === "hops") {
    const idx = Math.max(0, protos.length - proxyConfig.hops);
    return protos[idx] ?? null;
  }

  const peerIp = readVerifiedPeerIp(headers);
  if (!peerIp || !matchesTrustedCidrs(peerIp, proxyConfig.matchers)) {
    return null;
  }

  return protos[protos.length - 1] ?? null;
}

export function isSecureRequest(headers: HeaderLike | undefined): boolean {
  const proto = extractTrustedForwardedProto(headers);
  if (proto) {
    return proto === "https";
  }
  return process.env.NODE_ENV === "production";
}

export function buildCookieString(
  name: string,
  value: string,
  options: { maxAge?: number; secure?: boolean; httpOnly?: boolean } = {},
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax"];
  if (options.httpOnly !== false) parts.push("HttpOnly");
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildWorkspaceCookieHeader(
  session: WorkspaceSession,
  headers?: HeaderLike,
): string | null {
  if (!session.isNew) return null;
  return buildCookieString(WORKSPACE_COOKIE_NAME, signWorkspaceToken(session.workspaceId), {
    maxAge: COOKIE_MAX_AGE_SECONDS,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function appendSetCookie(headers: Headers, cookie: string | null): void {
  if (cookie) headers.append("Set-Cookie", cookie);
}

export function isCloudflareWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  if (!ipaddr.isValid(candidate)) return null;
  try {
    return ipaddr.process(candidate).toString();
  } catch {
    return null;
  }
}

function readVerifiedPeerIp(headers: HeaderLike | undefined): string | null {
  const expectedToken = process.env.__OFFERHUNT_PEER_IP_SECRET?.trim();
  if (!expectedToken) return null;
  const providedToken = readHeaderValue(headers, INTERNAL_PEER_TOKEN_HEADER)?.trim();
  if (!providedToken || !safeEqual(providedToken, expectedToken)) return null;
  return normalizeIp(readHeaderValue(headers, INTERNAL_PEER_IP_HEADER));
}

type TrustedProxyConfig =
  | { mode: "none" }
  | { mode: "hops"; hops: number }
  | { mode: "cidrs"; matchers: Array<{ addr: ipaddr.IPv4 | ipaddr.IPv6; prefix: number }> };

function parseTrustedProxyConfig(): TrustedProxyConfig {
  const raw = process.env.OFFERHUNT_TRUST_PROXY?.trim();
  if (!raw) return { mode: "none" };
  const lower = raw.toLowerCase();
  if (lower === "0" || lower === "false" || lower === "no" || lower === "off") {
    return { mode: "none" };
  }
  if (lower === "true" || lower === "yes" || lower === "on") {
    return { mode: "hops", hops: 1 };
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number.parseInt(raw, 10);
    return hops > 0 ? { mode: "hops", hops } : { mode: "none" };
  }
  const matchers: Array<{ addr: ipaddr.IPv4 | ipaddr.IPv6; prefix: number }> = [];
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    try {
      if (token.includes("/")) {
        const [addr, prefix] = ipaddr.parseCIDR(token);
        matchers.push({ addr, prefix });
      } else if (ipaddr.isValid(token)) {
        const addr = ipaddr.process(token);
        matchers.push({ addr, prefix: addr.kind() === "ipv4" ? 32 : 128 });
      }
    } catch {
      // Ignore malformed CIDR entries
    }
  }
  return matchers.length > 0 ? { mode: "cidrs", matchers } : { mode: "none" };
}

function matchesTrustedCidrs(
  ip: string,
  matchers: Array<{ addr: ipaddr.IPv4 | ipaddr.IPv6; prefix: number }>,
): boolean {
  try {
    const parsed = ipaddr.process(ip);
    return matchers.some(({ addr, prefix }) => {
      if (parsed.kind() !== addr.kind()) return false;
      return parsed.match(addr, prefix);
    });
  } catch {
    return false;
  }
}

function extractForwardedClientIp(
  forwardedHeader: string,
  proxyConfig: TrustedProxyConfig,
  peerIp: string | null,
): string | null {
  if (proxyConfig.mode === "none") return null;

  const hops = forwardedHeader
    .split(",")
    .map((part) => normalizeIp(part))
    .filter((ip): ip is string => ip !== null);
  if (hops.length === 0) return null;

  if (proxyConfig.mode === "hops") {
    // Select the rightmost untrusted hop: with N trusted proxies appending to XFF,
    // the client IP sits N positions from the right.
    const idx = Math.max(0, hops.length - proxyConfig.hops);
    return hops[idx] ?? null;
  }

  // CIDR mode: require a verified direct peer matching trusted CIDRs (fail closed when unavailable),
  // then walk right-to-left skipping trusted proxies to find the rightmost untrusted hop.
  if (!peerIp || !matchesTrustedCidrs(peerIp, proxyConfig.matchers)) {
    return null;
  }
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!matchesTrustedCidrs(hops[i], proxyConfig.matchers)) {
      return hops[i];
    }
  }
  return hops[0] ?? null;
}

export function getClientIp(headers: HeaderLike | undefined): string {
  if (isCloudflareWorkersRuntime()) {
    const cfIp = normalizeIp(readHeaderValue(headers, "cf-connecting-ip"));
    if (cfIp) return cfIp;
  }

  const peerIp = readVerifiedPeerIp(headers);
  const proxyConfig = parseTrustedProxyConfig();
  if (proxyConfig.mode !== "none") {
    const forwarded = readHeaderValue(headers, "x-forwarded-for");
    if (forwarded) {
      const extracted = extractForwardedClientIp(forwarded, proxyConfig, peerIp);
      if (extracted) return extracted;
    }
  }

  if (peerIp) return peerIp;
  return "local";
}
