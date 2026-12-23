import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { GET as storeGet, POST as storePost } from "@/app/api/store/route";
import { POST as materialsPost } from "@/app/api/materials/route";
import { POST as tailorOfferPost } from "@/app/api/tailor-offer/route";
import {
  AVATAR_PLACEHOLDER,
  hasAvatarSource,
  hydrateAvatarHtml,
} from "@/lib/avatar-placeholder";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import {
  MemoryRateLimitBackend,
  resetLocalRateLimitStore,
  setRateLimitBackend,
} from "@/lib/security/rate-limit";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import {
  areMediaValuesEqual,
  buildAvatarMediaUrl,
  deleteStore,
  projectClientOffer,
  projectClientProfile,
  readStore,
  resolveWorkspaceBlob,
  writeStore,
  type MaterialItem,
  type OfferHuntDatabase,
  type StoredOfferRecord,
} from "@/lib/storage/db";
import { renderOfferHunterHtml } from "@/lib/templates/offerhunter-renderer";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const TEST_AUTH_SECRET = "test-lazy-blob-resolution-secret-32chars!!";

const VALID_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const VALID_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const INERT_SVG_UTF8 =
  "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";

function setCfContext(env: Record<string, unknown> | undefined) {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (env) {
    g[CF_CONTEXT_SYMBOL] = { env };
  } else {
    delete g[CF_CONTEXT_SYMBOL];
  }
}

function clearStoreCache() {
  const g = globalThis as typeof globalThis & { __offerhuntStoreCache?: unknown };
  delete g.__offerhuntStoreCache;
}

function cookieFor(workspaceId: string): string {
  return buildWorkspaceCookieHeader({ workspaceId, isNew: true })!.split(";")[0]!;
}

function makePngDataUrl(rawBytes: Buffer): string {
  return `data:image/png;base64,${rawBytes.toString("base64")}`;
}

function makeJpegDataUrl(rawBytes: Buffer): string {
  return `data:image/jpeg;base64,${rawBytes.toString("base64")}`;
}

