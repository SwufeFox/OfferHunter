import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { POST as materialsPost } from "@/app/api/materials/route";
import { POST as storePost } from "@/app/api/store/route";
import { POST as websiteStylePost } from "@/app/api/website-style/route";
import { AVATAR_PLACEHOLDER } from "@/lib/avatar-placeholder";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import {
  getScopedStorePayload,
  getStoreSnapshot,
  readStore,
  readStoreKeys,
  readStoreManifest,
  updateStoreScoped,
  writeStore,
  type OfferHuntDatabase,
  type StoredOfferRecord,
} from "@/lib/storage/db";

const cfContextALS = new AsyncLocalStorage<Record<string, unknown>>();
Object.defineProperty(globalThis, Symbol.for("__cloudflare-context__"), {
  configurable: true,
  get() {
    return cfContextALS.getStore();
  },
});

const sha256Etag = (value: string) =>
  createHash("sha256").update(value, "utf-8").digest("hex").slice(0, 24);

function resetGlobalStoreState(): void {
  const holder = globalThis as unknown as Record<string, unknown>;
  delete holder.__offerhuntStoreCache;
  delete holder.__offerhuntStoreLocks;
  delete holder.__offerhuntRateLimiter;
}

function getInternalStoreCache():
  | {
      byWorkspace: Map<string, { snapshot: unknown; pending: unknown; lastCheckedAt: number }>;
    }
  | undefined {
  return (
    globalThis as unknown as {
      __offerhuntStoreCache?: {
        byWorkspace: Map<string, { snapshot: unknown; pending: unknown; lastCheckedAt: number }>;
      };
    }
  ).__offerhuntStoreCache;
}

function makeLargeWorkspace(counts: { materials: number; offers: number; resumes: number }): OfferHuntDatabase {
  const materials = Array.from({ length: counts.materials }, (_, idx) => ({
    id: `mat-${idx + 1}`,
    name: `material-${idx + 1}.md`,
    format: "md" as const,
    sizeBytes: 4096,
    extractedText: `Detailed material note ${idx + 1}. `.repeat(120),
    enabled: true,
    addedAt: 1000 + idx,
  }));

  const offers: StoredOfferRecord[] = Array.from({ length: counts.offers }, (_, idx) => ({
    id: `offer-${idx + 1}`,
    company: `Company ${idx + 1}`,
    role: `Senior Engineer ${idx + 1}`,
    location: "Shanghai",
    source: "Web",
    tier: "A",
    matchScore: 88,
    missingGaps: [],
    jdHighlights: ["TypeScript", "Cloudflare Workers", "D1"],
    sourceUrl: `https://example.com/jobs/${idx + 1}`,
    companyUrl: `https://company${idx + 1}.example.com`,
    aestheticDna: {
      vibe: "Editorial",
      primaryColor: "#0b57d0",
      secondaryColor: "#1f1f1f",
      backgroundColor: "#ffffff",
      inkColor: "#1f1f1f",
      fontStyle: "sans",
      fontDetected: "Inter",
      copyTone: "concise",
      visualSignals: ["clean-grid"],
      inspectedUrl: `https://company${idx + 1}.example.com`,
      liveInspected: true,
    },
    tailoredResume: {
      adaptationNotes: [`Highlight systems work for Company ${idx + 1}`],
      highlight: `Systems & Performance #${idx + 1}`,
      oneLineIntro: "Built high-throughput edge services",
      projects: [],
      markdown: `# Alex Chen\n## Tailored for Company ${idx + 1}\n` + `- Detail line ${idx + 1}\n`.repeat(80),
      html: `<!doctype html><html><body><img src="${AVATAR_PLACEHOLDER}" /><h1>Company ${idx + 1}</h1></body></html>`,
    },
    outreach: {
      bossGreeting: `Hi Company ${idx + 1}`,
      coldEmailSubject: `Application for Senior Engineer ${idx + 1}`,
      coldEmailBody: "Looking forward to connecting.",
      applyChannel: "Web",
    },
    stage: "saved",
    notes: `Notes for offer ${idx + 1}`,
    savedAt: 3000 + idx,
    updatedAt: 3000 + idx,
    huntQuery: "senior engineer",
  }));

  const generatedResumes = Array.from({ length: counts.resumes }, (_, idx) => ({
    id: idx === 0 ? "from-offer-offer-1" : `res-${idx + 1}`,
    ...(idx === 0 ? { sourceOfferId: "offer-1" } : {}),
    targetRole: `Staff Engineer ${idx + 1}`,
    style: "offerhunter" as const,
    highlight: `Architecture #${idx + 1}`,
    customCss: `.page { --accent: #0b57d0; }`,
    html: `<!doctype html><html><body><h1>Alex Chen</h1><p>Resume ${idx + 1}</p></body></html>`,
    markdown: `# Alex Chen\n## Experience ${idx + 1}\n` + `- Shipped feature ${idx + 1}\n`.repeat(60),
    latex: `\\documentclass{ctexart}\\begin{document}Resume ${idx + 1}\\end{document}`,
    createdAt: 2000 + idx,
  }));

  return {
    profile: {
      name: "Alex Chen",
      contact: "alex@example.com",
      education: "CS B.S.",
      targetRoles: ["Staff Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/alex" }],
      skills: ["TypeScript", "React", "Cloudflare", "SQL"],
      experiences: [],
      facts: [],
      preferences: ["Keep concise"],
      completeness: 60,
      missingSlots: [],
      updatedAt: 1700000005000,
    },
    materials,
    dialog: [
      {
        id: "msg-1",
        role: "user",
        content: "Help me optimize my resume",
        timestamp: 4000,
      },
    ],
    generatedResumes,
    offers,
    latestPlaybook: null,
  };
}

