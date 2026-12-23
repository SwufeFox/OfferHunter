import { createHash } from "node:crypto";
import {
  getScopedStorePayload,
  getStoreSnapshot,
  getStoreSnapshotForDb,
  projectBootstrapStore,
  projectClientMaterial,
  projectClientOffer,
  projectClientProfile,
  projectClientResume,
  projectLeanStore,
  projectOffersStore,
  projectResumesStore,
  type OfferHuntDatabase,
  type StoreScope,
  type StoreSnapshot,
} from "./db.ts";
import {
  buildWorkspaceCookieHeader,
  readHeaderValue,
  type HeaderLike,
  type WorkspaceSession,
} from "../security/session.ts";
import type { StoreMutationPatch } from "../store-mutations.ts";

export {
  projectBootstrapStore,
  projectClientMaterial,
  projectClientOffer,
  projectClientProfile,
  projectClientResume,
  projectLeanStore,
  projectOffersStore,
  projectResumesStore,
};

export interface StorePayloadRequest {
  method?: string;
  headers: HeaderLike;
}

export interface StorePayloadOptions {
  workspaceId: string;
  session?: WorkspaceSession;
  request?: StorePayloadRequest;
  db?: OfferHuntDatabase;
  scope?: StoreScope;
  selectedId?: string;
}

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

function normalizeEtagToken(tag: string): string {
  return tag.trim().replace(/^W\//i, "");
}

export function matchesIfNoneMatch(
  ifNoneMatch: string | null | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const target = normalizeEtagToken(etag);
  return trimmed.split(",").some((part) => normalizeEtagToken(part) === target);
}

export function decodeImageDataUrl(
  dataUrl?: string | null,
): { contentType: string; bytes: Buffer } | null {
  if (!dataUrl || !dataUrl.startsWith("data:image/")) return null;
  const match = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  const mime = match[1]!.trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) return null;
  const contentType = mime === "image/jpg" ? "image/jpeg" : mime;
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.byteLength === 0) return null;
  return { contentType, bytes };
}

export function mediaResponse(
  dataUrl: string | null | undefined,
  options: { request?: StorePayloadRequest; workspaceCookie?: string | null },
): Response {
  const decoded = decodeImageDataUrl(dataUrl);
  if (!decoded) {
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      Vary: "Cookie",
    });
    if (options.workspaceCookie) headers.append("Set-Cookie", options.workspaceCookie);
    return new Response(null, { status: 404, headers });
  }

  const etag = `W/"${createHash("sha1").update(decoded.bytes).digest("base64url")}"`;
  const headers = new Headers({
    "Cache-Control": "private, no-cache, must-revalidate",
    Vary: "Cookie",
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
  });
  if (options.workspaceCookie) headers.append("Set-Cookie", options.workspaceCookie);

  const method = (options.request?.method ?? "GET").toUpperCase();
  if (
    (method === "GET" || method === "HEAD") &&
    matchesIfNoneMatch(readHeaderValue(options.request?.headers, "if-none-match"), etag)
  ) {
    return new Response(null, { status: 304, headers });
  }

  headers.set("Content-Type", decoded.contentType);
  headers.set("Content-Length", String(decoded.bytes.byteLength));
  return new Response(decoded.bytes as unknown as BodyInit, { status: 200, headers });
}

export function jsonEtagResponse(
  payload: unknown,
  options: { request?: StorePayloadRequest; workspaceCookie?: string | null },
): Response {
  const bodyBuf = Buffer.from(JSON.stringify(payload), "utf-8");
  const etag = `W/"${createHash("sha1").update(bodyBuf).digest("base64url")}"`;
  const headers = new Headers({
    "Cache-Control": "private, no-cache, must-revalidate",
    Vary: "Cookie",
    ETag: etag,
  });
  if (options.workspaceCookie) headers.append("Set-Cookie", options.workspaceCookie);

  const method = (options.request?.method ?? "GET").toUpperCase();
  if (
    (method === "GET" || method === "HEAD") &&
    matchesIfNoneMatch(readHeaderValue(options.request?.headers, "if-none-match"), etag)
  ) {
    return new Response(null, { status: 304, headers });
  }

  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(bodyBuf as unknown as BodyInit, { status: 200, headers });
}

export async function storeResponse(options: StorePayloadOptions): Promise<Response> {
  const scope: StoreScope = options.scope ?? "full";
  const method = (options.request?.method ?? "GET").toUpperCase();
  const isConditionalMethod = method === "GET" || method === "HEAD";
  const ifNoneMatch = isConditionalMethod
    ? readHeaderValue(options.request?.headers, "if-none-match")
    : null;

  const headers = new Headers({
    "Cache-Control": "private, no-cache, must-revalidate",
    Vary: "Cookie",
  });

  if (options.session) {
    const cookie = buildWorkspaceCookieHeader(options.session, options.request?.headers);
    if (cookie) headers.append("Set-Cookie", cookie);
  }

  if (options.db || scope === "full") {
    const snapshot: StoreSnapshot = options.db
      ? (getStoreSnapshotForDb(options.db) ?? (await getStoreSnapshot(options.workspaceId)))
      : await getStoreSnapshot(options.workspaceId);

    const etag = snapshot.getScopeEtag(scope, options.selectedId);
    headers.set("ETag", etag);

    if (isConditionalMethod && matchesIfNoneMatch(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers });
    }

    headers.set("Content-Type", "application/json; charset=utf-8");
    const body = snapshot.getScopeBody(scope, options.selectedId) as unknown as BodyInit;
    return new Response(body, { status: 200, headers });
  }

  const scoped = await getScopedStorePayload(options.workspaceId, scope, {
    selectedId: options.selectedId,
    checkNotModified: ifNoneMatch ? (etag) => matchesIfNoneMatch(ifNoneMatch, etag) : undefined,
  });

  headers.set("ETag", scoped.etag);
  if (scoped.notModified) {
    return new Response(null, { status: 304, headers });
  }

  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(scoped.body as unknown as BodyInit, { status: 200, headers });
}

export function patchResponse(
  patch: StoreMutationPatch,
  updatedAt: number,
  workspaceCookie: string | null,
  extra?: Record<string, unknown>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    Vary: "Cookie",
  });
  if (workspaceCookie) headers.append("Set-Cookie", workspaceCookie);
  const payload = extra ? { ...extra, patch, updatedAt } : { patch, updatedAt };
  return new Response(JSON.stringify(payload), { status: 200, headers });
}