function createInstrumentedMockD1() {
  const rows = new Map<string, { value: string; etag: string; updated_at: number }>();
  const readHops: Array<{ sql: string; keys: string[]; bytes: number }> = [];
  const writtenKeys: string[] = [];
  const deletedKeys: string[] = [];

  function executeRun(sql: string, args: unknown[]) {
    const norm = sql.replace(/\s+/g, " ").trim();
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key >= ? AND key < ?")) {
      const [start, end] = args as [string, string];
      let changes = 0;
      for (const k of [...rows.keys()]) {
        if (k >= start && k < end) {
          rows.delete(k);
          deletedKeys.push(k);
          changes++;
        }
      }
      return { success: true, meta: { changes } };
    }
    if (norm.startsWith("INSERT OR IGNORE")) {
      const [key, value, etag, updatedAt] = args as [string, string, string, number];
      if (rows.has(key)) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag, updated_at: updatedAt });
      writtenKeys.push(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?)",
      )
    ) {
      const [key, value, etag, updatedAt, manifestKey] = args as [
        string,
        string,
        string,
        number,
        string,
      ];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag, updated_at: updatedAt });
      writtenKeys.push(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, value, etag, updatedAt, manifestKey, expectedEtag] = args as [
        string,
        string,
        string,
        number,
        string,
        string,
      ];
      const manifest = rows.get(manifestKey);
      if (!manifest || manifest.etag !== expectedEtag) {
        return { success: true, meta: { changes: 0 } };
      }
      rows.set(key, { value, etag, updated_at: updatedAt });
      writtenKeys.push(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (norm.startsWith("UPDATE kv_blobs")) {
      const [value, etag, updatedAt, key, expectedEtag] = args as [
        string,
        string,
        number,
        string,
        string,
      ];
      const existing = rows.get(key);
      if (!existing || existing.etag !== expectedEtag) {
        return { success: true, meta: { changes: 0 } };
      }
      rows.set(key, { value, etag, updated_at: updatedAt });
      writtenKeys.push(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (norm.startsWith("INSERT INTO kv_blobs")) {
      const [key, value, etag, updatedAt] = args as [string, string, string, number];
      rows.set(key, { value, etag, updated_at: updatedAt });
      writtenKeys.push(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (
      norm.startsWith(
        "DELETE FROM kv_blobs WHERE key = ? AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, manifestKey, expectedEtag] = args as [string, string, string];
      const manifest = rows.get(manifestKey);
      if (!manifest || manifest.etag !== expectedEtag) {
        return { success: true, meta: { changes: 0 } };
      }
      const existed = rows.delete(key);
      if (existed) deletedKeys.push(key);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }
    if (norm.startsWith("DELETE FROM kv_blobs")) {
      const key = String(args[0]);
      const existed = rows.delete(key);
      if (existed) deletedKeys.push(key);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }
    return { success: true, meta: { changes: 0 } };
  }

  return {
    rows,
    readHops,
    writtenKeys,
    deletedKeys,
    get allReadKeys() {
      return readHops.flatMap((h) => h.keys);
    },
    get readBlobKeys() {
      return readHops.flatMap((h) => h.keys).filter((k) => k.includes("/blobs/"));
    },
    get totalReadBytes() {
      return readHops.reduce((sum, h) => sum + h.bytes, 0);
    },
    resetTracking() {
      readHops.length = 0;
      writtenKeys.length = 0;
      deletedKeys.length = 0;
    },
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          boundArgs = args;
          return stmt;
        },
        async first<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm.includes("CASE WHEN etag = ? THEN NULL ELSE value END")) {
            const [knownEtag, key] = boundArgs as [string, string];
            const row = rows.get(key);
            const returnedVal = row && row.etag !== knownEtag ? row.value : null;
            readHops.push({
              sql: norm,
              keys: [key],
              bytes: returnedVal ? Buffer.byteLength(returnedVal, "utf-8") : 0,
            });
            if (!row) return null;
            return { etag: row.etag, value: returnedVal } as T;
          }
          const key = String(boundArgs[0]);
          const row = rows.get(key);
          readHops.push({
            sql: norm,
            keys: [key],
            bytes: row && norm.includes("SELECT value") ? Buffer.byteLength(row.value, "utf-8") : 0,
          });
          if (!row) return null;
          if (norm.includes("SELECT value, etag")) {
            return { value: row.value, etag: row.etag } as T;
          }
          return { etag: row.etag } as T;
        },
        async all<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm.startsWith("SELECT key, value, etag FROM kv_blobs WHERE key IN")) {
            const keys = boundArgs as string[];
            const results: Array<{ key: string; value: string; etag: string }> = [];
            let bytes = 0;
            for (const k of keys) {
              const row = rows.get(k);
              if (row) {
                results.push({ key: k, value: row.value, etag: row.etag });
                bytes += Buffer.byteLength(row.value, "utf-8");
              }
            }
            readHops.push({ sql: norm, keys: [...keys], bytes });
            return { results: results as T[] };
          }
          return { results: [] as T[] };
        },
        async run() {
          return executeRun(sql, boundArgs);
        },
        _exec() {
          return executeRun(sql, boundArgs);
        },
      };
      return stmt;
    },
    async batch(statements: Array<{ _exec: () => { success: boolean; meta: { changes: number } } }>) {
      return statements.map((s) => s._exec());
    },
  };
}

function makeOffer(id: string, thumbnail: string, now = 1_700_000_000_000): StoredOfferRecord {
  return {
    id,
    company: `Company ${id}`,
    role: "Staff Frontend Engineer",
    location: "Shanghai",
    source: "Boss",
    sourceKind: "posting",
    sourceUrl: `https://example.com/jobs/${id}`,
    companyUrl: `https://company-${id}.example.com`,
    tier: "A",
    matchScore: 90,
    missingGaps: [],
    jdHighlights: ["TypeScript", "Next.js", "Performance"],
    aestheticDna: {
      vibe: "Modern Editorial",
      primaryColor: "#111111",
      secondaryColor: "#2563eb",
      backgroundColor: "#ffffff",
      inkColor: "#111111",
      fontStyle: "sans",
      fontDetected: "Inter",
      copyTone: "concise",
      visualSignals: ["clean grid"],
      inspectedUrl: `https://company-${id}.example.com`,
      liveInspected: true,
      website: {
        capturedAt: now,
        headingColor: "#111111",
        thumbnail,
        alignment: "left",
        density: "regular",
        structure: "columns",
        radius: 8,
        headingWeight: 600,
        titleScale: 1.2,
        divider: "hairline",
      },
    },
    tailoredResume: {
      adaptationNotes: ["Focus on performance"],
      highlight: "Built fast web systems",
      oneLineIntro: "Frontend architect",
      projects: [],
      markdown: "# Alex Chen\n## Experience\n- Reduced latency by 60%",
      html: `<html><body><img src="${AVATAR_PLACEHOLDER}" alt="avatar" /><h1>Alex Chen</h1></body></html>`,
    },
    outreach: {
      bossGreeting: "Hi there",
      coldEmailSubject: "Application",
      coldEmailBody: "Hello",
      applyChannel: "Web",
    },
    stage: "saved",
    notes: "",
    savedAt: now,
    updatedAt: now,
    huntQuery: "frontend",
  };
}

