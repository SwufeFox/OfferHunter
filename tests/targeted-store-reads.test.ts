import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { GET as storeGet } from "@/app/api/store/route";
import { AVATAR_PLACEHOLDER } from "@/lib/avatar-placeholder";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import {
  buildAvatarMediaUrl,
  getStoreSnapshot,
  projectClientOffer,
  projectClientProfile,
  readStore,
  updateStore,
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Hex = (value: string) => createHash("sha256").update(value, "utf-8").digest("hex");
const sha256Etag = (value: string) => sha256Hex(value).slice(0, 24);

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

function makeFakeImageDataUrl(label: string, rawBytesSize: number): string {
  const buf = Buffer.alloc(rawBytesSize);
  const seed = Buffer.from(label, "utf-8");
  for (let i = 0; i < rawBytesSize; i++) {
    buf[i] = (seed[i % seed.length]! + i * 31) & 0xff;
  }
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

function makeBenchmarkWorkspace(): {
  db: OfferHuntDatabase;
  avatarDataUrl: string;
  nonAvatarImageDataUrl: string;
  offerThumbnailDataUrl: string;
} {
  // 1 avatar (~240 KiB raw -> ~320 KiB base64)
  const avatarDataUrl = makeFakeImageDataUrl("avatar-portrait", 240 * 1024);
  // 5 distinct non-avatar material images (~240 KiB raw each -> ~320 KiB base64 each)
  const materialImages = Array.from({ length: 5 }, (_, idx) =>
    makeFakeImageDataUrl(`material-img-${idx + 1}`, 240 * 1024),
  );
  // 20 distinct offer thumbnails (~75 KiB raw each -> ~100 KiB base64 each)
  const offerThumbs = Array.from({ length: 20 }, (_, idx) =>
    makeFakeImageDataUrl(`offer-thumb-${idx + 1}`, 75 * 1024),
  );

  // 10 materials: mat-0 is avatar (deduplicated to AVATAR_PLACEHOLDER), mat-1..5 are 5 distinct images, mat-6..9 are text/md
  const materials = Array.from({ length: 10 }, (_, idx) => {
    if (idx === 0) {
      return {
        id: "mat-0",
        name: "avatar.jpg",
        format: "image" as const,
        sizeBytes: 240 * 1024,
        extractedText: "[人像头像照片]",
        dataUrl: avatarDataUrl,
        enabled: true,
        addedAt: 1000,
      };
    }
    if (idx <= 5) {
      return {
        id: `mat-${idx}`,
        name: `certificate-${idx}.jpg`,
        format: "image" as const,
        sizeBytes: 240 * 1024,
        extractedText: `Certificate OCR content ${idx} `.repeat(30),
        dataUrl: materialImages[idx - 1]!,
        enabled: true,
        addedAt: 1000 + idx,
      };
    }
    return {
      id: `mat-${idx}`,
      name: `notes-${idx}.md`,
      format: "md" as const,
      sizeBytes: 2048,
      extractedText: `Detailed engineering project note ${idx}. `.repeat(40),
      enabled: true,
      addedAt: 1000 + idx,
    };
  });

  // 10 resumes (~6 KiB each)
  const generatedResumes = Array.from({ length: 10 }, (_, idx) => ({
    id: `res-${idx + 1}`,
    targetRole: `Staff Frontend Engineer ${idx + 1}`,
    style: "offerhunter" as const,
    highlight: `Architecture & Latency Optimization #${idx + 1}`,
    customCss: `.page { --accent: #0b57d0; } /* custom-${idx + 1} */`,
    html: `<!doctype html><html><body><img src="${AVATAR_PLACEHOLDER}" /><h1>Alex Chen</h1><p>Resume ${idx + 1}</p></body></html>`,
    markdown: `# Alex Chen\n## Experience ${idx + 1}\n` + `- Reduced p99 latency by 45% in service ${idx + 1}\n`.repeat(10),
    latex: `\\documentclass{ctexart}\\begin{document}Resume ${idx + 1}\\end{document}`,
    createdAt: 2000 + idx,
  }));

  // 20 offers (each with a unique thumbnail externalized to blobs/<hash>)
  const offers: StoredOfferRecord[] = Array.from({ length: 20 }, (_, idx) => ({
    id: `offer-${idx + 1}`,
    company: `Company ${idx + 1}`,
    role: `Senior Engineer ${idx + 1}`,
    location: "Shanghai",
    source: "Web",
    tier: "A",
    matchScore: 90 + (idx % 10),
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
      website: {
        capturedAt: 3000 + idx,
        headingColor: "#111111",
        thumbnail: offerThumbs[idx]!,
        alignment: "left",
        density: "regular",
        structure: "columns",
        radius: 12,
        headingWeight: 700,
        titleScale: 1.2,
        divider: "hairline",
      },
    },
    tailoredResume: {
      adaptationNotes: [`Highlight systems work for Company ${idx + 1}`],
      highlight: `Systems & Performance #${idx + 1}`,
      oneLineIntro: "Built high-throughput edge services",
      projects: [],
      markdown: `# Alex Chen\n## Tailored for Company ${idx + 1}\n- Cut cold-start D1 reads by 98%`,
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

  const db: OfferHuntDatabase = {
    profile: {
      name: "Alex Chen",
      contact: "alex@example.com",
      education: "CS B.S.",
      avatarUrl: avatarDataUrl,
      targetRoles: ["Staff Frontend Engineer", "Edge Systems Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/alex" }],
      skills: ["TypeScript", "React", "Cloudflare", "SQL"],
      experiences: [],
      facts: [],
      preferences: ["Keep concise"],
      completeness: 60,
      missingSlots: [],
      updatedAt: 5000,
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
    latestPlaybook: {
      strategySummary: "Focus on A-tier offers first",
      dailyCadence: [
        {
          phase: "Morning",
          timeWindow: "09:00-11:00",
          action: "Send tailored resumes",
          targetVolume: "3 offers",
        },
      ],
      channelTactics: [
        {
          channel: "Web",
          whenToUse: "Direct company portal",
          automationTip: "Attach tailored HTML/PDF",
          antiSpamRule: "Customize intro per company",
        },
      ],
      followUpRules: ["Follow up after 5 business days"],
      csvHeaders: ["Company", "Role", "Stage"],
      csvRows: [["Company 1", "Senior Engineer 1", "saved"]],
    },
  };

  return {
    db,
    avatarDataUrl,
    nonAvatarImageDataUrl: materialImages[0]!,
    offerThumbnailDataUrl: offerThumbs[0]!,
  };
}

interface InstrumentedReadMetrics {
  roundTrips: number;
  keysRead: string[];
  bytesRead: number;
}

function createInstrumentedD1(options?: { rttMs?: number }) {
  const rows = new Map<string, { value: string; etag: string }>();
  const rttMs = options?.rttMs ?? 0;
  const metrics: InstrumentedReadMetrics = {
    roundTrips: 0,
    keysRead: [],
    bytesRead: 0,
  };

  function runWriteSql(norm: string, params: unknown[]) {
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
    if (norm.startsWith("INSERT OR IGNORE INTO kv_blobs")) {
      const [key, value, etag] = params as [string, string, string];
      if (rows.has(key)) return { success: true, meta: { changes: 0 } };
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
    if (
      norm.startsWith(
        "DELETE FROM kv_blobs WHERE key = ? AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, manifestKey, expectedEtag] = params as [string, string, string];
      const cur = rows.get(manifestKey);
      if (!cur || cur.etag !== expectedEtag) return { success: true, meta: { changes: 0 } };
      rows.delete(key);
      return { success: true, meta: { changes: 1 } };
    }
    if (norm.startsWith("DELETE FROM kv_blobs WHERE key = ?")) {
      const [key] = params as [string];
      rows.delete(key);
      return { success: true, meta: { changes: 1 } };
    }
    throw new Error(`Unexpected D1 write SQL: ${norm}`);
  }

  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        sql,
        getParams: () => params,
        bind(...values: unknown[]) {
          params = values;
          return stmt;
        },
        async first<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm.includes("rate_limit_counters")) {
            return { window_start: Date.now(), count: 1, prev_count: 0 } as unknown as T;
          }
          metrics.roundTrips++;
          if (rttMs > 0) await sleep(rttMs);

          if (
            norm ===
            "SELECT etag, CASE WHEN etag = ? THEN NULL ELSE value END AS value FROM kv_blobs WHERE key = ?"
          ) {
            const [knownEtag, key] = params as [string, string];
            metrics.keysRead.push(key);
            const row = rows.get(key);
            if (!row) return null;
            if (row.etag !== knownEtag) {
              metrics.bytesRead += Buffer.byteLength(row.value, "utf-8");
            }
            return {
              etag: row.etag,
              value: row.etag === knownEtag ? null : row.value,
            } as unknown as T;
          }
          if (norm === "SELECT value, etag FROM kv_blobs WHERE key = ?") {
            const [key] = params as [string];
            metrics.keysRead.push(key);
            const row = rows.get(key);
            if (!row) return null;
            metrics.bytesRead += Buffer.byteLength(row.value, "utf-8");
            return { value: row.value, etag: row.etag } as unknown as T;
          }
          throw new Error(`Unexpected D1 first() SQL: ${norm}`);
        },
        async all<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          metrics.roundTrips++;
          if (rttMs > 0) await sleep(rttMs);

          if (norm.startsWith("SELECT key, value, etag FROM kv_blobs WHERE key IN")) {
            const results: Array<{ key: string; value: string; etag: string }> = [];
            for (const k of params as string[]) {
              metrics.keysRead.push(k);
              const row = rows.get(k);
              if (row) {
                metrics.bytesRead += Buffer.byteLength(row.value, "utf-8");
                results.push({ key: k, value: row.value, etag: row.etag });
              }
            }
            return { results: results as T[] };
          }
          return { results: [] as T[] };
        },
        async run() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm.includes("rate_limit_counters")) {
            return { success: true, meta: { changes: 1 } };
          }
          if (rttMs > 0) await sleep(rttMs);
          return runWriteSql(norm, params);
        },
      };
      return stmt;
    },
    async batch(statements: Array<{ sql: string; getParams: () => unknown[] }>) {
      if (rttMs > 0) await sleep(rttMs);
      return statements.map((s) => runWriteSql(s.sql.replace(/\s+/g, " ").trim(), s.getParams()));
    },
  };

  return {
    env: { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
    rows,
    metrics,
    resetMetrics() {
      metrics.roundTrips = 0;
      metrics.keysRead = [];
      metrics.bytesRead = 0;
    },
    seed(key: string, value: string): string {
      const etag = sha256Etag(value);
      rows.set(key, { value, etag });
      return etag;
    },
    totalStoredStats(): { keyCount: number; totalBytes: number } {
      let totalBytes = 0;
      for (const row of rows.values()) {
        totalBytes += Buffer.byteLength(row.value, "utf-8");
      }
      return { keyCount: rows.size, totalBytes };
    },
  };
}

