import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { POST as storePost } from "@/app/api/store/route";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import { guardApiRequest } from "@/lib/security/access";
import {
  buildAccountSessionCookie,
  getAccountById,
  readAccountCookie,
  resetAccountCache,
  signToken,
  updateAccountTier,
  type AccountRecord,
} from "@/lib/security/accounts";
import { acquireRunSlot, resetLocalRateLimitStore } from "@/lib/security/rate-limit";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import { streamPostSse } from "@/lib/sse";
import { deleteStore, readStore, writeStore, type OfferHuntDatabase } from "@/lib/storage/db";
import { renderOfferHunterHtml } from "@/lib/templates/offerhunter-renderer";

const VALID_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const VALID_JPEG = `data:image/jpeg;base64,${Buffer.from("fake-jpeg-bytes-audit-fix").toString("base64")}`;

describe("streamPostSse Accept header, SSE trailing frame, and JSON fallback", () => {
  const origFetch = globalThis.fetch;

  after(() => {
    globalThis.fetch = origFetch;
  });

  it("sends Accept: text/event-stream and parses both chunked and trailing SSE frames", async () => {
    let seenAccept: string | null = null;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAccept = headers.get("accept");
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: trace\ndata: {"step":1}\n\n'));
          // Trailing frame without final "\n\n"
          controller.enqueue(encoder.encode('event: result\ndata: {"ok":true,"offerId":"o1"}'));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    }) as typeof fetch;

    const traces: unknown[] = [];
    const results: Array<{ ok: boolean; offerId: string }> = [];
    const errors: string[] = [];

    await streamPostSse<{ ok: boolean; offerId: string }>(
      "/api/tailor-offer",
      { offerId: "o1" },
      {
        onTrace: (t) => traces.push(t),
        onResult: (r) => results.push(r),
        onError: (e) => errors.push(e),
      },
    );

    assert.equal(seenAccept, "text/event-stream");
    assert.deepEqual(traces, [{ step: 1 }]);
    assert.deepEqual(results, [{ ok: true, offerId: "o1" }]);
    assert.deepEqual(errors, []);
  });

  it("handles application/json fallback responses cleanly without dropping results", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, id: "fallback-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      })) as typeof fetch;

    const results: Array<{ ok: boolean; id: string }> = [];
    await streamPostSse<{ ok: boolean; id: string }>(
      "/api/tailor-offer",
      { offerId: "o1" },
      { onResult: (r) => results.push(r) },
    );

    assert.deepEqual(results, [{ ok: true, id: "fallback-1" }]);
  });
});

describe("Resume HTML CSP allows same-origin /api/store?media=avatar images", () => {
  it("emits img-src 'self' data: blob: while preserving default-src 'none'", () => {
    const docHtml = buildResumeDocumentHtml("# Alex Chen\n- Engineer", {
      avatarUrl: "/api/store?media=avatar&v=abc123",
    });
    assert.match(
      docHtml,
      /content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: blob:;"/,
    );

    const renderedHtml = renderOfferHunterHtml({
      header: {
        name: "Alex Chen",
        contact: "alex@example.com",
        education: "CS",
        targetRole: "Frontend",
        highlight: "Highlight",
        oneLineIntro: "Intro",
        links: [],
        avatarUrl: "/api/store?media=avatar&v=abc123",
      },
      projects: [],
    });
    assert.match(
      renderedHtml,
      /content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: blob:;"/,
    );
  });
});

describe("acquireRunSlot multi-slot concurrency support", () => {
  after(() => {
    resetLocalRateLimitStore();
  });

  it("allows up to maxConcurrent parallel runs and rejects beyond cap until a slot releases", () => {
    resetLocalRateLimitStore();
    const wid = "testrunslotultra00000001";

    const slot1 = acquireRunSlot(wid, 60_000, 2);
    const slot2 = acquireRunSlot(wid, 60_000, 2);
    const slot3 = acquireRunSlot(wid, 60_000, 2);

    assert.ok(slot1, "1st slot should succeed");
    assert.ok(slot2, "2nd slot should succeed when maxConcurrent=2");
    assert.equal(slot3, null, "3rd slot should be rejected when maxConcurrent=2");

    slot1();
    const slot4 = acquireRunSlot(wid, 60_000, 2);
    assert.ok(slot4, "releasing 1st slot should permit another concurrent run");

    slot2();
    slot4();
  });
});