interface InstrumentedReadMetrics {
  roundTrips: number;
  keysRead: string[];
  bytesRead: number;
}

function createInstrumentedD1(options?: { onBeforeBatchCommit?: () => Promise<void> }) {
  const rows = new Map<string, { value: string; etag: string }>();
  const metrics: InstrumentedReadMetrics = {
    roundTrips: 0,
    keysRead: [],
    bytesRead: 0,
  };

  function runWriteSql(norm: string, params: unknown[]) {
    if (norm.startsWith("INSERT INTO rate_limit_counters")) {
      return {
        success: true,
        results: [{ window_start: Date.now(), count: 1, prev_count: 0 }],
        meta: { changes: 1 },
      };
    }
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key >= ? AND key < ?")) {
      const [start, end] = params as [string, string];
      let changes = 0;
      for (const k of [...rows.keys()]) {
        if (k >= start && k < end) {
          rows.delete(k);
          changes++;
        }
      }
      return { success: true, meta: { changes } };
    }
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key = ? AND EXISTS")) {
      const [key, manifestKey, expectedEtag] = params as [string, string, string];
      const cur = rows.get(manifestKey);
      if (!cur || cur.etag !== expectedEtag) return { success: true, meta: { changes: 0 } };
      const existed = rows.delete(key);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key = ? AND NOT EXISTS")) {
      const [key, manifestKey] = params as [string, string];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      const existed = rows.delete(key);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key = ?")) {
      const [key] = params as [string];
      const existed = rows.delete(key);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }
    if (norm.startsWith("INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS")) {
      const [key, value, etag, , manifestKey, legacyKey, legacyEtag] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
      ];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      const leg = rows.get(legacyKey);
      if (!leg || leg.etag !== legacyEtag) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (norm.startsWith("INSERT OR IGNORE INTO kv_blobs")) {
      const [key, value, etag] = params as [string, string, string];
      if (rows.has(key)) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) AND EXISTS",
      )
    ) {
      const [key, value, etag, , manifestKey, legacyKey, legacyEtag] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
      ];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      const leg = rows.get(legacyKey);
      if (!leg || leg.etag !== legacyEtag) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?)",
      )
    ) {
      const [key, value, etag, , manifestKey] = params as [string, string, string, number, string];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, value, etag, , manifestKey, expectedEtag] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
      ];
      const cur = rows.get(manifestKey);
      if (!cur || cur.etag !== expectedEtag) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "UPDATE kv_blobs SET value = ?, etag = ?, updated_at = ? WHERE key = ? AND etag = ?",
      )
    ) {
      const [value, etag, , key, expectedEtag] = params as [string, string, number, string, string];
      const cur = rows.get(key);
      if (!cur || cur.etag !== expectedEtag) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    if (norm.startsWith("INSERT INTO kv_blobs")) {
      const [key, value, etag] = params as [string, string, string];
      rows.set(key, { value, etag });
      return { success: true, meta: { changes: 1 } };
    }
    throw new Error(`Unsupported D1 write SQL: ${norm}`);
  }

  const db = {
    prepare(sql: string) {
      const norm = sql.replace(/\s+/g, " ").trim();
      const makeStmt = (params: unknown[]) => ({
        __norm: norm,
        __params: params,
        bind(...next: unknown[]) {
          return makeStmt(next);
        },
        async first() {
          metrics.roundTrips++;
          if (norm === "SELECT value, etag FROM kv_blobs WHERE key = ?") {
            const [key] = params as [string];
            const row = rows.get(key);
            if (!row) return null;
            metrics.keysRead.push(key);
            metrics.bytesRead += Buffer.byteLength(row.value, "utf-8");
            return { value: row.value, etag: row.etag };
          }
          if (
            norm ===
            "SELECT etag, CASE WHEN etag = ? THEN NULL ELSE value END AS value FROM kv_blobs WHERE key = ?"
          ) {
            const [expectedEtag, key] = params as [string, string];
            const row = rows.get(key);
            if (!row) return null;
            metrics.keysRead.push(key);
            if (row.etag === expectedEtag) {
              return { etag: row.etag, value: null };
            }
            metrics.bytesRead += Buffer.byteLength(row.value, "utf-8");
            return { etag: row.etag, value: row.value };
          }
          if (norm.startsWith("INSERT INTO rate_limit_counters")) {
            return { window_start: Date.now(), count: 1, prev_count: 0 };
          }
          throw new Error(`Unsupported D1 first SQL: ${norm}`);
        },
        async all() {
          metrics.roundTrips++;
          if (norm.startsWith("SELECT key, value, etag FROM kv_blobs WHERE key IN (")) {
            const results: Array<{ key: string; value: string; etag: string }> = [];
            for (const key of params as string[]) {
              const row = rows.get(key);
              if (row) {
                metrics.keysRead.push(key);
                metrics.bytesRead += Buffer.byteLength(row.value, "utf-8");
                results.push({ key, value: row.value, etag: row.etag });
              }
            }
            return { results };
          }
          throw new Error(`Unsupported D1 all SQL: ${norm}`);
        },
        async run() {
          return runWriteSql(norm, params);
        },
      });
      return makeStmt([]);
    },
    async batch(stmts: Array<{ __norm: string; __params: unknown[] }>) {
      if (options?.onBeforeBatchCommit) {
        await options.onBeforeBatchCommit();
      }
      return stmts.map((s) => runWriteSql(s.__norm, s.__params));
    },
  };

  return {
    db,
    rows,
    metrics,
    resetMetrics() {
      metrics.roundTrips = 0;
      metrics.keysRead = [];
      metrics.bytesRead = 0;
    },
  };
}

