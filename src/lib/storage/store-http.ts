import {
  getStoreSnapshot,
  getStoreSnapshotForDb,
  type OfferHuntDatabase,
  type StoreSnapshot,
} from "./db.ts";
import {
  buildWorkspaceCookieHeader,
  type HeaderLike,
  type WorkspaceSession,
} from "../security/session.ts";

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

export async function storeResponse(options: StorePayloadOptions): Promise<Response> {
  const snapshot: StoreSnapshot = options.db
    ? (getStoreSnapshotForDb(options.db) ?? (await getStoreSnapshot(options.workspaceId)))
    : await getStoreSnapshot(options.workspaceId);

  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store, max-age=0",
    Vary: "Cookie",
    ETag: snapshot.etag,
  });

  if (options.session) {
    const cookie = buildWorkspaceCookieHeader(options.session, options.request?.headers);
    if (cookie) headers.append("Set-Cookie", cookie);
  }

  const body = snapshot.body as unknown as BodyInit;
  return new Response(body, { status: 200, headers });
}
