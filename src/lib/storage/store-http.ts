import {
  getStoreSnapshot,
  getStoreSnapshotForDb,
  projectClientMaterial,
  projectClientResume,
  projectLeanStore,
  type OfferHuntDatabase,
  type StoreSnapshot,
} from "./db.ts";
import {
  buildWorkspaceCookieHeader,
  readHeaderValue,
  type HeaderLike,
  type WorkspaceSession,
} from "../security/session.ts";
import type { StoreMutationPatch } from "../store-mutations.ts";

export { projectClientMaterial, projectClientResume, projectLeanStore };

export interface StorePayloadRequest {
  method?: string;
  headers: HeaderLike;
}

export interface StorePayloadOptions {
  workspaceId: string;
  session?: WorkspaceSession;
  request?: StorePayloadRequest;
  db?: OfferHuntDatabase;
}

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

export async function storeResponse(options: StorePayloadOptions): Promise<Response> {
  const snapshot: StoreSnapshot = options.db
    ? (getStoreSnapshotForDb(options.db) ?? (await getStoreSnapshot(options.workspaceId)))
    : await getStoreSnapshot(options.workspaceId);

  const headers = new Headers({
    "Cache-Control": "private, no-cache, must-revalidate",
    Vary: "Cookie",
    ETag: snapshot.leanEtag,
  });

  if (options.session) {
    const cookie = buildWorkspaceCookieHeader(options.session, options.request?.headers);
    if (cookie) headers.append("Set-Cookie", cookie);
  }

  const method = (options.request?.method ?? "GET").toUpperCase();
  if (
    (method === "GET" || method === "HEAD") &&
    matchesIfNoneMatch(readHeaderValue(options.request?.headers, "if-none-match"), snapshot.leanEtag)
  ) {
    return new Response(null, { status: 304, headers });
  }

  headers.set("Content-Type", "application/json; charset=utf-8");
  const body = snapshot.leanBody as unknown as BodyInit;
  return new Response(body, { status: 200, headers });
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