function createMockR2() {
  const objects = new Map<string, { text: string; etag: string }>();
  const bucket = {
    async get(key: string, options?: { onlyIf?: { etagDoesNotMatch?: string } }) {
      const obj = objects.get(key);
      if (!obj) return null;
      if (options?.onlyIf?.etagDoesNotMatch && options.onlyIf.etagDoesNotMatch === obj.etag) {
        return { etag: obj.etag, httpEtag: obj.etag };
      }
      return {
        etag: obj.etag,
        httpEtag: obj.etag,
        async text() {
          return obj.text;
        },
      };
    },
    async put(key: string, value: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      const existing = objects.get(key);
      if (options?.onlyIf?.etagMatches && (!existing || existing.etag !== options.onlyIf.etagMatches)) {
        return null;
      }
      if (options?.onlyIf?.etagDoesNotMatch === "*" && existing) {
        return null;
      }
      const etag = sha256Etag(`${key}:${value}:${Date.now()}:${Math.random()}`);
      objects.set(key, { text: value, etag });
      return { etag, httpEtag: etag };
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list(options?: { prefix?: string; limit?: number }) {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const matched = [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .slice(0, limit)
        .map((key) => ({ key }));
      return { objects: matched };
    },
  };
  return { bucket, objects };
}

function withD1<T>(db: unknown, fn: () => Promise<T>): Promise<T> {
  return cfContextALS.run({ env: { STORE_DB: db } }, fn);
}

function withR2<T>(bucket: unknown, fn: () => Promise<T>): Promise<T> {
  return cfContextALS.run({ env: { STORE_BUCKET: bucket } }, fn);
}

function makeAuthedRequest(url: string, wid: string, init: RequestInit): Request {
  const cookie = buildWorkspaceCookieHeader({ workspaceId: wid, isNew: true })!.split(";")[0]!;
  const headers = new Headers(init.headers);
  headers.set("cookie", cookie);
  return new Request(url, { ...init, headers });
}

describe("Scoped mutations and manifest pre-checks", () => {
  const localWorkspacesToClean: string[] = [];

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = "scoped-mutations-test-secret-0123456789abcdef";
  });

  after(async () => {
    resetGlobalStoreState();
    for (const wid of localWorkspacesToClean) {
      await rm(path.join(process.cwd(), ".offerhunt-data", "workspaces", wid), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }
  });

  it("Cold-isolate and post-scoped-read 30M/50O/50R toggle reads at most 2 D1 rows and runs at most 2 JSON.parse calls", async () => {
    resetGlobalStoreState();
    const wid = "aaaaaaaaaaaaaaaa1111111111111111";
    const d1 = createInstrumentedD1();
    const seedDb = makeLargeWorkspace({ materials: 30, offers: 50, resumes: 50 });

    await withD1(d1.db, () => writeStore(wid, seedDb));

    // --- 1a. Cold-isolate storage benchmark (updateStoreScoped directly) ---
    resetGlobalStoreState();
    d1.resetMetrics();

    const origParse = JSON.parse;
    let parseCount = 0;
    const countJsonParse = async <T>(fn: () => Promise<T>): Promise<T> => {
      parseCount = 0;
      JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
        parseCount++;
        return origParse(text, reviver);
      }) as typeof JSON.parse;
      try {
        return await fn();
      } finally {
        JSON.parse = origParse;
      }
    };

    const directColdRes = await countJsonParse(() =>
      withD1(d1.db, () =>
        updateStoreScoped(wid, { materialIds: ["mat-5"] }, (draft) => {
          draft.materials.get("mat-5")!.enabled = false;
        }),
      ),
    );
    assert.equal(directColdRes.materials.get("mat-5")?.enabled, false);
    assert.equal(directColdRes.profileUpdatedAt, seedDb.profile.updatedAt);
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [`workspaces/${wid}/manifest.json`, `workspaces/${wid}/materials/mat-5.json`].sort(),
    );
    assert.ok(
      parseCount <= 2,
      `Cold updateStoreScoped ran ${parseCount} JSON.parse calls, expected <= 2`,
    );
    assert.equal(
      getInternalStoreCache()?.byWorkspace.get(wid)?.snapshot ?? null,
      null,
      "Cold updateStoreScoped must never store a partial snapshot in wsCache.snapshot",
    );

    // --- 1b. Cold-isolate HTTP route toggle benchmark ---
    resetGlobalStoreState();
    d1.resetMetrics();
    const coldReq = makeAuthedRequest("http://localhost/api/materials", wid, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "toggle", id: "mat-5", enabled: true }),
    });
    const coldRes = await withD1(d1.db, () => materialsPost(coldReq));
    assert.equal(coldRes.status, 200);
    const coldPayload = (await coldRes.json()) as {
      patch: { action: string; id: string; enabled: boolean };
      updatedAt: number;
    };
    assert.equal(coldPayload.patch.action, "toggle_material");
    assert.equal(coldPayload.patch.id, "mat-5");
    assert.equal(coldPayload.patch.enabled, true);
    assert.equal(coldPayload.updatedAt, seedDb.profile.updatedAt);
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [`workspaces/${wid}/manifest.json`, `workspaces/${wid}/materials/mat-5.json`].sort(),
    );
    assert.equal(
      getInternalStoreCache()?.byWorkspace.get(wid)?.snapshot ?? null,
      null,
      "Cold HTTP toggle must never store a partial snapshot in wsCache.snapshot",
    );

    // --- 2. Post-scoped-read benchmark ---
    resetGlobalStoreState();
    await withD1(d1.db, () => getScopedStorePayload(wid, "bootstrap"));
    assert.equal(
      getInternalStoreCache()?.byWorkspace.get(wid)?.snapshot ?? null,
      null,
      "getScopedStorePayload must leave wsCache.snapshot unhydrated on cold isolate",
    );

    d1.resetMetrics();
    const postScopedRes = await countJsonParse(() =>
      withD1(d1.db, () =>
        updateStoreScoped(wid, { materialIds: ["mat-5"] }, (draft) => {
          draft.materials.get("mat-5")!.enabled = false;
        }),
      ),
    );
    assert.equal(postScopedRes.materials.get("mat-5")?.enabled, false);
    assert.equal(postScopedRes.profileUpdatedAt, seedDb.profile.updatedAt);
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [`workspaces/${wid}/manifest.json`, `workspaces/${wid}/materials/mat-5.json`].sort(),
    );
    assert.ok(
      parseCount <= 2,
      `Post-scoped-read toggle ran ${parseCount} JSON.parse calls, expected <= 2`,
    );
    assert.equal(
      getInternalStoreCache()?.byWorkspace.get(wid)?.snapshot ?? null,
      null,
      "Post-scoped-read toggle must not trigger loadPartitionedWorkspace or hydrate wsCache.snapshot",
    );
  });

  it("Pre-mutation checks in materials, website-style, and store routes reject invalid requests without hydrating unrelated collections", async () => {
    resetGlobalStoreState();
    const wid = "bbbbbbbbbbbbbbbb2222222222222222";
    const d1 = createInstrumentedD1();
    // Free tier maxMaterials is 10; seed 10 materials + 50 offers + 50 resumes
    const seedDb = makeLargeWorkspace({ materials: 10, offers: 50, resumes: 50 });
    await withD1(d1.db, () => writeStore(wid, seedDb));

    // 1. materials add_note at limit -> 400 with only 1 D1 row (manifest.json)
    resetGlobalStoreState();
    d1.resetMetrics();
    const noteReq = makeAuthedRequest("http://localhost/api/materials", wid, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "add_note", text: "Extra note over tier cap" }),
    });
    const noteRes = await withD1(d1.db, () => materialsPost(noteReq));
    assert.equal(noteRes.status, 400);
    assert.deepEqual(d1.metrics.keysRead, [`workspaces/${wid}/manifest.json`]);

    // 2. materials multipart upload at limit -> 400 with only 1 D1 row (manifest.json)
    resetGlobalStoreState();
    d1.resetMetrics();
    const form = new FormData();
    form.append("files", new File(["hello world"], "extra.txt", { type: "text/plain" }));
    const uploadReq = makeAuthedRequest("http://localhost/api/materials", wid, {
      method: "POST",
      body: form,
    });
    const uploadRes = await withD1(d1.db, () => materialsPost(uploadReq));
    assert.equal(uploadRes.status, 400);
    assert.deepEqual(d1.metrics.keysRead, [`workspaces/${wid}/manifest.json`]);

    // 3. website-style missing offer -> 404 with only 1 D1 row (manifest.json)
    resetGlobalStoreState();
    d1.resetMetrics();
    const prevCapture = process.env.OFFERHUNT_ENABLE_WEBSITE_CAPTURE;
    process.env.OFFERHUNT_ENABLE_WEBSITE_CAPTURE = "true";
    try {
      const styleReq = makeAuthedRequest("http://localhost/api/website-style", wid, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "non-existent-offer", url: "https://example.com" }),
      });
      const styleRes = await withD1(d1.db, () => websiteStylePost(styleReq));
      assert.equal(styleRes.status, 404);
      assert.deepEqual(d1.metrics.keysRead, [`workspaces/${wid}/manifest.json`]);
    } finally {
      if (prevCapture === undefined) delete process.env.OFFERHUNT_ENABLE_WEBSITE_CAPTURE;
      else process.env.OFFERHUNT_ENABLE_WEBSITE_CAPTURE = prevCapture;
    }

    // 4. store set_avatar pre-check with invalid material image -> 400 reading only manifest + profile + 1 material
    await withD1(d1.db, () =>
      updateStoreScoped(wid, { materialIds: ["mat-1"] }, (draft) => {
        const m = draft.materials.get("mat-1")!;
        m.dataUrl = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
      }),
    );
    resetGlobalStoreState();
    d1.resetMetrics();
    const avatarReq = makeAuthedRequest("http://localhost/api/store", wid, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_avatar", materialId: "mat-1" }),
    });
    const avatarRes = await withD1(d1.db, () => storePost(avatarReq));
    assert.equal(avatarRes.status, 400);
    const nonBlobReads = d1.metrics.keysRead.filter((k) => !k.includes("/blobs/"));
    assert.deepEqual(
      nonBlobReads.sort(),
      [
        `workspaces/${wid}/manifest.json`,
        `workspaces/${wid}/materials/mat-1.json`,
        `workspaces/${wid}/profile.json`,
      ].sort(),
    );
  });

  it("Dynamic secondary key resolution syncs resume and linked offer without loading other offers or resumes", async () => {
    resetGlobalStoreState();
    const wid = "cccccccccccccccc3333333333333333";
    const d1 = createInstrumentedD1();
    const seedDb = makeLargeWorkspace({ materials: 20, offers: 40, resumes: 40 });
    await withD1(d1.db, () => writeStore(wid, seedDb));

    resetGlobalStoreState();
    d1.resetMetrics();

    const saveReq = makeAuthedRequest("http://localhost/api/store", wid, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "save_resume_markdown",
        id: "from-offer-offer-1",
        markdown: "# Alex Chen\n## Updated via scoped mutation\n- Bidirectional sync works!",
      }),
    });
    const res = await withD1(d1.db, () => storePost(saveReq));
    assert.equal(res.status, 200);
    const payload = (await res.json()) as {
      patch: { action: string; sourceOfferId?: string; markdown: string };
      updatedAt: number;
    };
    assert.equal(payload.patch.action, "save_resume_markdown");
    assert.equal(payload.patch.sourceOfferId, "offer-1");
    assert.equal(payload.updatedAt, seedDb.profile.updatedAt);

    // Must read ONLY manifest.json, profile.json, resumes/from-offer-offer-1.json,
    // offers/offer-1.json, and offers-index.json (to sync linkedOffer.updatedAt without loading
    // other offers or resumes; resumes-index.json is untouched because markdown/html are body fields).
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [
        `workspaces/${wid}/manifest.json`,
        `workspaces/${wid}/offers-index.json`,
        `workspaces/${wid}/offers/offer-1.json`,
        `workspaces/${wid}/profile.json`,
        `workspaces/${wid}/resumes/from-offer-offer-1.json`,
      ].sort(),
    );

    // Verify both resume and linked offer were updated in D1, and lean offers index stayed fresh
    resetGlobalStoreState();
    d1.resetMetrics();
    const scopedOffersRes = await withD1(d1.db, () =>
      getScopedStorePayload(wid, "offers", { selectedId: "offer-2" }),
    );
    assert.equal(scopedOffersRes.notModified, false);
    const scopedOffers = JSON.parse(scopedOffersRes.body.toString("utf-8")) as {
      offers?: Array<{ id: string; updatedAt?: number }>;
    };
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [
        `workspaces/${wid}/latestPlaybook.json`,
        `workspaces/${wid}/manifest.json`,
        `workspaces/${wid}/offers-index.json`,
        `workspaces/${wid}/offers/offer-2.json`,
      ].sort(),
      "Offers scoped read must hit offers-index.json + selected offer without N+1 scans",
    );
    assert.equal(scopedOffers.offers?.length, 40);
    assert.equal(
      scopedOffers.offers?.find((o) => o.id === "offer-1")?.updatedAt,
      (payload.patch as { offerUpdatedAt?: number }).offerUpdatedAt,
    );

    resetGlobalStoreState();
    const verified = await withD1(d1.db, () =>
      readStoreKeys(wid, {
        offerIds: ["offer-1", "offer-2"],
        resumeIds: ["from-offer-offer-1"],
      }),
    );
    assert.match(
      verified.generatedResumes.get("from-offer-offer-1")!.markdown,
      /Bidirectional sync works/,
    );
    assert.match(
      verified.offers.get("offer-1")!.tailoredResume.markdown,
      /Bidirectional sync works/,
    );
    assert.doesNotMatch(
      verified.offers.get("offer-2")!.tailoredResume.markdown,
      /Bidirectional sync works/,
    );
  });

  it("Concurrent updateStoreScoped writes retry cleanly on expectedEtag mismatch without overwriting untouched entities", async () => {
    resetGlobalStoreState();
    const wid = "dddddddddddddddd4444444444444444";
    let armed = false;
    let injectedConflict = false;
    let d1!: ReturnType<typeof createInstrumentedD1>;
    d1 = createInstrumentedD1({
      async onBeforeBatchCommit() {
        if (armed && !injectedConflict) {
          injectedConflict = true;
          // Simulate another isolate committing an edit to offer-1 before our mat-1 commit lands
          await withD1(d1.db, () =>
            updateStoreScoped(wid, { offerIds: ["offer-1"] }, (draft) => {
              draft.offers.get("offer-1")!.notes = "Concurrent offer edit";
            }),
          );
        }
      },
    });

    const seedDb = makeLargeWorkspace({ materials: 5, offers: 5, resumes: 5 });
    await withD1(d1.db, () => writeStore(wid, seedDb));

    resetGlobalStoreState();
    armed = true;
    const res = await withD1(d1.db, () =>
      updateStoreScoped(wid, { materialIds: ["mat-1"] }, (draft) => {
        draft.materials.get("mat-1")!.enabled = false;
      }),
    );
    assert.equal(injectedConflict, true, "CAS conflict should have been injected");
    assert.equal(res.materials.get("mat-1")?.enabled, false);

    // Verify BOTH mutations persisted cleanly
    resetGlobalStoreState();
    const finalDb = await withD1(d1.db, () => readStore(wid));
    assert.equal(finalDb.materials.find((m) => m.id === "mat-1")?.enabled, false);
    assert.equal(finalDb.offers.find((o) => o.id === "offer-1")?.notes, "Concurrent offer edit");
  });

  it("Migrates legacy store.json and creates missing workspaces cleanly across D1, R2, and local disk", async () => {
    const seedDb = makeLargeWorkspace({ materials: 2, offers: 2, resumes: 1 });
    const legacyJson = JSON.stringify(seedDb);

    // 1. D1 legacy migration
    resetGlobalStoreState();
    const d1Wid = "eeeeeeeeeeeeeeee5555555555555555";
    const d1 = createInstrumentedD1();
    d1.rows.set(`workspaces/${d1Wid}/store.json`, { value: legacyJson, etag: "legacy-etag-1" });
    await withD1(d1.db, () =>
      updateStoreScoped(d1Wid, { materialIds: ["mat-1"] }, (draft) => {
        draft.materials.get("mat-1")!.enabled = false;
      }),
    );
    assert.ok(d1.rows.has(`workspaces/${d1Wid}/manifest.json`), "D1 legacy workspace should migrate to v2");
    assert.equal(d1.rows.has(`workspaces/${d1Wid}/store.json`), false, "D1 legacy store.json should be cleaned up");
    const d1After = await withD1(d1.db, () => readStore(d1Wid));
    assert.equal(d1After.materials.find((m) => m.id === "mat-1")?.enabled, false);

    // 2. R2 legacy migration
    resetGlobalStoreState();
    const r2Wid = "ffffffffffffffff6666666666666666";
    const r2 = createMockR2();
    r2.objects.set(`workspaces/${r2Wid}/store.json`, { text: legacyJson, etag: "r2-legacy-1" });
    await withR2(r2.bucket, () =>
      updateStoreScoped(r2Wid, { offerIds: ["offer-1"] }, (draft) => {
        draft.offers.get("offer-1")!.notes = "R2 migrated note";
      }),
    );
    assert.ok(r2.objects.has(`workspaces/${r2Wid}/manifest.json`), "R2 legacy workspace should migrate to v2");
    const r2After = await withR2(r2.bucket, () => readStore(r2Wid));
    assert.equal(r2After.offers.find((o) => o.id === "offer-1")?.notes, "R2 migrated note");

    // 3. Local filesystem legacy migration + missing workspace creation
    resetGlobalStoreState();
    const localLegacyWid = "11111111111111117777777777777777";
    const localMissingWid = "22222222222222228888888888888888";
    localWorkspacesToClean.push(localLegacyWid, localMissingWid);
    const legacyDir = path.join(process.cwd(), ".offerhunt-data", "workspaces", localLegacyWid);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, "store.json"), legacyJson, "utf-8");

    await updateStoreScoped(localLegacyWid, { materialIds: ["mat-2"] }, (draft) => {
      draft.materials.get("mat-2")!.enabled = false;
    });
    const localLegacyManifest = await readStoreManifest(localLegacyWid);
    assert.equal(localLegacyManifest.storageFormat, "partitioned");
    const localLegacyAfter = await readStore(localLegacyWid);
    assert.equal(localLegacyAfter.materials.find((m) => m.id === "mat-2")?.enabled, false);

    await updateStoreScoped(localMissingWid, { branches: ["profile"] }, (draft) => {
      draft.profile!.name = "Fresh User";
    });
    const localMissingAfter = await readStore(localMissingWid);
    assert.equal(localMissingAfter.profile.name, "Fresh User");
  });

  it("Handles existing v2 manifests lacking profileUpdatedAt and backfills profileUpdatedAt on write", async () => {
    resetGlobalStoreState();
    const wid = "33333333333333339999999999999999";
    const d1 = createInstrumentedD1();
    const seedDb = makeLargeWorkspace({ materials: 5, offers: 5, resumes: 5 });
    await withD1(d1.db, () => writeStore(wid, seedDb));

    // Strip profileUpdatedAt from manifest to simulate pre-change v2 manifest
    const manifestKey = `workspaces/${wid}/manifest.json`;
    const curManifestRow = d1.rows.get(manifestKey)!;
    const strippedManifest = JSON.parse(curManifestRow.value) as Record<string, unknown>;
    delete strippedManifest.profileUpdatedAt;
    d1.rows.set(manifestKey, {
      value: JSON.stringify(strippedManifest),
      etag: "old-v2-manifest-etag",
    });

    resetGlobalStoreState();
    const firstRes = await withD1(d1.db, () =>
      updateStoreScoped(wid, { materialIds: ["mat-1"] }, (draft) => {
        draft.materials.get("mat-1")!.enabled = false;
      }),
    );
    assert.equal(
      firstRes.profileUpdatedAt,
      seedDb.profile.updatedAt,
      "Must return exact profile.updatedAt even when legacy v2 manifest lacked profileUpdatedAt",
    );

    // Subsequent cold toggle must read ONLY 2 rows (manifest + material), NOT profile.json
    resetGlobalStoreState();
    d1.resetMetrics();
    const secondRes = await withD1(d1.db, () =>
      updateStoreScoped(wid, { materialIds: ["mat-1"] }, (draft) => {
        draft.materials.get("mat-1")!.enabled = true;
      }),
    );
    assert.equal(secondRes.profileUpdatedAt, seedDb.profile.updatedAt);
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [`workspaces/${wid}/manifest.json`, `workspaces/${wid}/materials/mat-1.json`].sort(),
    );
  });

  it("Updates warm full wsCache.snapshot in place when ETag matches, and keeps stale snapshot marked stale otherwise", async () => {
    resetGlobalStoreState();
    const wid = "44444444444444440000000000000000";
    const d1 = createInstrumentedD1();
    const seedDb = makeLargeWorkspace({ materials: 5, offers: 5, resumes: 5 });
    await withD1(d1.db, () => writeStore(wid, seedDb));

    // Warm full snapshot in wsCache
    const warmBefore = await withD1(d1.db, () => getStoreSnapshot(wid));
    assert.equal(warmBefore.db.materials.length, 5);

    // 1. Warm matching ETag: updateStoreScoped updates wsCache.snapshot in place (0 extra reads)
    d1.resetMetrics();
    await withD1(d1.db, () =>
      updateStoreScoped(wid, { materialIds: ["mat-1"] }, (draft) => {
        draft.materials.get("mat-1")!.enabled = false;
      }),
    );
    assert.equal(d1.metrics.keysRead.length, 0, "Warm matching snapshot should require 0 D1 reads");
    const warmAfter = getInternalStoreCache()?.byWorkspace.get(wid)?.snapshot as {
      db: OfferHuntDatabase;
    } | null;
    assert.ok(warmAfter, "Warm full snapshot must remain populated");
    assert.equal(warmAfter!.db.materials.length, 5, "Warm snapshot must remain strictly full");
    assert.equal(warmAfter!.db.offers.length, 5, "Warm snapshot must remain strictly full");
    assert.equal(warmAfter!.db.materials.find((m) => m.id === "mat-1")?.enabled, false);

    // 2. Stale warm snapshot (external D1 write changed manifest ETag):
    //    mark lastCheckedAt = 0 so resolveStoreReadState checks D1, detects changed ETag,
    //    commits targeted delta, and leaves snapshot stale without hydrating untouched keys.
    const manifestKey = `workspaces/${wid}/manifest.json`;
    const mRow = d1.rows.get(manifestKey)!;
    d1.rows.set(manifestKey, { value: mRow.value, etag: "external-etag-bump" });
    getInternalStoreCache()!.byWorkspace.get(wid)!.lastCheckedAt = 0;

    d1.resetMetrics();
    await withD1(d1.db, () =>
      updateStoreScoped(wid, { materialIds: ["mat-2"] }, (draft) => {
        draft.materials.get("mat-2")!.enabled = false;
      }),
    );
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [`workspaces/${wid}/manifest.json`, `workspaces/${wid}/materials/mat-2.json`].sort(),
    );
    assert.equal(
      getInternalStoreCache()!.byWorkspace.get(wid)!.lastCheckedAt,
      0,
      "Stale warm snapshot must stay marked stale after out-of-band targeted commit",
    );
  });

  it("Preserves and incrementally maintains lean offers-index and resumes-index across unrelated, cold, and warm scoped mutations", async () => {
    resetGlobalStoreState();
    const wid = "55555555555555551111111111111111";
    const d1 = createInstrumentedD1();
    const seedDb = makeLargeWorkspace({ materials: 5, offers: 8, resumes: 6 });
    await withD1(d1.db, () => writeStore(wid, seedDb));

    const manifestKey = `workspaces/${wid}/manifest.json`;
    const playbookKey = `workspaces/${wid}/latestPlaybook.json`;
    const offersIndexKey = `workspaces/${wid}/offers-index.json`;
    const resumesIndexKey = `workspaces/${wid}/resumes-index.json`;
    const initialManifest = JSON.parse(d1.rows.get(manifestKey)!.value) as {
      offersIndex?: string;
      resumesIndex?: string;
    };
    assert.ok(initialManifest.offersIndex, "Initial writeStore must materialize offersIndex");
    assert.ok(initialManifest.resumesIndex, "Initial writeStore must materialize resumesIndex");

    // 1. Unrelated cold scoped mutation (toggle material) preserves both index tokens with 0 index reads
    resetGlobalStoreState();
    d1.resetMetrics();
    await withD1(d1.db, () =>
      updateStoreScoped(wid, { materialIds: ["mat-1"] }, (draft) => {
        draft.materials.get("mat-1")!.enabled = false;
      }),
    );
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [manifestKey, `workspaces/${wid}/materials/mat-1.json`].sort(),
    );
    const afterMatManifest = JSON.parse(d1.rows.get(manifestKey)!.value) as {
      offersIndex?: string;
      resumesIndex?: string;
    };
    assert.equal(afterMatManifest.offersIndex, initialManifest.offersIndex);
    assert.equal(afterMatManifest.resumesIndex, initialManifest.resumesIndex);

    // 2. Cold update_offer updates offers-index.json without reading other offers or resumes-index.json
    resetGlobalStoreState();
    d1.resetMetrics();
    const updateOfferReq = makeAuthedRequest("http://localhost/api/store", wid, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "update_offer",
        id: "offer-2",
        stage: "interview",
        notes: "Onsite scheduled",
      }),
    });
    const updateOfferRes = await withD1(d1.db, () => storePost(updateOfferReq));
    assert.equal(updateOfferRes.status, 200);
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [manifestKey, offersIndexKey, `workspaces/${wid}/offers/offer-2.json`].sort(),
    );

    // Cold scoped read of offers must hit offers-index.json (selecting offer-1 only) and reflect offer-2 stage & notes
    const parseScoped = <T,>(
      res: Awaited<ReturnType<typeof getScopedStorePayload>>,
    ): T => {
      assert.equal(res.notModified, false);
      return JSON.parse(res.body.toString("utf-8")) as T;
    };

    resetGlobalStoreState();
    d1.resetMetrics();
    const scopedOffersAfterEdit = parseScoped<{
      offers?: Array<{ id: string; stage: string; notes: string }>;
    }>(await withD1(d1.db, () => getScopedStorePayload(wid, "offers")));
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [playbookKey, manifestKey, offersIndexKey, `workspaces/${wid}/offers/offer-1.json`].sort(),
    );
    const editedOffer = scopedOffersAfterEdit.offers?.find((o) => o.id === "offer-2");
    assert.equal(editedOffer?.stage, "interview");
    assert.equal(editedOffer?.notes, "Onsite scheduled");

    // 3. Cold delete_offer and delete_generated_resume keep both indexes accurate
    resetGlobalStoreState();
    d1.resetMetrics();
    const delOfferReq = makeAuthedRequest("http://localhost/api/store", wid, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete_offer", id: "offer-3" }),
    });
    assert.equal((await withD1(d1.db, () => storePost(delOfferReq))).status, 200);
    assert.deepEqual(d1.metrics.keysRead.sort(), [manifestKey, offersIndexKey].sort());

    resetGlobalStoreState();
    d1.resetMetrics();
    const delResumeReq = makeAuthedRequest("http://localhost/api/store", wid, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete_generated_resume", id: "res-2" }),
    });
    assert.equal((await withD1(d1.db, () => storePost(delResumeReq))).status, 200);
    assert.deepEqual(d1.metrics.keysRead.sort(), [manifestKey, resumesIndexKey].sort());

    resetGlobalStoreState();
    d1.resetMetrics();
    const scopedOffersAfterDel = parseScoped<{ offers?: Array<{ id: string }> }>(
      await withD1(d1.db, () => getScopedStorePayload(wid, "offers")),
    );
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [playbookKey, manifestKey, offersIndexKey, `workspaces/${wid}/offers/offer-1.json`].sort(),
    );
    assert.equal(scopedOffersAfterDel.offers?.length, 7);
    assert.equal(scopedOffersAfterDel.offers?.some((o) => o.id === "offer-3"), false);

    resetGlobalStoreState();
    d1.resetMetrics();
    const scopedResumesAfterDel = parseScoped<{ generatedResumes?: Array<{ id: string }> }>(
      await withD1(d1.db, () => getScopedStorePayload(wid, "resumes")),
    );
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [manifestKey, resumesIndexKey, `workspaces/${wid}/resumes/from-offer-offer-1.json`].sort(),
    );
    assert.equal(scopedResumesAfterDel.generatedResumes?.length, 5);
    assert.equal(
      scopedResumesAfterDel.generatedResumes?.some((r) => r.id === "res-2"),
      false,
    );

    // 4. Warm updateStoreScoped offer edit updates offers-index.json with 0 D1 reads
    await withD1(d1.db, () => getStoreSnapshot(wid));
    d1.resetMetrics();
    await withD1(d1.db, () =>
      updateStoreScoped(wid, { offerIds: ["offer-1"] }, (draft) => {
        draft.offers.get("offer-1")!.stage = "offer";
      }),
    );
    assert.equal(d1.metrics.keysRead.length, 0);

    resetGlobalStoreState();
    d1.resetMetrics();
    const scopedOffersAfterWarm = parseScoped<{ offers?: Array<{ id: string; stage: string }> }>(
      await withD1(d1.db, () => getScopedStorePayload(wid, "offers", { selectedId: "offer-2" })),
    );
    assert.deepEqual(
      d1.metrics.keysRead.sort(),
      [playbookKey, manifestKey, offersIndexKey, `workspaces/${wid}/offers/offer-2.json`].sort(),
    );
    assert.equal(scopedOffersAfterWarm.offers?.find((o) => o.id === "offer-1")?.stage, "offer");
  });

  it("Persists direct draft.profile reassignment in updateStoreScoped on missing workspaces", async () => {
    resetGlobalStoreState();
    const wid = "66666666666666662222222222222222";
    const d1 = createInstrumentedD1();

    await withD1(d1.db, () =>
      updateStoreScoped(wid, { branches: ["profile"] }, (draft) => {
        draft.profile = {
          ...draft.profile!,
          name: "Reassigned User",
          education: "CS M.S.",
        };
      }),
    );

    resetGlobalStoreState();
    const after = await withD1(d1.db, () => readStore(wid));
    assert.equal(after.profile.name, "Reassigned User");
    assert.equal(after.profile.education, "CS M.S.");
  });
});