function createInstrumentedR2(options?: { rttMs?: number }) {
  const objects = new Map<string, { value: string; etag: string }>();
  const rttMs = options?.rttMs ?? 0;
  const metrics: InstrumentedReadMetrics = {
    roundTrips: 0,
    keysRead: [],
    bytesRead: 0,
  };

  const bucket = {
    async get(key: string, getOpts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      const isWorkspaceKey = key.startsWith("workspaces/");
      if (isWorkspaceKey) {
        metrics.roundTrips++;
        metrics.keysRead.push(key);
      }
      if (rttMs > 0) await sleep(rttMs);
      const obj = objects.get(key);
      if (!obj) return null;
      if (getOpts?.onlyIf?.etagDoesNotMatch && getOpts.onlyIf.etagDoesNotMatch === obj.etag) {
        return { httpEtag: obj.etag, etag: obj.etag };
      }
      if (isWorkspaceKey) {
        metrics.bytesRead += Buffer.byteLength(obj.value, "utf-8");
      }
      return {
        httpEtag: obj.etag,
        etag: obj.etag,
        async text() {
          return obj.value;
        },
      };
    },
    async head(key: string) {
      const obj = objects.get(key);
      return obj ? { httpEtag: obj.etag, etag: obj.etag } : null;
    },
    async put(
      key: string,
      value: string,
      putOpts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } },
    ) {
      if (rttMs > 0) await sleep(rttMs);
      const cur = objects.get(key);
      if (putOpts?.onlyIf?.etagDoesNotMatch === "*" && cur) return null;
      if (putOpts?.onlyIf?.etagMatches && (!cur || cur.etag !== putOpts.onlyIf.etagMatches)) {
        return null;
      }
      const etag = sha256Etag(value);
      objects.set(key, { value, etag });
      return { httpEtag: etag, etag };
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list(listOpts?: { prefix?: string; limit?: number }) {
      const prefix = listOpts?.prefix ?? "";
      return {
        objects: [...objects.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => ({ key: k })),
      };
    },
  };

  return {
    env: { OFFERHUNT_STORAGE: "r2", STORE_BUCKET: bucket },
    objects,
    metrics,
    resetMetrics() {
      metrics.roundTrips = 0;
      metrics.keysRead = [];
      metrics.bytesRead = 0;
    },
    seed(key: string, value: string): string {
      const etag = sha256Etag(value);
      objects.set(key, { value, etag });
      return etag;
    },
  };
}