function make26BlobFixture(now = 1_700_000_000_000): {
  db: OfferHuntDatabase;
  avatarDataUrl: string;
  materialImageById: Map<string, string>;
  offerThumbnailById: Map<string, string>;
} {
  // 1 avatar (~180 KiB base64) + 15 material images (~150 KiB each) + 10 offer thumbnails (~150 KiB each)
  // = 26 distinct blobs totaling ~4.0 MiB in storage
  const avatarDataUrl = makePngDataUrl(randomBytes(135 * 1024));
  const materialImageById = new Map<string, string>();
  const offerThumbnailById = new Map<string, string>();

  const materials: MaterialItem[] = [
    {
      id: "mat-avatar",
      name: "avatar.png",
      format: "image",
      sizeBytes: 135 * 1024,
      extractedText: "[人像头像照片]",
      dataUrl: avatarDataUrl,
      enabled: true,
      addedAt: now,
    },
  ];
  for (let i = 1; i <= 15; i++) {
    const id = `mat-img-${i}`;
    const dataUrl = makeJpegDataUrl(randomBytes(115 * 1024));
    materialImageById.set(id, dataUrl);
    materials.push({
      id,
      name: `screenshot-${i}.jpg`,
      format: "image",
      sizeBytes: 115 * 1024,
      extractedText: `Screenshot ${i} summary`,
      dataUrl,
      enabled: true,
      addedAt: now + i,
    });
  }

  const offers: StoredOfferRecord[] = [];
  for (let i = 1; i <= 10; i++) {
    const id = `off-${i}`;
    const thumb = makeJpegDataUrl(randomBytes(115 * 1024));
    offerThumbnailById.set(id, thumb);
    offers.push(makeOffer(id, thumb, now + i));
  }

  const db: OfferHuntDatabase = {
    profile: {
      name: "Alex Chen",
      contact: "alex@example.com",
      education: "CS B.S.",
      avatarUrl: avatarDataUrl,
      targetRoles: ["Frontend Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/alex" }],
      skills: ["TypeScript", "React", "Next.js"],
      experiences: [
        {
          id: "exp-1",
          company: "Nebula",
          role: "Staff Engineer",
          period: "2023-2026",
          projectName: "Edge Platform",
          situation: "High cold-start latency",
          task: "Eliminate eager blob hydration",
          action: ["Implemented lazy on-demand blob resolution"],
          result: "Cut cold bootstrap read volume by 95%",
          gaps: [],
        },
      ],
      facts: [{ id: "f-1", question: "Location", answer: "Shanghai", addedAt: now }],
      preferences: ["Minimal"],
      completeness: 90,
      missingSlots: [],
      updatedAt: now,
    },
    materials,
    dialog: [{ id: "d-1", role: "user", content: "Hello", timestamp: now }],
    generatedResumes: [
      {
        id: "res-1",
        targetRole: "Frontend Engineer",
        style: "offerhunter",
        highlight: "Performance",
        html: `<html><body><img src="${AVATAR_PLACEHOLDER}" /><h1>Alex Chen</h1></body></html>`,
        markdown: "# Alex Chen\n## Experience\n- Reduced latency by 95%",
        latex: "\\documentclass{article}",
        createdAt: now,
      },
    ],
    offers,
    latestPlaybook: null,
  };

  return { db, avatarDataUrl, materialImageById, offerThumbnailById };
}