describe("Account session cookie updatedAt & cross-isolate cache invalidation", () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
  const cfContextALS = new AsyncLocalStorage<Record<string, unknown>>();
  const prevCfDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("__cloudflare-context__"),
  );

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = "test-audit-bugfixes-secret-0123456789abcdef";
    Object.defineProperty(globalThis, Symbol.for("__cloudflare-context__"), {
      configurable: true,
      get() {
        return cfContextALS.getStore();
      },
    });
  });

  after(() => {
    resetAccountCache();
    resetLocalRateLimitStore();
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    if (prevCfDescriptor) {
      Object.defineProperty(globalThis, Symbol.for("__cloudflare-context__"), prevCfDescriptor);
    } else {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("__cloudflare-context__")];
    }
  });

  it("parses legacy 3-part oh_acct cookies and bypasses stale isolate cache on newer 4-part cookie", async () => {
    resetAccountCache();
    const legacyToken = signToken("abcd1234efgh5678:ws0000000000000000000099:pro", "oh_acct");
    const legacyParsed = readAccountCookie({ cookie: `oh_acct=${legacyToken}` });
    assert.deepEqual(legacyParsed, {
      accountId: "abcd1234efgh5678",
      workspaceId: "ws0000000000000000000099",
      tier: "pro",
    });

    const r2Objects = new Map<string, string>();
    const sha256Etag = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 24);
    let pauseFirstRead = false;
    let releaseSlowRead!: () => void;
    const slowReadPaused = new Promise<void>((resolve) => {
      releaseSlowRead = resolve;
    });
    let resumeSlowRead!: () => void;
    const waitSlowRead = new Promise<void>((resolve) => {
      resumeSlowRead = resolve;
    });

    const r2Env = {
      OFFERHUNT_STORAGE: "r2",
      STORE_BUCKET: {
        async get(key: string) {
          const text = r2Objects.get(key);
          if (pauseFirstRead && key.includes("accounts/by-id/")) {
            pauseFirstRead = false;
            releaseSlowRead();
            await waitSlowRead;
          }
          if (text === undefined) return null;
          return { etag: sha256Etag(text), async text() { return text; } };
        },
        async put(key: string, value: string) {
          r2Objects.set(key, value);
          return { etag: sha256Etag(value) };
        },
      },
    };

    const acct: AccountRecord = {
      id: "f0e1d2c3b4a59687",
      email: "cross@example.test",
      name: "Cross Isolate",
      passwordHash: "0".repeat(64),
      passwordSalt: "1".repeat(32),
      tier: "free",
      workspaceId: "ws0000000000000000000199",
      createdAt: 1000,
      updatedAt: 1000,
    };
    r2Objects.set(`accounts/by-id/${acct.id}.json`, JSON.stringify(acct));

    await cfContextALS.run({ env: r2Env, ctx: {} }, async () => {
      // Warm cache on Isolate A as "free" (updatedAt: 1000)
      const oldCookie = buildAccountSessionCookie(acct).split(";")[0]!;
      const res1 = await guardApiRequest(
        new Request("https://example.test/api/store", { headers: { cookie: oldCookie } }),
      );
      assert.equal(res1.ok, true);
      assert.equal(res1.tier, "free");

      // Isolate B upgrades account in storage to "ultra" (updatedAt: 2000) and issues new signed cookie
      const upgraded: AccountRecord = { ...acct, tier: "ultra", updatedAt: 2000 };
      r2Objects.set(`accounts/by-id/${acct.id}.json`, JSON.stringify(upgraded));
      const newCookie = buildAccountSessionCookie(upgraded).split(";")[0]!;

      // Request arrives back on Isolate A with new signed cookie -> must immediately see "ultra"
      const res2 = await guardApiRequest(
        new Request("https://example.test/api/store", { headers: { cookie: newCookie } }),
      );
      assert.equal(res2.ok, true);
      assert.equal(res2.tier, "ultra");

      // Same-isolate slow read started before updateAccountTier must not clobber newer write
      resetAccountCache();
      r2Objects.set(`accounts/by-id/${acct.id}.json`, JSON.stringify(acct));
      pauseFirstRead = true;
      const slowReadPromise = getAccountById(acct.id);
      await slowReadPaused;

      const updatedNow = await updateAccountTier(acct.id, "pro");
      assert.equal(updatedNow?.tier, "pro");

      resumeSlowRead();
      await slowReadPromise;

      const afterRace = await getAccountById(acct.id);
      assert.equal(afterRace?.tier, "pro", "Slow read must not overwrite newer saved account");
    });
  });
});

describe("POST /api/store set_avatar with partitioned blob ref materialId", () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
  const TEST_WID = "testauditavatarblob00001";
  let cookieHeader = "";

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = "test-audit-bugfixes-secret-0123456789abcdef";
    cookieHeader = buildWorkspaceCookieHeader({ workspaceId: TEST_WID, isNew: true })!.split(";")[0]!;
  });

  after(async () => {
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    await deleteStore(TEST_WID).catch(() => undefined);
    await rm(path.join(process.cwd(), ".offerhunt-data", "workspaces", TEST_WID), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  });

  it("validates and applies a partitioned offerhunt-blob:// material ref even after cold reload", async () => {
    const db: OfferHuntDatabase = {
      profile: {
        name: "Blob Avatar User",
        contact: "",
        education: "",
        targetRoles: [],
        links: [],
        skills: [],
        experiences: [],
        facts: [],
        preferences: [],
        completeness: 10,
        missingSlots: [],
        updatedAt: 1000,
      },
      materials: [
        {
          id: "mat-blob-1",
          name: "photo.jpg",
          format: "image",
          sizeBytes: 64,
          extractedText: "[人像照片]",
          dataUrl: VALID_JPEG,
          enabled: true,
          addedAt: 1000,
        },
        {
          id: "mat-blob-2",
          name: "photo.png",
          format: "image",
          sizeBytes: 64,
          extractedText: "[人像照片]",
          dataUrl: VALID_PNG,
          enabled: true,
          addedAt: 1001,
        },
      ],
      dialog: [],
      generatedResumes: [],
      offers: [],
      latestPlaybook: null,
    };
    await writeStore(TEST_WID, db);
    // Clear in-memory cache so the material is read lazily as offerhunt-blob://<sha256>
    delete (globalThis as Record<string, unknown>).__offerhuntStoreCache;

    const res = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", materialId: "mat-blob-1" }),
      }),
    );
    assert.equal(res.status, 200);
    const persisted = await readStore(TEST_WID);
    assert.ok(persisted.profile.avatarUrl, "Expected avatarUrl to be persisted");
  });
});