function runInRequest<T>(env: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  return cfContextALS.run({ env, ctx: {}, cf: {} }, fn);
}

const TEST_AUTH_SECRET = "targeted-store-readers-test-secret-32chars!";
const WS_ID = "abcdef0123456789abcdef0123456789";
const LOCAL_WS_ID = "fedcba0123456789fedcba0123456789";
const LOCAL_LEGACY_WS_ID = "00112233445566778899aabbccddeeff";

let COOKIE_HEADER = "";
let LOCAL_COOKIE_HEADER = "";
let LOCAL_LEGACY_COOKIE_HEADER = "";
let prevSecret: string | undefined;

function makeStoreRequest(
  query: string,
  options?: { cookie?: string; ifNoneMatch?: string; method?: string },
): Request {
  const headers: Record<string, string> = {
    cookie: options?.cookie ?? COOKIE_HEADER,
  };
  if (options?.ifNoneMatch) {
    headers["if-none-match"] = options.ifNoneMatch;
  }
  return new Request(`http://localhost:3000/api/store${query}`, {
    method: options?.method ?? "GET",
    headers,
  });
}

describe("Targeted partitioned store readers", () => {
  before(() => {
    prevSecret = process.env.OFFERHUNT_AUTH_SECRET;
    process.env.OFFERHUNT_AUTH_SECRET = TEST_AUTH_SECRET;
    COOKIE_HEADER = buildWorkspaceCookieHeader({
      workspaceId: WS_ID,
      isNew: true,
    })!.split(";")[0]!;
    LOCAL_COOKIE_HEADER = buildWorkspaceCookieHeader({
      workspaceId: LOCAL_WS_ID,
      isNew: true,
    })!.split(";")[0]!;
    LOCAL_LEGACY_COOKIE_HEADER = buildWorkspaceCookieHeader({
      workspaceId: LOCAL_LEGACY_WS_ID,
      isNew: true,
    })!.split(";")[0]!;
  });

  after(async () => {
    resetGlobalStoreState();
    if (prevSecret === undefined) {
      delete process.env.OFFERHUNT_AUTH_SECRET;
    } else {
      process.env.OFFERHUNT_AUTH_SECRET = prevSecret;
    }
    await rm(path.join(process.cwd(), ".offerhunt-data", "workspaces", LOCAL_WS_ID), {
      recursive: true,
      force: true,
    });
    await rm(path.join(process.cwd(), ".offerhunt-data", "workspaces", LOCAL_LEGACY_WS_ID), {
      recursive: true,
      force: true,
    });
  });

  it("buildAvatarMediaUrl, projectClientProfile, and projectClientOffer match byte-for-byte between hydrated data URLs and unhydrated blob refs", () => {
    const { db, avatarDataUrl } = makeBenchmarkWorkspace();
    const avatarHash = sha256Hex(avatarDataUrl);
    const blobRef = `offerhunt-blob://${avatarHash}`;

    const hydratedUrl = buildAvatarMediaUrl(avatarDataUrl);
    const blobRefUrl = buildAvatarMediaUrl(blobRef);
    assert.equal(hydratedUrl, `/api/store?media=avatar&v=${avatarHash.slice(0, 12)}`);
    assert.equal(blobRefUrl, hydratedUrl);

    const hydratedProfile = projectClientProfile(db.profile);
    const unhydratedProfile = projectClientProfile({ ...db.profile, avatarUrl: blobRef });
    assert.deepEqual(unhydratedProfile, hydratedProfile);

    const offer = db.offers[0]!;
    const thumbHash = sha256Hex(offer.aestheticDna.website!.thumbnail);
    const unhydratedOffer: StoredOfferRecord = {
      ...offer,
      aestheticDna: {
        ...offer.aestheticDna,
        website: {
          ...offer.aestheticDna.website!,
          thumbnail: `offerhunt-blob://${thumbHash}`,
        },
      },
    };
    assert.deepEqual(
      projectClientOffer(unhydratedOffer, { includeBody: true }),
      projectClientOffer(offer, { includeBody: true }),
    );
    assert.deepEqual(
      projectClientOffer(unhydratedOffer, { includeBody: false }),
      projectClientOffer(offer, { includeBody: false }),
    );
  });

  it("D1 cold-isolate benchmark: 70-key ~4.32 MiB workspace cuts key reads, bytes, and round-trips across all 8 GET /api/store modes", async () => {
    resetGlobalStoreState();
    const d1 = createInstrumentedD1();
    const { db } = makeBenchmarkWorkspace();

    await runInRequest(d1.env, () => writeStore(WS_ID, db));

    const stats = d1.totalStoredStats();
    // 1 manifest + 3 branches + 2 indexes + 20 offers + 10 materials + 10 resumes + 26 blobs (1 avatar + 5 material images + 20 offer thumbs) = 72 keys
    assert.equal(stats.keyCount, 72, `Expected 72 partitioned keys (1+3+2+20+10+10+26), got ${stats.keyCount}`);
    assert.ok(
      stats.totalBytes > 4_000_000,
      `Expected > 4.0 MiB partitioned workspace, got ${(stats.totalBytes / 1024 / 1024).toFixed(2)} MiB`,
    );

    // Baseline comparison: full-snapshot cold load (?scope=full) reads all 44 non-blob, non-index keys in 2 D1 round-trips (26 blobs stay lazy, 2 index keys untouched)
    resetGlobalStoreState();
    d1.resetMetrics();
    const fullRes = await runInRequest(d1.env, () => storeGet(makeStoreRequest("?scope=full")));
    assert.equal(fullRes.status, 200);
    assert.equal(d1.metrics.keysRead.length, stats.keyCount - 26 - 2);
    assert.equal(d1.metrics.keysRead.some((k) => k.includes("/blobs/")), false);
    assert.equal(d1.metrics.roundTrips, 2);

    // Mode 1: ?resumeId=res-1 (<= 2 keys, <= 2 round-trips, < 15 KiB, 0 blobs)
    resetGlobalStoreState();
    d1.resetMetrics();
    const resumeRes = await runInRequest(d1.env, () => storeGet(makeStoreRequest("?resumeId=res-1")));
    assert.equal(resumeRes.status, 200);
    assert.ok(d1.metrics.keysRead.length <= 2, `resumeId keys: ${d1.metrics.keysRead.length}`);
    assert.ok(d1.metrics.roundTrips <= 2, `resumeId roundTrips: ${d1.metrics.roundTrips}`);
    assert.ok(d1.metrics.bytesRead < 15 * 1024, `resumeId bytes: ${d1.metrics.bytesRead}`);
    assert.equal(d1.metrics.keysRead.some((k) => k.includes("/blobs/")), false);

    // Mode 2: ?offerId=offer-1 (<= 2 keys, <= 2 round-trips, < 15 KiB, 0 blobs)
    resetGlobalStoreState();
    d1.resetMetrics();
    const offerRes = await runInRequest(d1.env, () => storeGet(makeStoreRequest("?offerId=offer-1")));
    assert.equal(offerRes.status, 200);
    assert.ok(d1.metrics.keysRead.length <= 2, `offerId keys: ${d1.metrics.keysRead.length}`);
    assert.ok(d1.metrics.roundTrips <= 2, `offerId roundTrips: ${d1.metrics.roundTrips}`);
    assert.ok(d1.metrics.bytesRead < 15 * 1024, `offerId bytes: ${d1.metrics.bytesRead}`);
    assert.equal(d1.metrics.keysRead.some((k) => k.includes("/blobs/")), false);

    // Mode 3: ?scope=bootstrap (<= 13 keys, <= 2 round-trips, 0 blobs)
    resetGlobalStoreState();
    d1.resetMetrics();
    const bootRes = await runInRequest(d1.env, () => storeGet(makeStoreRequest("?scope=bootstrap")));
    assert.equal(bootRes.status, 200);
    assert.ok(d1.metrics.keysRead.length <= 13, `bootstrap keys: ${d1.metrics.keysRead.length}`);
    assert.ok(d1.metrics.roundTrips <= 2, `bootstrap roundTrips: ${d1.metrics.roundTrips}`);
    assert.equal(d1.metrics.keysRead.some((k) => k.includes("/blobs/")), false);
    assert.ok(d1.metrics.bytesRead < stats.totalBytes * 0.05, "bootstrap must cut bytes by >95%");

    // Mode 4: ?scope=resumes (<= 3 keys: manifest + resumes-index.json + 1 active resume, <= 2 round-trips, 0 blobs)
    resetGlobalStoreState();
    d1.resetMetrics();
    const resumesRes = await runInRequest(d1.env, () => storeGet(makeStoreRequest("?scope=resumes")));
    assert.equal(resumesRes.status, 200);
    assert.ok(d1.metrics.keysRead.length <= 3, `resumes keys: ${d1.metrics.keysRead.length}`);
    assert.ok(d1.metrics.roundTrips <= 2, `resumes roundTrips: ${d1.metrics.roundTrips}`);
    assert.equal(d1.metrics.keysRead.some((k) => k.includes("/blobs/")), false);
    assert.ok(d1.metrics.bytesRead < stats.totalBytes * 0.05, "resumes must cut bytes by >95%");

    // Mode 5: ?scope=offers (<= 4 keys: manifest + latestPlaybook + offers-index.json + 1 active offer, <= 2 round-trips, 0 blobs)
    resetGlobalStoreState();
    d1.resetMetrics();
    const offersRes = await runInRequest(d1.env, () => storeGet(makeStoreRequest("?scope=offers")));
    assert.equal(offersRes.status, 200);
    assert.ok(d1.metrics.keysRead.length <= 4, `offers keys: ${d1.metrics.keysRead.length}`);
    assert.ok(d1.metrics.roundTrips <= 2, `offers roundTrips: ${d1.metrics.roundTrips}`);
    assert.equal(d1.metrics.keysRead.some((k) => k.includes("/blobs/")), false);
    assert.ok(d1.metrics.bytesRead < stats.totalBytes * 0.05, "offers must cut bytes by >95%");

    // Mode 6: ?media=avatar (<= 3 keys)
    resetGlobalStoreState();
    d1.resetMetrics();
    const avatarRes = await runInRequest(d1.env, () => storeGet(makeStoreRequest("?media=avatar")));
    assert.equal(avatarRes.status, 200);
    assert.ok(d1.metrics.keysRead.length <= 3, `media=avatar keys: ${d1.metrics.keysRead.length}`);

    // Mode 7a: ?media=material&id=mat-1 (non-avatar image: <= 3 keys)
    resetGlobalStoreState();
    d1.resetMetrics();
    const matImgRes = await runInRequest(d1.env, () =>
      storeGet(makeStoreRequest("?media=material&id=mat-1")),
    );
    assert.equal(matImgRes.status, 200);
    assert.ok(d1.metrics.keysRead.length <= 3, `media=material (direct) keys: ${d1.metrics.keysRead.length}`);

    // Mode 7b: ?media=material&id=mat-0 (AVATAR_PLACEHOLDER material: <= 4 keys)
    resetGlobalStoreState();
    d1.resetMetrics();
    const matAvatarRes = await runInRequest(d1.env, () =>
      storeGet(makeStoreRequest("?media=material&id=mat-0")),
    );
    assert.equal(matAvatarRes.status, 200);
    assert.ok(
      d1.metrics.keysRead.length <= 4,
      `media=material (AVATAR_PLACEHOLDER) keys: ${d1.metrics.keysRead.length}`,
    );

    // Mode 8: ?media=offer-thumbnail&id=offer-1 (<= 3 keys)
    resetGlobalStoreState();
    d1.resetMetrics();
    const thumbRes = await runInRequest(d1.env, () =>
      storeGet(makeStoreRequest("?media=offer-thumbnail&id=offer-1")),
    );
    assert.equal(thumbRes.status, 200);
    assert.ok(
      d1.metrics.keysRead.length <= 3,
      `media=offer-thumbnail keys: ${d1.metrics.keysRead.length}`,
    );

    // Verify cache.snapshot was never populated with a partial slice during cold targeted reads
    assert.equal(getInternalStoreCache()?.byWorkspace.get(WS_ID)?.snapshot ?? null, null);
  });

  it("Parity & 304 early exit: cold targeted reads match warm full-snapshot body and ETag byte-for-byte across D1, R2, and local disk", async () => {
    const { db } = makeBenchmarkWorkspace();

    const queries = [
      "?scope=bootstrap",
      "?scope=resumes",
      "?scope=resumes&selectedId=res-3",
      "?scope=offers",
      "?scope=offers&selectedId=offer-4",
      "?resumeId=res-2",
      "?resumeId=res-2&field=latex",
      "?offerId=offer-3",
      "?media=avatar",
      "?media=material&id=mat-0",
      "?media=material&id=mat-1",
      "?media=offer-thumbnail&id=offer-2",
    ];

    for (const backend of ["d1", "r2", "local"] as const) {
      resetGlobalStoreState();
      const wsId = backend === "local" ? LOCAL_WS_ID : WS_ID;
      const cookie = backend === "local" ? LOCAL_COOKIE_HEADER : COOKIE_HEADER;
      const cloudStore =
        backend === "d1"
          ? createInstrumentedD1()
          : backend === "r2"
            ? createInstrumentedR2()
            : null;

      const exec = <T>(fn: () => Promise<T>): Promise<T> =>
        cloudStore ? runInRequest(cloudStore.env, fn) : fn();

      await exec(() => writeStore(wsId, db));

      for (const query of queries) {
        // 1. Cold targeted read
        resetGlobalStoreState();
        cloudStore?.resetMetrics();
        const coldRes = await exec(() => storeGet(makeStoreRequest(query, { cookie })));
        const coldBody = Buffer.from(await coldRes.arrayBuffer());
        const coldEtag = coldRes.headers.get("etag");
        assert.equal(coldRes.status, 200, `${backend} cold ${query}`);
        assert.ok(coldEtag, `${backend} cold ${query} must return ETag`);

        // 2. Warm full-snapshot read (hydrate full snapshot first, then query)
        await exec(() => getStoreSnapshot(wsId));
        cloudStore?.resetMetrics();
        const warmRes = await exec(() => storeGet(makeStoreRequest(query, { cookie })));
        const warmBody = Buffer.from(await warmRes.arrayBuffer());
        const warmEtag = warmRes.headers.get("etag");
        assert.equal(warmRes.status, 200, `${backend} warm ${query}`);
        assert.equal(coldEtag, warmEtag, `${backend} ETag mismatch for ${query}`);
        assert.deepEqual(coldBody, warmBody, `${backend} body mismatch for ${query}`);
        assert.equal(
          coldRes.headers.get("content-type"),
          warmRes.headers.get("content-type"),
          `${backend} Content-Type mismatch for ${query}`,
        );
        assert.equal(
          coldRes.headers.get("cache-control"),
          warmRes.headers.get("cache-control"),
          `${backend} Cache-Control mismatch for ${query}`,
        );
        assert.equal(
          coldRes.headers.get("vary"),
          warmRes.headers.get("vary"),
          `${backend} Vary mismatch for ${query}`,
        );
      }

      // 3. Cold conditional If-None-Match 304 early exit for scoped requests (1 manifest key, 0 entity/blob keys)
      for (const scopeQuery of ["?scope=bootstrap", "?scope=resumes", "?scope=offers"]) {
        resetGlobalStoreState();
        const initialRes = await exec(() => storeGet(makeStoreRequest(scopeQuery, { cookie })));
        const etag = initialRes.headers.get("etag")!;
        assert.equal(initialRes.status, 200);

        resetGlobalStoreState();
        cloudStore?.resetMetrics();
        const notModRes = await exec(() =>
          storeGet(makeStoreRequest(scopeQuery, { cookie, ifNoneMatch: etag })),
        );
        assert.equal(notModRes.status, 304, `${backend} 304 for ${scopeQuery}`);
        assert.equal(notModRes.headers.get("etag"), etag);
        assert.equal(notModRes.headers.get("cache-control"), "private, no-cache, must-revalidate");
        assert.equal(notModRes.headers.get("vary"), "Cookie");
        if (cloudStore) {
          assert.equal(
            cloudStore.metrics.keysRead.length,
            1,
            `${backend} ${scopeQuery} 304 must read only manifest (got ${cloudStore.metrics.keysRead.join(", ")})`,
          );
          assert.equal(cloudStore.metrics.keysRead[0], `workspaces/${wsId}/manifest.json`);
        }
      }
    }
  });

  it("Legacy store.json fallback works across all targeted GET /api/store modes on D1, R2, and local disk", async () => {
    const { db } = makeBenchmarkWorkspace();
    const legacyJson = JSON.stringify(db);

    for (const backend of ["d1", "r2", "local"] as const) {
      resetGlobalStoreState();
      const wsId = backend === "local" ? LOCAL_LEGACY_WS_ID : WS_ID;
      const cookie = backend === "local" ? LOCAL_LEGACY_COOKIE_HEADER : COOKIE_HEADER;
      const cloudStore =
        backend === "d1"
          ? createInstrumentedD1()
          : backend === "r2"
            ? createInstrumentedR2()
            : null;

      if (cloudStore) {
        cloudStore.seed(`workspaces/${wsId}/store.json`, legacyJson);
      } else {
        const dir = path.join(process.cwd(), ".offerhunt-data", "workspaces", wsId);
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "store.json"), legacyJson, "utf-8");
      }

      const exec = <T>(fn: () => Promise<T>): Promise<T> =>
        cloudStore ? runInRequest(cloudStore.env, fn) : fn();

      const bootRes = await exec(() => storeGet(makeStoreRequest("?scope=bootstrap", { cookie })));
      assert.equal(bootRes.status, 200, `${backend} legacy bootstrap`);
      const bootJson = (await bootRes.json()) as {
        scope: string;
        profile: { name: string; avatarUrl?: string };
        counts: { offers: number; generatedResumes: number };
      };
      assert.equal(bootJson.scope, "bootstrap");
      assert.equal(bootJson.profile.name, "Alex Chen");
      assert.ok(bootJson.profile.avatarUrl?.startsWith("/api/store?media=avatar&v="));
      assert.deepEqual(bootJson.counts, { offers: 20, generatedResumes: 10 });

      resetGlobalStoreState();
      const resSingle = await exec(() => storeGet(makeStoreRequest("?resumeId=res-1", { cookie })));
      assert.equal(resSingle.status, 200, `${backend} legacy resumeId`);

      resetGlobalStoreState();
      const offerSingle = await exec(() => storeGet(makeStoreRequest("?offerId=offer-1", { cookie })));
      assert.equal(offerSingle.status, 200, `${backend} legacy offerId`);

      resetGlobalStoreState();
      const avatarRes = await exec(() => storeGet(makeStoreRequest("?media=avatar", { cookie })));
      assert.equal(avatarRes.status, 200, `${backend} legacy media=avatar`);
    }
  });

  it("Deleted entities return 404 consistently against manifest.*Order even if orphaned keys remain in R2", async () => {
    resetGlobalStoreState();
    const r2 = createInstrumentedR2();
    const { db } = makeBenchmarkWorkspace();
    await runInRequest(r2.env, () => writeStore(WS_ID, db));

    // Snapshot raw entity keys before deletion so we can re-inject them as R2 orphans
    const orphanOfferKey = `workspaces/${WS_ID}/offers/offer-1.json`;
    const orphanResumeKey = `workspaces/${WS_ID}/resumes/res-1.json`;
    const orphanMatKey = `workspaces/${WS_ID}/materials/mat-1.json`;
    const savedOffer = r2.objects.get(orphanOfferKey)!.value;
    const savedResume = r2.objects.get(orphanResumeKey)!.value;
    const savedMat = r2.objects.get(orphanMatKey)!.value;

    // Delete offer-1, res-1, mat-1 via updateStore
    await runInRequest(r2.env, () =>
      updateStore(WS_ID, (draft) => {
        draft.offers = draft.offers.filter((o) => o.id !== "offer-1");
        draft.generatedResumes = draft.generatedResumes.filter((r) => r.id !== "res-1");
        draft.materials = draft.materials.filter((m) => m.id !== "mat-1");
      }),
    );

    // Simulate R2 post-manifest delete lag by re-adding the deleted entity keys as orphans
    r2.seed(orphanOfferKey, savedOffer);
    r2.seed(orphanResumeKey, savedResume);
    r2.seed(orphanMatKey, savedMat);

    // Cold targeted reads must check manifest.*Order first and return 404 without fetching orphaned keys
    for (const query of [
      "?offerId=offer-1",
      "?resumeId=res-1",
      "?media=offer-thumbnail&id=offer-1",
      "?media=material&id=mat-1",
    ]) {
      resetGlobalStoreState();
      r2.resetMetrics();
      const res = await runInRequest(r2.env, () => storeGet(makeStoreRequest(query)));
      assert.equal(res.status, 404, `Orphaned entity must return 404 for ${query}`);
      assert.equal(
        r2.metrics.keysRead.length,
        1,
        `Orphaned 404 for ${query} must only read manifest, got ${r2.metrics.keysRead.join(", ")}`,
      );
    }
  });

  it("Concurrent cloud targeted reads under separate AsyncLocalStorage contexts never share I/O promises, and updateStore preserves full workspace state", async () => {
    for (const backend of ["d1", "r2"] as const) {
      resetGlobalStoreState();
      const store =
        backend === "d1" ? createInstrumentedD1({ rttMs: 15 }) : createInstrumentedR2({ rttMs: 15 });
      const { db } = makeBenchmarkWorkspace();
      await runInRequest(store.env, () => writeStore(WS_ID, db));

      // Cold isolate: 2 concurrent targeted requests in distinct AsyncLocalStorage request contexts
      resetGlobalStoreState();
      store.resetMetrics();

      const [resA, resB] = await Promise.all([
        runInRequest(store.env, () => storeGet(makeStoreRequest("?offerId=offer-1"))),
        runInRequest(store.env, () => storeGet(makeStoreRequest("?resumeId=res-1"))),
      ]);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);

      const manifestReads = store.metrics.keysRead.filter(
        (k) => k === `workspaces/${WS_ID}/manifest.json`,
      );
      assert.equal(
        manifestReads.length,
        2,
        `${backend}: distinct request contexts must not share manifest I/O promise`,
      );

      // Verify cache.snapshot is still null (never partially populated) and updateStore preserves all 20 offers & 10 resumes
      assert.equal(getInternalStoreCache()?.byWorkspace.get(WS_ID)?.snapshot ?? null, null);
      const updated = await runInRequest(store.env, () =>
        updateStore(WS_ID, (draft) => {
          draft.profile.name = "Alex Updated";
        }),
      );
      assert.equal(updated.profile.name, "Alex Updated");
      assert.equal(updated.offers.length, 20);
      assert.equal(updated.generatedResumes.length, 10);
      assert.equal(updated.materials.length, 10);

      const reloaded = await runInRequest(store.env, () => readStore(WS_ID));
      assert.equal(reloaded.offers.length, 20);
      assert.equal(reloaded.generatedResumes.length, 10);
    }
  });
});