describe("Lazy on-demand blob resolution in storage layer", () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

  beforeEach(() => {
    process.env.OFFERHUNT_AUTH_SECRET = TEST_AUTH_SECRET;
    clearStoreCache();
    resetLocalRateLimitStore();
    setRateLimitBackend(new MemoryRateLimitBackend());
  });

  afterEach(() => {
    setRateLimitBackend(null);
    resetLocalRateLimitStore();
    clearStoreCache();
    setCfContext(undefined);
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
  });

  it("cold GET /api/store?scope=bootstrap on 26-blob fixture completes in 2 hops with 0 blob reads and ~95% byte reduction", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobbench0000001";
    const { db, avatarDataUrl } = make26BlobFixture();

    await writeStore(wid, db);

    const storedBlobKeys = [...mockD1.rows.keys()].filter((k) =>
      k.startsWith(`workspaces/${wid}/blobs/`),
    );
    assert.equal(storedBlobKeys.length, 26, "Expected 26 distinct externalized blob keys");
    const totalBlobBytesInStorage = storedBlobKeys.reduce(
      (sum, k) => sum + Buffer.byteLength(mockD1.rows.get(k)!.value, "utf-8"),
      0,
    );
    assert.ok(
      totalBlobBytesInStorage > 3.5 * 1024 * 1024,
      `Expected > 3.5 MiB stored blobs, got ${totalBlobBytesInStorage}`,
    );

    // Simulate cold Worker isolate
    clearStoreCache();
    mockD1.resetTracking();

    const res = await storeGet(
      new Request("http://127.0.0.1:3000/api/store?scope=bootstrap", {
        headers: { cookie: cookieFor(wid) },
      }),
    );
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    const json = JSON.parse(bodyText) as {
      scope: string;
      profile: { avatarUrl?: string };
      materials: Array<{ id: string; hasImage?: boolean; imageUrl?: string; isAvatar?: boolean }>;
    };

    // Regression assertions: exactly 2 storage hops (manifest + entities), 0 blob reads
    assert.equal(mockD1.readHops.length, 2, `Expected 2 D1 hops, got ${mockD1.readHops.length}`);
    assert.deepEqual(mockD1.readBlobKeys, [], "Cold bootstrap must read 0 blobs/* keys");
    assert.ok(
      mockD1.totalReadBytes < 250 * 1024,
      `Expected total D1 bytes read < 250 KiB, got ${mockD1.totalReadBytes}`,
    );

    // Never leak offerhunt-blob:// or data:image/ to browser clients
    assert.equal(bodyText.includes("offerhunt-blob://"), false);
    assert.equal(bodyText.includes("data:image/"), false);

    // Stable avatar media URL derived from SHA-256 prefix matches warm buildAvatarMediaUrl
    const expectedAvatarHash = createHash("sha256").update(avatarDataUrl, "utf-8").digest("hex");
    assert.equal(
      json.profile.avatarUrl,
      `/api/store?media=avatar&v=${expectedAvatarHash.slice(0, 12)}`,
    );
    assert.equal(json.profile.avatarUrl, buildAvatarMediaUrl(avatarDataUrl));
    assert.equal(json.materials.find((m) => m.id === "mat-avatar")?.isAvatar, true);
    assert.equal(json.materials.find((m) => m.id === "mat-img-1")?.hasImage, true);

    await deleteStore(wid);
  });

  it("cold non-media mutations (update_profile_basic, save_resume_markdown) read 0 blobs and preserve blob refs", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobmutate000001";
    const { db, avatarDataUrl } = make26BlobFixture();
    await writeStore(wid, db);
    const expectedAvatarRef = `offerhunt-blob://${createHash("sha256").update(avatarDataUrl, "utf-8").digest("hex")}`;

    // 1. Cold update_profile_basic
    clearStoreCache();
    mockD1.resetTracking();
    const profileRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: cookieFor(wid), "content-type": "application/json" },
        body: JSON.stringify({
          action: "update_profile_basic",
          targetRoles: ["Principal Engineer"],
        }),
      }),
    );
    assert.equal(profileRes.status, 200);
    assert.deepEqual(mockD1.readBlobKeys, [], "update_profile_basic must read 0 blobs/* keys");
    assert.deepEqual(
      mockD1.writtenKeys.filter((k) => k.includes("/blobs/")),
      [],
      "update_profile_basic must write 0 blobs/* keys",
    );
    const storedProfileAfter = JSON.parse(
      mockD1.rows.get(`workspaces/${wid}/profile.json`)!.value,
    ) as { avatarUrl?: string; targetRoles: string[] };
    assert.equal(storedProfileAfter.avatarUrl, expectedAvatarRef);
    assert.deepEqual(storedProfileAfter.targetRoles, ["Principal Engineer"]);

    // 2. Cold save_resume_markdown
    clearStoreCache();
    mockD1.resetTracking();
    const resumeRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: cookieFor(wid), "content-type": "application/json" },
        body: JSON.stringify({
          action: "save_resume_markdown",
          id: "res-1",
          markdown: "# Alex Chen\n- 亮点：Edge Systems\n## 经历\n- Built lazy blob loader",
        }),
      }),
    );
    assert.equal(resumeRes.status, 200);
    assert.deepEqual(mockD1.readBlobKeys, [], "save_resume_markdown must read 0 blobs/* keys");
    const resumePatch = (await resumeRes.json()) as { patch: { html: string } };
    assert.equal(resumePatch.patch.html.includes(AVATAR_PLACEHOLDER), true);
    assert.equal(resumePatch.patch.html.includes("offerhunt-blob://"), false);
  });

  it("media endpoints fetch at most 1 blob key on cold isolate, validate ETag/304, and hit blobCache on repeat reads", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobmedia0000001";
    const { db, avatarDataUrl, materialImageById, offerThumbnailById } = make26BlobFixture();
    await writeStore(wid, db);

    const cases: Array<{ url: string; expectedDataUrl: string; expectedMime: string }> = [
      {
        url: "http://127.0.0.1:3000/api/store?media=avatar",
        expectedDataUrl: avatarDataUrl,
        expectedMime: "image/png",
      },
      {
        url: "http://127.0.0.1:3000/api/store?media=material&id=mat-avatar",
        expectedDataUrl: avatarDataUrl,
        expectedMime: "image/png",
      },
      {
        url: "http://127.0.0.1:3000/api/store?media=material&id=mat-img-3",
        expectedDataUrl: materialImageById.get("mat-img-3")!,
        expectedMime: "image/jpeg",
      },
      {
        url: "http://127.0.0.1:3000/api/store?media=offer-thumbnail&id=off-4",
        expectedDataUrl: offerThumbnailById.get("off-4")!,
        expectedMime: "image/jpeg",
      },
    ];

    for (const c of cases) {
      clearStoreCache();
      mockD1.resetTracking();

      const res = await storeGet(new Request(c.url, { headers: { cookie: cookieFor(wid) } }));
      assert.equal(res.status, 200, `Expected 200 for ${c.url}`);
      assert.equal(res.headers.get("content-type"), c.expectedMime);
      assert.equal(
        mockD1.readBlobKeys.length,
        1,
        `Expected exactly 1 blob key read on cold ${c.url}, got ${mockD1.readBlobKeys.length}`,
      );
      const expectedBytes = Buffer.from(c.expectedDataUrl.split(",")[1]!, "base64");
      const bodyBytes = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(bodyBytes, expectedBytes);

      const etag = res.headers.get("etag");
      assert.ok(etag);

      // Repeat request on warm isolate hits blobCache (0 blob reads) and supports 304
      mockD1.resetTracking();
      const warmRes = await storeGet(
        new Request(c.url, {
          headers: { cookie: cookieFor(wid), "if-none-match": etag },
        }),
      );
      assert.equal(warmRes.status, 304);
      assert.equal(mockD1.readBlobKeys.length, 0, "Warm media request should hit blobCache");
    }
  });

  it("handles set_avatar (materialId, raw avatarUrl dedup, invalid SVG rejection, clear) on cold isolate", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobavatar000001";
    const altPng = makePngDataUrl(Buffer.from("another-valid-png-payload-123456"));

    const seed: OfferHuntDatabase = {
      profile: {
        name: "Tester",
        contact: "t@example.com",
        education: "CS",
        avatarUrl: VALID_PNG,
        targetRoles: [],
        links: [],
        skills: [],
        experiences: [],
        facts: [],
        preferences: [],
        completeness: 30,
        missingSlots: [],
        updatedAt: 1000,
      },
      materials: [
        {
          id: "mat-png-1",
          name: "one.png",
          format: "image",
          sizeBytes: 100,
          extractedText: "",
          dataUrl: VALID_PNG,
          enabled: true,
          addedAt: 1000,
        },
        {
          id: "mat-png-2",
          name: "two.png",
          format: "image",
          sizeBytes: 100,
          extractedText: "",
          dataUrl: altPng,
          enabled: true,
          addedAt: 1001,
        },
        {
          id: "mat-svg",
          name: "legacy.svg",
          format: "image",
          sizeBytes: 100,
          extractedText: "",
          dataUrl: INERT_SVG_UTF8,
          enabled: true,
          addedAt: 1002,
        },
      ],
      dialog: [],
      generatedResumes: [],
      offers: [],
      latestPlaybook: null,
    };
    await writeStore(wid, seed);

    // 1. Cold set_avatar via legacy SVG materialId -> resolves 1 blob, rejects with 400
    clearStoreCache();
    mockD1.resetTracking();
    const svgRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: cookieFor(wid), "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", materialId: "mat-svg" }),
      }),
    );
    assert.equal(svgRes.status, 400);
    assert.equal(mockD1.readBlobKeys.length, 1);

    // 2. Cold set_avatar via valid materialId (mat-png-2) -> resolves 1 blob, succeeds, deduplicates mat-png-2
    clearStoreCache();
    mockD1.resetTracking();
    const matRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: cookieFor(wid), "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", materialId: "mat-png-2" }),
      }),
    );
    assert.equal(matRes.status, 200);
    assert.equal(mockD1.readBlobKeys.length, 1);
    const matJson = (await matRes.json()) as { patch: { materialId?: string; avatarUrl?: string } };
    assert.equal(matJson.patch.materialId, "mat-png-2");
    assert.equal(matJson.patch.avatarUrl, buildAvatarMediaUrl(altPng));

    // 3. Cold set_avatar via raw VALID_PNG matching unhydrated offerhunt-blob:// mat-png-1 -> matches & deduplicates
    clearStoreCache();
    mockD1.resetTracking();
    const rawRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: cookieFor(wid), "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: VALID_PNG }),
      }),
    );
    assert.equal(rawRes.status, 200);
    assert.equal(mockD1.readBlobKeys.length, 0, "Raw avatar upload should not read any blobs");
    const rawJson = (await rawRes.json()) as { patch: { materialId?: string } };
    assert.equal(rawJson.patch.materialId, "mat-png-1");
    const afterRaw = await readStore(wid);
    assert.equal(afterRaw.materials.find((m) => m.id === "mat-png-1")?.dataUrl, AVATAR_PLACEHOLDER);

    // 4. Cold clear avatar -> 0 blob reads, restores blob ref onto mat-png-1
    clearStoreCache();
    mockD1.resetTracking();
    const clearRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: cookieFor(wid), "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: null }),
      }),
    );
    assert.equal(clearRes.status, 200);
    assert.equal(mockD1.readBlobKeys.length, 0);
    const afterClear = await readStore(wid);
    assert.equal(afterClear.profile.avatarUrl, undefined);
    const restoredRef = afterClear.materials.find((m) => m.id === "mat-png-1")?.dataUrl;
    assert.ok(restoredRef?.startsWith("offerhunt-blob://"));
    assert.equal(await resolveWorkspaceBlob(wid, restoredRef), VALID_PNG);
  });

  it("writeStore() preserves previously externalized blobs across replacePrefix and cold reload", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobwrite0000001";
    const { db, avatarDataUrl, materialImageById, offerThumbnailById } = make26BlobFixture();
    await writeStore(wid, db);

    // Cold read returns unhydrated offerhunt-blob:// references
    clearStoreCache();
    const coldDb = await readStore(wid);
    assert.ok(coldDb.profile.avatarUrl?.startsWith("offerhunt-blob://"));
    assert.ok(coldDb.offers[0]!.aestheticDna.website?.thumbnail?.startsWith("offerhunt-blob://"));

    // Full-workspace writeStore() with unhydrated refs must resolve & rewrite all blobs before replacePrefix
    await writeStore(wid, {
      ...coldDb,
      profile: { ...coldDb.profile, name: "Alex Chen Updated" },
    });

    // Cold reload and resolve blobs -> zero data loss
    clearStoreCache();
    const reloaded = await readStore(wid);
    assert.equal(reloaded.profile.name, "Alex Chen Updated");
    assert.equal(await resolveWorkspaceBlob(wid, reloaded.profile.avatarUrl), avatarDataUrl);
    assert.equal(
      await resolveWorkspaceBlob(wid, reloaded.materials.find((m) => m.id === "mat-img-5")?.dataUrl),
      materialImageById.get("mat-img-5"),
    );
    assert.equal(
      await resolveWorkspaceBlob(
        wid,
        reloaded.offers.find((o) => o.id === "off-7")?.aestheticDna.website?.thumbnail,
      ),
      offerThumbnailById.get("off-7"),
    );
  });

  it("POST /api/materials portrait auto-avatar works on cold workspace and deduplicates cleanly", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobmatpost00001";
    const prevApiKey = process.env.OPENAI_API_KEY;
    const origFetch = globalThis.fetch;

    process.env.OPENAI_API_KEY = "test-key";
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "[PORTRAIT_AVATAR]" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    try {
      const formData = new FormData();
      formData.append(
        "files",
        new File([VALID_PNG_BYTES], "portrait.png", { type: "image/png" }),
      );
      const res = await materialsPost(
        new Request("http://127.0.0.1:3000/api/materials", {
          method: "POST",
          headers: { cookie: cookieFor(wid) },
          body: formData,
        }),
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { patch: { avatarUrl?: string } };
      assert.equal(json.patch.avatarUrl, buildAvatarMediaUrl(VALID_PNG));

      // Cold reload serves the portrait via /api/store?media=avatar
      clearStoreCache();
      const mediaRes = await storeGet(
        new Request("http://127.0.0.1:3000/api/store?media=avatar", {
          headers: { cookie: cookieFor(wid) },
        }),
      );
      assert.equal(mediaRes.status, 200);
      assert.deepEqual(Buffer.from(await mediaRes.arrayBuffer()), VALID_PNG_BYTES);
    } finally {
      globalThis.fetch = origFetch;
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
    }
  });

  it("POST /api/tailor-offer resolves only the target offer thumbnail blob before calling vision model", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobtailor000001";
    const { db, offerThumbnailById } = make26BlobFixture();
    await writeStore(wid, db);

    const prevApiKey = process.env.OPENAI_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.OPENAI_API_KEY = "test-key";

    const visionImageUrls: string[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.includes("image_url")) {
        const parsed = JSON.parse(bodyStr) as {
          messages: Array<{ content: unknown }>;
        };
        for (const msg of parsed.messages) {
          if (Array.isArray(msg.content)) {
            for (const part of msg.content as Array<{ type?: string; image_url?: { url?: string } }>) {
              if (part.type === "image_url" && part.image_url?.url) {
                visionImageUrls.push(part.image_url.url);
              }
            }
          }
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "```css\n.resume-sheet { color: #111; }\n```" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  matchScore: 95,
                  whyMatch: "Strong fit",
                  jdHighlights: ["TypeScript"],
                  missingGaps: [],
                  tailoringNotes: ["Emphasize perf"],
                  candidateHighlight: "Staff Frontend Engineer",
                  oneLineIntro: "Builds fast web apps",
                  projects: [],
                  bossGreeting: "Hello",
                  coldEmailSubject: "Staff Frontend Engineer",
                  coldEmailBody: "Hi team",
                  applyChannel: "Web",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      clearStoreCache();
      mockD1.resetTracking();

      const res = await tailorOfferPost(
        new Request("http://127.0.0.1:3000/api/tailor-offer", {
          method: "POST",
          headers: { cookie: cookieFor(wid), "content-type": "application/json" },
          body: JSON.stringify({ offerId: "off-3" }),
        }),
      );
      assert.equal(res.status, 200);
      const resultJson = (await res.json()) as {
        patch: { action: string; offer?: { id: string; aestheticDna?: { website?: { thumbnail?: string } } } };
      };
      assert.equal(resultJson.patch.action, "tailor_offer");
      assert.equal(resultJson.patch.offer?.id, "off-3");
      assert.equal(
        resultJson.patch.offer?.aestheticDna?.website?.thumbnail?.startsWith("offerhunt-blob://"),
        false,
      );

      // Only 1 blob key (off-3 thumbnail) was fetched out of 26 blobs
      assert.equal(
        mockD1.readBlobKeys.length,
        1,
        `Expected 1 blob read in tailor-offer, got ${mockD1.readBlobKeys.length}`,
      );
      // Vision model received decoded data:image/jpeg, NEVER offerhunt-blob://
      assert.equal(visionImageUrls.length, 1);
      assert.equal(visionImageUrls[0], offerThumbnailById.get("off-3"));
      assert.equal(visionImageUrls[0]!.startsWith("offerhunt-blob://"), false);
    } finally {
      globalThis.fetch = origFetch;
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
    }
  });

  it("POST /api/design-resume visual self-inspection resolves only the profile avatar blob before hydrateAvatarHtml", async () => {
    const mockD1 = createInstrumentedMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazyblobdesign000001";
    const { db, avatarDataUrl } = make26BlobFixture();
    await writeStore(wid, db);

    const prevApiKey = process.env.OPENAI_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.OPENAI_API_KEY = "test-key";

    let capturedCandidateHtml = "";
    const captureMock = mock.module("@/lib/tools/website-capture", {
      namedExports: {
        captureWebsite: async () => null,
        renderResumeForVisualCheck: async (html: string) => {
          capturedCandidateHtml = html;
          return {
            screenshotDataUrl: VALID_PNG,
            diagnostics: {
              pageHeightPx: 1100,
              horizontalOverflow: false,
              crushedElements: [],
            },
          };
        },
      },
    });

    const sseBody = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "STAGE: 构思极简网格排版\nNOTE: 极简高对比排版\n```css\n.resume-sheet { color: #111; }\n```" } }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");

    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      if (fetchCount === 1) {
        return new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "PASS" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const { POST: designResumePost } = await import("@/app/api/design-resume/route");
      clearStoreCache();
      mockD1.resetTracking();

      const res = await designResumePost(
        new Request("http://127.0.0.1:3000/api/design-resume", {
          method: "POST",
          headers: { cookie: cookieFor(wid), "content-type": "application/json" },
          body: JSON.stringify({ resumeId: "res-1", prompt: "极简黑白排版" }),
        }),
      );
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.ok(text.includes("event: result"), `Expected result event in SSE stream, got: ${text.slice(0, 300)}`);

      // Only 1 blob key (profile avatar) was fetched out of 26 blobs
      assert.equal(
        mockD1.readBlobKeys.length,
        1,
        `Expected 1 blob read in design-resume, got ${mockD1.readBlobKeys.length}`,
      );
      // Playwright visual check received hydrated data:image/png, never offerhunt-blob:// or placeholder
      assert.ok(capturedCandidateHtml.includes(`src="${avatarDataUrl}"`));
      assert.equal(capturedCandidateHtml.includes("offerhunt-blob://"), false);
      assert.equal(capturedCandidateHtml.includes(AVATAR_PLACEHOLDER), false);
    } finally {
      captureMock.restore();
      globalThis.fetch = origFetch;
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
    }
  });

  it("hasAvatarSource, resume renderers, projections, and areMediaValuesEqual handle offerhunt-blob:// safely", () => {
    const hash = createHash("sha256").update(VALID_PNG, "utf-8").digest("hex");
    const blobRef = `offerhunt-blob://${hash}`;

    assert.equal(hasAvatarSource(blobRef), true);
    assert.equal(hasAvatarSource("offerhunt-blob://"), false);
    assert.equal(areMediaValuesEqual(blobRef, VALID_PNG), true);
    assert.equal(areMediaValuesEqual(VALID_PNG, blobRef), true);
    assert.equal(areMediaValuesEqual(blobRef, blobRef), true);
    assert.equal(areMediaValuesEqual(blobRef, INERT_SVG_UTF8), false);

    // Resume HTML builders emit {{OFFERHUNT_AVATAR}} without raw bytes
    const docHtml = buildResumeDocumentHtml("# Alex\n## 经历\n- Built app", {
      avatarUrl: blobRef,
    });
    assert.equal(docHtml.includes(AVATAR_PLACEHOLDER), true);
    assert.equal(docHtml.includes("offerhunt-blob://"), false);

    const offerHtml = renderOfferHunterHtml({
      header: {
        name: "Alex",
        contact: "alex@example.com",
        education: "CS",
        targetRole: "Engineer",
        highlight: "Fast",
        oneLineIntro: "Builder",
        links: [],
        avatarUrl: blobRef,
      },
      projects: [],
    });
    assert.equal(offerHtml.includes(AVATAR_PLACEHOLDER), true);
    assert.equal(offerHtml.includes("offerhunt-blob://"), false);

    // hydrateAvatarHtml NEVER emits raw offerhunt-blob://
    const stripped = hydrateAvatarHtml(docHtml, blobRef);
    assert.equal(stripped.includes("offerhunt-blob://"), false);
    assert.equal(stripped.includes(AVATAR_PLACEHOLDER), false);

    // Projections convert offerhunt-blob:// to /api/store?media=...
    const projProfile = projectClientProfile({
      name: "Alex",
      contact: "",
      education: "",
      avatarUrl: blobRef,
      targetRoles: [],
      links: [],
      skills: [],
      experiences: [],
      facts: [],
      completeness: 10,
      missingSlots: [],
      updatedAt: 1000,
    });
    assert.equal(projProfile.avatarUrl, `/api/store?media=avatar&v=${hash.slice(0, 12)}`);

    const projOffer = projectClientOffer(makeOffer("off-x", blobRef));
    assert.equal(
      projOffer.aestheticDna.website?.thumbnail?.startsWith(
        "/api/store?media=offer-thumbnail&id=off-x",
      ),
      true,
    );
  });
});
