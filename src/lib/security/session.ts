import { randomBytes } from "node:crypto";

export const WORKSPACE_COOKIE_NAME = "oh_wid";
const WORKSPACE_ID_RE = /^[a-z0-9]{16,64}$/;
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 90; // 90 days

export type HeaderLike =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

export interface WorkspaceSession {
  workspaceId: string;
  isNew: boolean;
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
  const existing = cookies[WORKSPACE_COOKIE_NAME];
  if (isValidWorkspaceId(existing)) {
    return { workspaceId: existing, isNew: false };
  }
  return {
    workspaceId: randomBytes(16).toString("hex"),
    isNew: true,
  };
}

export function isSecureRequest(headers: HeaderLike | undefined): boolean {
  const forwardedProto = readHeaderValue(headers, "x-forwarded-proto");
  if (forwardedProto) {
    return forwardedProto.split(",")[0].trim().toLowerCase() === "https";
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
  return buildCookieString(WORKSPACE_COOKIE_NAME, session.workspaceId, {
    maxAge: COOKIE_MAX_AGE_SECONDS,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function appendSetCookie(headers: Headers, cookie: string | null): void {
  if (cookie) headers.append("Set-Cookie", cookie);
}

export function getClientIp(headers: HeaderLike | undefined): string {
  const cfIp = readHeaderValue(headers, "cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const forwarded = readHeaderValue(headers, "x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  const realIp = readHeaderValue(headers, "x-real-ip");
  if (realIp) return realIp.trim();
  return "local";
}
