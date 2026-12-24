import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { rm } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { types } from "node:util";
import {
  cfStoreDelete,
  cfStoreGet,
  cfStoreHead,
  cfStorePut,
  createRevisionToken,
} from "@/lib/storage/cf-store";
import {
  createCowDraft,
  finalizeCowDraft,
  wasDraftPropertyModified,
} from "@/lib/storage/cow-draft";
import {
  deleteStore,
  getScopedStorePayload,
  getStoreSnapshot,
  getStoreSnapshotForDb,
  projectOffersStore,
  projectResumesStore,
  readStore,
  updateStore,
  writeStore,
  type OfferHuntDatabase,
} from "@/lib/storage/db";
import { storeResponse } from "@/lib/storage/store-http";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");

function setCfContext(env: Record<string, unknown> | undefined) {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (env) {
    g[CF_CONTEXT_SYMBOL] = { env };
  } else {
    delete g[CF_CONTEXT_SYMBOL];
  }
}

function makeSampleDb(now = 1_700_000_000_000): OfferHuntDatabase {
  return {
    profile: {
      name: "林知行",
      contact: "lin@example.com",
      education: "复旦大学 · 计算机科学硕士",
      targetRoles: ["AI 工程师"],
      links: [{ label: "GitHub", url: "https://github.com/example", reachable: true }],
      skills: ["TypeScript", "Next.js", "Python"],
      experiences: [
        {
          id: "exp-1",
          company: "星河智能",
          role: "高级全栈工程师",
          period: "2023-2026",
          projectName: "Agent 平台",
          situation: "检索慢",
          task: "优化检索",
          action: ["设计 RAG 管线"],
          result: "上线服务 5000+ 员工，延迟降低 60%",
          gaps: [],
        },
      ],
      facts: [
        { id: "f-1", question: "城市", answer: "上海", addedAt: now },
        { id: "f-2", question: "到岗", answer: "两周", addedAt: now },
      ],
      preferences: ["极简风"],
      completeness: 100,
      missingSlots: [],
      updatedAt: now,
    },
    materials: [
      {
        id: "mat-1",
        name: "resume.pdf",
        format: "pdf",
        sizeBytes: 1024,
        extractedText: "Extracted resume text",
        enabled: true,
        addedAt: now,
      },
      {
        id: "mat-2",
        name: "avatar.png",
        format: "image",
        sizeBytes: 2048,
        extractedText: "Portrait",
        dataUrl: "data:image/png;base64,AAAA",
        enabled: true,
        addedAt: now,
      },
    ],
    dialog: [
      {
        id: "msg-1",
        role: "user",
        content: "你好",
        timestamp: now,
      },
    ],
    generatedResumes: [
      {
        id: "res-1",
        sourceOfferId: "off-1",
        targetRole: "AI 工程师",
        style: "offerhunter",
        highlight: "核心亮点",
        html: "<html><body>v1</body></html>",
        markdown: "# Resume v1",
        latex: "\\section{v1}",
        createdAt: now,
      },
    ],
    offers: [
      {
        id: "off-1",
        company: "Acme AI",
        role: "Staff Engineer",
        location: "Shanghai",
        salary: "50-70K",
        source: "Boss",
        sourceKind: "posting",
        sourceUrl: "https://acme.ai/jobs/1",
        companyUrl: "https://acme.ai",
        matchScore: 92,
        tier: "S",
        jdHighlights: ["TypeScript", "LLM"],
        missingGaps: [],
        aestheticDna: {
          vibe: "modern",
          primaryColor: "#111111",
          secondaryColor: "#2563eb",
          backgroundColor: "#ffffff",
          inkColor: "#111111",
          fontStyle: "sans",
          fontDetected: "Inter",
          copyTone: "concise",
          visualSignals: ["grid"],
          inspectedUrl: "https://acme.ai",
          liveInspected: false,
        },
        tailoredResume: {
          adaptationNotes: ["Note 1"],
          highlight: "Built AI systems",
          oneLineIntro: "AI Engineer",
          projects: [],
          markdown: "# Offer 1 MD",
          html: "<html><body>Offer 1</body></html>",
        },
        evidence: [["mat-1"]],
        outreach: {
          bossGreeting: "您好",
          coldEmailSubject: "Staff Engineer",
          coldEmailBody: "Hello",
          applyChannel: "官网直投",
        },
        packageReady: true,
        stage: "saved",
        notes: "",
        savedAt: now,
        updatedAt: now,
        huntQuery: "AI",
        sortOrder: 0,
      },
      {
        id: "off-2",
        company: "Beta Corp",
        role: "Full-Stack Engineer",
        location: "Remote",
        source: "Boss",
        sourceKind: "posting",
        sourceUrl: "https://beta.example/jobs/2",
        companyUrl: "https://beta.example",
        matchScore: 84,
        tier: "A",
        jdHighlights: ["React"],
        missingGaps: [],
        aestheticDna: {
          vibe: "minimal",
          primaryColor: "#000000",
          secondaryColor: "#10b981",
          backgroundColor: "#fafafa",
          inkColor: "#111111",
          fontStyle: "sans",
          fontDetected: "Inter",
          copyTone: "direct",
          visualSignals: [],
          inspectedUrl: "https://beta.example",
          liveInspected: false,
        },
        tailoredResume: {
          adaptationNotes: [],
          highlight: "Full stack",
          oneLineIntro: "Engineer",
          projects: [],
          markdown: "# Offer 2 MD",
          html: "<html><body>Offer 2</body></html>",
        },
        outreach: {
          bossGreeting: "Hi",
          coldEmailSubject: "Full-Stack",
          coldEmailBody: "Hello",
          applyChannel: "官网直投",
        },
        packageReady: true,
        stage: "saved",
        notes: "initial",
        savedAt: now,
        updatedAt: now,
        huntQuery: "Fullstack",
        sortOrder: 1,
      },
    ],
    latestPlaybook: null,
  };
}

function createMockD1() {
  const rows = new Map<string, { value: string; etag: string; updated_at: number }>();
  const writtenKeys: string[] = [];
  const deletedKeys: string[] = [];
  let batchCount = 0;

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
    if (
      norm.startsWith(
        "INSERT OR IGNORE INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, value, etag, updatedAt, manifestKey, legacyKey, legacyEtag] = args as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
      ];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      const legacy = rows.get(legacyKey);
      if (!legacy || legacy.etag !== legacyEtag) return { success: true, meta: { changes: 0 } };
      if (rows.has(key)) return { success: true, meta: { changes: 0 } };
      rows.set(key, { value, etag, updated_at: updatedAt });
      writtenKeys.push(key);
      return { success: true, meta: { changes: 1 } };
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
        "INSERT INTO kv_blobs (key, value, etag, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?) AND EXISTS (SELECT 1 FROM kv_blobs WHERE key = ? AND etag = ?)",
      )
    ) {
      const [key, value, etag, updatedAt, manifestKey, legacyKey, legacyEtag] = args as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
      ];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
      const legacy = rows.get(legacyKey);
      if (!legacy || legacy.etag !== legacyEtag) return { success: true, meta: { changes: 0 } };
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
    if (
      norm.startsWith(
        "DELETE FROM kv_blobs WHERE key = ? AND NOT EXISTS (SELECT 1 FROM kv_blobs WHERE key = ?)",
      )
    ) {
      const [key, manifestKey] = args as [string, string];
      if (rows.has(manifestKey)) return { success: true, meta: { changes: 0 } };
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

  const db = {
    rows,
    writtenKeys,
    deletedKeys,
    get batchCount() {
      return batchCount;
    },
    resetTracking() {
      writtenKeys.length = 0;
      deletedKeys.length = 0;
      batchCount = 0;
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
            if (!row) return null;
            return {
              etag: row.etag,
              value: row.etag === knownEtag ? null : row.value,
            } as T;
          }
          const key = String(boundArgs[0]);
          const row = rows.get(key);
          if (!row) return null;
          if (norm.includes("SELECT value, etag")) {
            return { value: row.value, etag: row.etag } as T;
          }
          return { etag: row.etag } as T;
        },
        async all<T>() {
          const norm = sql.replace(/\s+/g, " ").trim();
          if (norm.startsWith("SELECT key, value, etag FROM kv_blobs WHERE key IN")) {
            const results: Array<{ key: string; value: string; etag: string }> = [];
            for (const k of boundArgs as string[]) {
              const row = rows.get(k);
              if (row) results.push({ key: k, value: row.value, etag: row.etag });
            }
            return { results: results as T[] };
          }
          const [start, end, limit] = boundArgs as [string, string, number];
          const results = [...rows.keys()]
            .filter((k) => k >= start && k < end)
            .sort()
            .slice(0, limit)
            .map((key) => ({ key, value: rows.get(key)!.value }));
          return { results: results as T[] };
        },
        async run() {
          return executeRun(sql, boundArgs);
        },
      };
      return stmt;
    },
    async batch(statements: Array<{ run(): Promise<{ success: boolean; meta?: { changes?: number } }> }>) {
      batchCount += 1;
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
  };
  return db;
}

function createMockR2() {
  const objects = new Map<string, { value: string; etag: string }>();
  let version = 0;
  return {
    objects,
    async get(key: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      const item = objects.get(key);
      if (!item) return null;
      const httpEtag = `"${item.etag}"`;
      if (
        options?.onlyIf?.etagDoesNotMatch &&
        (options.onlyIf.etagDoesNotMatch === item.etag ||
          options.onlyIf.etagDoesNotMatch === httpEtag)
      ) {
        return { httpEtag, etag: item.etag };
      }
      return {
        async text() {
          return item.value;
        },
        httpEtag,
        etag: item.etag,
      };
    },
    async head(key: string) {
      const item = objects.get(key);
      if (!item) return null;
      return { httpEtag: `"${item.etag}"`, etag: item.etag };
    },
    async put(
      key: string,
      value: string,
      options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } },
    ) {
      const existing = objects.get(key);
      if (options?.onlyIf?.etagDoesNotMatch === "*" && existing) {
        return null;
      }
      if (options?.onlyIf?.etagMatches !== undefined) {
        const expected = options.onlyIf.etagMatches;
        const currentHttp = existing ? `"${existing.etag}"` : null;
        if (!existing || (existing.etag !== expected && currentHttp !== expected)) {
          return null;
        }
      }
      const nextEtag = `r2-v${++version}`;
      objects.set(key, { value, etag: nextEtag });
      return { httpEtag: `"${nextEtag}"`, etag: nextEtag };
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list(options?: { prefix?: string; limit?: number }) {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 500;
      return {
        objects: [...objects.keys()]
          .filter((k) => k.startsWith(prefix))
          .slice(0, limit)
          .map((key) => ({ key })),
      };
    },
  };
}

function assertNoProxies(value: unknown, pathStr = "root"): void {
  if (!value || typeof value !== "object") return;
  assert.equal(types.isProxy(value), false, `Found leaked Proxy at ${pathStr}`);
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoProxies(item, `${pathStr}[${idx}]`));
  } else {
    for (const [k, v] of Object.entries(value)) {
      assertNoProxies(v, `${pathStr}.${k}`);
    }
  }
}

describe("CoW draft & storage optimizations", () => {
  it("preserves referential equality for unmodified branches and leaves cached db untouched on throw or retry", async () => {
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testcowimmutability00001";

    try {
      await writeStore(wid, makeSampleDb());
      const before = await readStore(wid);

      // 1. Offer stage update shares untouched branches
      const after = await updateStore(wid, (draft) => {
        const target = draft.offers.find((o) => o.id === "off-1");
        if (target) {
          target.stage = "applied";
          target.notes = "Submitted";
        }
      });

      assertNoProxies(after);
      assert.equal(before.offers[0]!.stage, "saved");
      assert.equal(after.offers[0]!.stage, "applied");
      assert.equal(after.offers[0]!.notes, "Submitted");
      // Structural sharing: untouched branches keep exact object identity
      assert.strictEqual(after.materials, before.materials);
      assert.strictEqual(after.generatedResumes, before.generatedResumes);
      assert.strictEqual(after.dialog, before.dialog);
      assert.strictEqual(after.offers[1], before.offers[1]);
      assert.notStrictEqual(after.offers, before.offers);
      assert.notStrictEqual(after.offers[0], before.offers[0]);
      // Non-profile mutations preserve profile object identity and profile.updatedAt
      assert.strictEqual(after.profile, before.profile);
      assert.strictEqual(after.profile.updatedAt, before.profile.updatedAt);
      assert.strictEqual(after.profile.experiences, before.profile.experiences);

      // 2. Throwing mutator leaves cached db untouched
      const beforeThrow = await readStore(wid);
      await assert.rejects(
        () =>
          updateStore(wid, (draft) => {
            draft.offers[0]!.stage = "offer";
            draft.materials.pop();
            throw new Error("boom");
          }),
        /boom/,
      );
      const afterThrow = await readStore(wid);
      assert.strictEqual(afterThrow, beforeThrow);
      assert.equal(afterThrow.offers[0]!.stage, "applied");
      assert.equal(afterThrow.materials.length, 2);

      // 3. ETag conflict retry: simulate concurrent writer modifying D1 between read and write
      const beforeConflict = await readStore(wid);
      let attempts = 0;
      const manifestKey = `workspaces/${wid}/manifest.json`;
      const offer2Key = `workspaces/${wid}/offers/off-2.json`;
      const afterConflict = await updateStore(wid, (draft) => {
        attempts += 1;
        if (attempts === 1) {
          // Mutate draft AND simulate a concurrent external write to D1 so first conditional batch fails
          draft.offers[0]!.notes = "stale-attempt";
          const currentOffer2 = JSON.parse(mockD1.rows.get(offer2Key)!.value) as {
            notes: string;
          };
          currentOffer2.notes = "external-update";
          const nextOfferRev = createRevisionToken();
          mockD1.rows.set(offer2Key, {
            value: JSON.stringify(currentOffer2),
            etag: nextOfferRev,
            updated_at: Date.now(),
          });
          const manifest = JSON.parse(mockD1.rows.get(manifestKey)!.value) as {
            offerRevs: Record<string, string>;
          };
          manifest.offerRevs["off-2"] = nextOfferRev;
          mockD1.rows.set(manifestKey, {
            value: JSON.stringify(manifest),
            etag: createRevisionToken(),
            updated_at: Date.now(),
          });
        } else {
          draft.offers[0]!.notes = "retried-success";
        }
      });

      assert.equal(attempts, 2);
      // Cached snapshot from before conflict was never mutated
      assert.equal(beforeConflict.offers[0]!.notes, "Submitted");
      assert.equal(beforeConflict.offers[1]!.notes, "initial");
      // Final state has both external update and retried mutation
      assert.equal(afterConflict.offers[0]!.notes, "retried-success");
      assert.equal(afterConflict.offers[1]!.notes, "external-update");
    } finally {
      setCfContext(undefined);
    }
  });

  it("runs sanitizeProfile and computeProfileCompleteness only when profile is modified", async () => {
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testprofilecond000000001";

    try {
      await writeStore(wid, makeSampleDb());
      const initial = await readStore(wid);

      // Non-profile mutation preserves profile reference, skills reference, and profile.updatedAt
      const afterOffer = await updateStore(wid, (draft) => {
        draft.offers[0]!.stage = "greeted";
      });
      assert.strictEqual(afterOffer.profile, initial.profile);
      assert.strictEqual(afterOffer.profile.skills, initial.profile.skills);
      assert.strictEqual(afterOffer.profile.updatedAt, initial.profile.updatedAt);

      // Profile mutation runs sanitizeProfile (dedup + filter invalid) and recomputes completeness
      const afterProfile = await updateStore(wid, (draft) => {
        draft.profile.skills = ["TypeScript", "TypeScript", "待验证技能", "a", "Rust", "Go"];
        draft.profile.name = "";
      });
      assert.deepEqual(afterProfile.profile.skills, ["TypeScript", "Rust", "Go"]);
      assert.equal(afterProfile.profile.completeness, 90);
      assert.ok(afterProfile.profile.missingSlots.includes("姓名"));
    } finally {
      setCfContext(undefined);
    }
  });

  it("skips freezeStore in production and keeps it active in non-production", async () => {
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const widDev = "testfreezedev00000000001";
    const widProd = "testfreezeprod0000000001";
    const origEnv = process.env.NODE_ENV;

    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "test";
      await writeStore(widDev, makeSampleDb());
      const devDb = await readStore(widDev);
      assert.equal(Object.isFrozen(devDb), true);
      assert.equal(Object.isFrozen(devDb.offers[0]), true);

      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      await writeStore(widProd, makeSampleDb());
      const prodDb = await readStore(widProd);
      assert.equal(Object.isFrozen(prodDb), false);
      assert.equal(Object.isFrozen(prodDb.offers[0]), false);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = origEnv;
      setCfContext(undefined);
    }
  });

  it("allocates StoreSnapshot.body lazily and preserves storeResponse HTTP headers", async () => {
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testlazybody000000000001";

    try {
      await writeStore(wid, makeSampleDb());
      const db = await updateStore(wid, (draft) => {
        draft.offers[0]!.stage = "interview";
      });
      const snapshot = getStoreSnapshotForDb(db);
      assert.ok(snapshot);
      // Verify body and leanBody are defined as lazy getters rather than eagerly allocated Buffers
      const desc = Object.getOwnPropertyDescriptor(snapshot, "body");
      assert.equal(typeof desc?.get, "function");
      const leanDesc = Object.getOwnPropertyDescriptor(snapshot, "leanBody");
      assert.equal(typeof leanDesc?.get, "function");
      assert.match(snapshot.etag, /^W\/"[^"]+"$/);
      assert.match(snapshot.leanEtag, /^W\/"[^"]+"$/);

      const res = await storeResponse({ workspaceId: wid, db });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Content-Type"), "application/json; charset=utf-8");
      assert.equal(res.headers.get("Cache-Control"), "private, no-cache, must-revalidate");
      assert.equal(res.headers.get("Vary"), "Cookie");
      assert.equal(res.headers.get("ETag"), snapshot.leanEtag);

      const parsed = (await res.json()) as OfferHuntDatabase;
      assert.equal(parsed.offers[0]!.stage, "interview");
      // Accessing snapshot.body and snapshot.leanBody twice returns the same cached Buffer instances
      assert.strictEqual(snapshot.body, snapshot.body);
      assert.strictEqual(snapshot.leanBody, snapshot.leanBody);
    } finally {
      setCfContext(undefined);
    }
  });

  it("enforces optimistic concurrency in D1 and R2 modes and returns weak ETag on local disk", async () => {
    // 1. D1 conditional put parity
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    try {
      const key = "workspaces/d1parity/store.json";
      const etag1 = await cfStorePut(key, '{"v":1}', { onlyIfMissing: true });
      assert.ok(etag1 && etag1.length > 0);
      // onlyIfMissing rejects when key exists
      const dup = await cfStorePut(key, '{"v":2}', { onlyIfMissing: true });
      assert.equal(dup, null);
      // expectedEtag rejects stale token
      const stale = await cfStorePut(key, '{"v":2}', { expectedEtag: "wrong-etag" });
      assert.equal(stale, null);
      // expectedEtag accepts matching token and returns a distinct new revision token
      const etag2 = await cfStorePut(key, '{"v":2}', { expectedEtag: etag1 });
      assert.ok(etag2 && etag2 !== etag1);
      assert.equal(await cfStoreHead(key), etag2);
      const fetched = await cfStoreGet(key);
      assert.deepEqual(fetched, { text: '{"v":2}', etag: etag2 });
      await cfStoreDelete(key);
      assert.equal(await cfStoreHead(key), null);
    } finally {
      setCfContext(undefined);
    }

    // 2. R2 conditional put parity
    const mockR2 = createMockR2();
    setCfContext({ STORE_BUCKET: mockR2, OFFERHUNT_STORAGE: "r2" });
    try {
      const key = "workspaces/r2parity/store.json";
      const etag1 = await cfStorePut(key, '{"v":1}', { onlyIfMissing: true });
      assert.ok(etag1 && etag1.length > 0);
      assert.equal(await cfStorePut(key, '{"v":2}', { onlyIfMissing: true }), null);
      assert.equal(await cfStorePut(key, '{"v":2}', { expectedEtag: '"wrong"' }), null);
      const etag2 = await cfStorePut(key, '{"v":2}', { expectedEtag: etag1 });
      assert.ok(etag2 && etag2 !== etag1);
      assert.equal(await cfStoreHead(key), etag2);
      await cfStoreDelete(key);
      assert.equal(await cfStoreHead(key), null);
    } finally {
      setCfContext(undefined);
    }

    // 3. Local file mode returns non-empty weak ETag
    setCfContext(undefined);
    const localWid = "testlocaletag00000000001";
    const localDir = path.join(process.cwd(), ".offerhunt-data", "workspaces", localWid);
    try {
      await writeStore(localWid, makeSampleDb());
      const snap1 = await getStoreSnapshot(localWid);
      assert.match(snap1.etag, /^W\/"[^"]+"$/);
      assert.notEqual(snap1.etag, 'W/"missing"');

      await updateStore(localWid, (draft) => {
        draft.offers[0]!.notes = "local-updated";
      });
      const snap2 = await getStoreSnapshot(localWid);
      assert.match(snap2.etag, /^W\/"[^"]+"$/);
      assert.notEqual(snap2.etag, snap1.etag);

      await deleteStore(localWid);
    } finally {
      await rm(localDir, { recursive: true, force: true });
    }
  });

  it("matches structuredClone semantics across all 10 mutating API route patterns", () => {
    const base = makeSampleDb();
    const mutations: Array<{ name: string; fn: (draft: OfferHuntDatabase) => void }> = [
      {
        name: "store: update_offer & reorder_offers",
        fn: (draft) => {
          const moved = draft.offers.find((o) => o.id === "off-2");
          if (moved) {
            moved.stage = "applied";
            moved.notes = "moved";
          }
          for (const [idx, o] of draft.offers.entries()) {
            o.sortOrder = draft.offers.length - 1 - idx;
          }
        },
      },
      {
        name: "store: import_offer_to_resume (copies draft subtree offer.evidence into new object)",
        fn: (draft) => {
          const offer = draft.offers.find((o) => o.id === "off-1")!;
          draft.generatedResumes.unshift({
            id: `from-offer-${offer.id}`,
            sourceOfferId: offer.id,
            targetRole: `${offer.company} · ${offer.role}`,
            style: "offerhunter",
            highlight: offer.tailoredResume.highlight,
            html: offer.tailoredResume.html,
            markdown: offer.tailoredResume.markdown,
            latex: "",
            evidence: offer.evidence,
            createdAt: 123,
          });
          draft.generatedResumes = draft.generatedResumes.slice(0, 12);
        },
      },
      {
        name: "materials: toggle, delete, unshift, spread prepend",
        fn: (draft) => {
          const item = draft.materials.find((m) => m.id === "mat-1");
          if (item) item.enabled = !item.enabled;
          draft.materials = draft.materials.filter((m) => m.id !== "mat-2");
          draft.materials.unshift({
            id: "mat-3",
            name: "note",
            format: "note",
            sizeBytes: 10,
            extractedText: "hello",
            enabled: true,
            addedAt: 456,
          });
        },
      },
      {
        name: "build-resume: unshift + slice",
        fn: (draft) => {
          draft.generatedResumes.unshift({
            id: "gen-1",
            targetRole: "Backend",
            style: "minimal",
            highlight: "h",
            html: "<p>h</p>",
            markdown: "# h",
            latex: "",
            syncedProfileAt: draft.profile.updatedAt,
            createdAt: 789,
          });
          draft.generatedResumes = draft.generatedResumes.slice(0, 20);
        },
      },
      {
        name: "design-resume: reset + customCss + bidirectional sync + preference",
        fn: (draft) => {
          const rec = draft.generatedResumes.find((r) => r.id === "res-1")!;
          rec.customCss = "body { color: #000; }";
          rec.html = "<html>styled</html>";
          const linked = draft.offers.find((o) => o.id === rec.sourceOfferId);
          if (linked) linked.tailoredResume.html = rec.html;
          draft.profile.preferences = [...(draft.profile.preferences ?? []), "视觉风格偏好：黑白"];
        },
      },
      {
        name: "edit-resume: markdown + bidirectional sync + preference",
        fn: (draft) => {
          const rec = draft.generatedResumes.find((r) => r.id === "res-1")!;
          rec.markdown = "# Edited";
          const linked = draft.offers.find((o) => o.id === rec.sourceOfferId);
          if (linked) linked.tailoredResume.markdown = rec.markdown;
          draft.profile.preferences = ["简历精修偏好：精简"];
        },
      },
      {
        name: "hunt: upsert existing offer + unshift new + latestPlaybook",
        fn: (draft) => {
          draft.offers[0] = { ...draft.offers[0]!, matchScore: 98 };
          draft.offers.unshift({ ...draft.offers[1]!, id: "off-3", company: "Gamma" });
          draft.latestPlaybook = {
            strategySummary: "Focus on S-tier",
            dailyCadence: [
              { phase: "Morning", timeWindow: "9-11", action: "Outreach", targetVolume: "5" },
            ],
            channelTactics: [
              { channel: "Direct", whenToUse: "S-tier", automationTip: "Template", antiSpamRule: "1/day" },
            ],
            followUpRules: ["Follow up after 3 days"],
            csvHeaders: ["Company", "Role"],
            csvRows: [["Gamma", "Engineer"]],
          };
        },
      },
      {
        name: "import-jd: unshift new offer",
        fn: (draft) => {
          draft.offers.unshift({ ...draft.offers[0]!, id: "off-jd-1" });
        },
      },
      {
        name: "mentor: nested profile mutations + dialog push",
        fn: (draft) => {
          draft.profile.name = "林知行 (Updated)";
          draft.profile.links.push({ label: "Blog", url: "https://blog.example" });
          draft.profile.experiences[0]!.action.push("降低成本 40%");
          draft.profile.facts.push({ id: "f-3", question: "薪资", answer: "面议", addedAt: 999 });
          draft.dialog.push({ id: "msg-2", role: "mentor", content: "已更新", timestamp: 999 });
        },
      },
      {
        name: "tailor-offer & website-style: nested aestheticDna & tailoredResume update",
        fn: (draft) => {
          const rec = draft.offers.find((o) => o.id === "off-1")!;
          rec.aestheticDna = { ...rec.aestheticDna, liveInspected: true };
          rec.tailoredResume.html = "<html>restyled</html>";
          const linked = draft.generatedResumes.find((r) => r.sourceOfferId === rec.id);
          if (linked) linked.html = rec.tailoredResume.html;
        },
      },
    ];

    for (const { name, fn } of mutations) {
      const clonedBaseline = structuredClone(base);
      fn(clonedBaseline);

      const draft = createCowDraft(base);
      fn(draft);
      const cowResult = finalizeCowDraft(draft);

      assertNoProxies(cowResult, name);
      assert.deepStrictEqual(cowResult, clonedBaseline, `Mismatch in ${name}`);
      // Verify `wasDraftPropertyModified` tracks profile changes accurately
      const expectedProfileChanged = name.includes("design-resume") || name.includes("edit-resume") || name.includes("mentor");
      assert.equal(
        wasDraftPropertyModified(draft, "profile"),
        expectedProfileChanged,
        `wasDraftPropertyModified(profile) mismatch in ${name}`,
      );
    }
  });

  it("writes only changed offer and manifest in one D1 batch without serializing profile or untouched entities", async () => {
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testpartitionedoffer0001";

    try {
      const sample = makeSampleDb();
      sample.profile.avatarUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
      sample.offers[0]!.aestheticDna.website = {
        capturedAt: 1700000000000,
        headingColor: "#111111",
        thumbnail: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD",
        alignment: "left",
        density: "regular",
        structure: "columns",
        radius: 8,
        headingWeight: 600,
        titleScale: 1.2,
        divider: "hairline",
      };
      await writeStore(wid, sample);

      // Verify blobs were externalized and entity JSON holds deterministic blob refs
      const blobKeys = [...mockD1.rows.keys()].filter((k) =>
        k.startsWith(`workspaces/${wid}/blobs/`),
      );
      assert.equal(blobKeys.length, 3, "Expected 3 distinct blobs (avatar, material image, website thumbnail)");
      const storedProfile = mockD1.rows.get(`workspaces/${wid}/profile.json`)!.value;
      assert.equal(storedProfile.includes("data:image/"), false);
      assert.equal(storedProfile.includes("offerhunt-blob://"), true);
      const storedOffer1 = mockD1.rows.get(`workspaces/${wid}/offers/off-1.json`)!.value;
      assert.equal(storedOffer1.includes("data:image/"), false);
      assert.equal(storedOffer1.includes("offerhunt-blob://"), true);

      // Single-offer mutation should write ONLY offers/off-1.json and manifest.json in 1 D1 batch
      mockD1.resetTracking();
      const stringifiedTargets: unknown[] = [];
      const origStringify = JSON.stringify;
      JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
        stringifiedTargets.push(value);
        return (origStringify as (...a: unknown[]) => string)(value, ...rest);
      }) as typeof JSON.stringify;

      let updated: OfferHuntDatabase;
      try {
        updated = await updateStore(wid, (draft) => {
          const target = draft.offers.find((o) => o.id === "off-1");
          if (target) {
            target.stage = "interview";
            target.notes = "Panel scheduled";
          }
        });
      } finally {
        JSON.stringify = origStringify;
      }

      assert.equal(mockD1.batchCount, 1, "Expected 1 atomic D1 batch commit");
      assert.deepEqual(mockD1.writtenKeys, [
        `workspaces/${wid}/offers/off-1.json`,
        `workspaces/${wid}/offers-index.json`,
        `workspaces/${wid}/manifest.json`,
      ]);
      assert.deepEqual(mockD1.deletedKeys, []);
      assert.equal(
        stringifiedTargets.length,
        3,
        "Only modified offer, offers-index, and manifest should be stringified",
      );
      assert.equal(updated.offers[0]!.stage, "interview");
      assert.equal(
        updated.offers[0]!.aestheticDna.website?.thumbnail,
        "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD",
      );

      // Deleting an offer deletes ONLY offers/off-2.json and updates offers-index.json + manifest.json
      mockD1.resetTracking();
      await updateStore(wid, (draft) => {
        draft.offers = draft.offers.filter((o) => o.id !== "off-2");
      });
      assert.equal(mockD1.batchCount, 1);
      assert.deepEqual(mockD1.writtenKeys, [
        `workspaces/${wid}/offers-index.json`,
        `workspaces/${wid}/manifest.json`,
      ]);
      assert.deepEqual(mockD1.deletedKeys, [`workspaces/${wid}/offers/off-2.json`]);
      assert.equal(mockD1.rows.has(`workspaces/${wid}/offers/off-2.json`), false);

      // deleteStore cleans up manifest, branches, entities, blobs, and any legacy store.json
      mockD1.rows.set(`workspaces/${wid}/store.json`, {
        value: "{}",
        etag: "legacy-etag",
        updated_at: Date.now(),
      });
      await deleteStore(wid);
      const remaining = [...mockD1.rows.keys()].filter((k) =>
        k.startsWith(`workspaces/${wid}/`),
      );
      assert.deepEqual(remaining, []);
    } finally {
      setCfContext(undefined);
    }
  });

  it("transparently reads legacy store.json and lazily migrates to partitioned keys on first write across D1, R2, and local disk", async () => {
    const sample = makeSampleDb();
    sample.profile.avatarUrl = "data:image/png;base64,LEGACYAVATAR";

    // 1. D1 legacy read + lazy migration
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const d1Wid = "testlegacymigd1000000001";
    try {
      mockD1.rows.set(`workspaces/${d1Wid}/store.json`, {
        value: JSON.stringify(sample),
        etag: "legacy-d1-etag",
        updated_at: Date.now(),
      });
      const loaded = await readStore(d1Wid);
      assert.equal(loaded.profile.name, "林知行");
      assert.equal(loaded.profile.avatarUrl, "data:image/png;base64,LEGACYAVATAR");
      assert.equal(loaded.offers.length, 2);

      const migrated = await updateStore(d1Wid, (draft) => {
        draft.offers[0]!.stage = "offer";
      });
      assert.equal(migrated.offers[0]!.stage, "offer");
      assert.equal(migrated.profile.avatarUrl, "data:image/png;base64,LEGACYAVATAR");
      assert.equal(mockD1.rows.has(`workspaces/${d1Wid}/manifest.json`), true);
      assert.equal(mockD1.rows.has(`workspaces/${d1Wid}/offers/off-1.json`), true);
      assert.equal(mockD1.rows.has(`workspaces/${d1Wid}/store.json`), false);
    } finally {
      setCfContext(undefined);
    }

    // 2. R2 legacy read + lazy migration + deleteStore cleanup
    const mockR2 = createMockR2();
    setCfContext({ STORE_BUCKET: mockR2, OFFERHUNT_STORAGE: "r2" });
    const r2Wid = "testlegacymigr2000000001";
    try {
      await mockR2.put(`workspaces/${r2Wid}/store.json`, JSON.stringify(sample));
      const loaded = await readStore(r2Wid);
      assert.equal(loaded.offers.length, 2);
      assert.equal(loaded.materials.length, 2);

      const migrated = await updateStore(r2Wid, (draft) => {
        draft.offers[1]!.notes = "migrated-r2";
      });
      assert.equal(migrated.offers[1]!.notes, "migrated-r2");
      assert.equal(mockR2.objects.has(`workspaces/${r2Wid}/manifest.json`), true);
      assert.equal(mockR2.objects.has(`workspaces/${r2Wid}/store.json`), false);

      await deleteStore(r2Wid);
      const remainingR2 = [...mockR2.objects.keys()].filter((k) =>
        k.startsWith(`workspaces/${r2Wid}/`),
      );
      assert.deepEqual(remainingR2, []);
    } finally {
      setCfContext(undefined);
    }

    // 3. Local filesystem legacy store.json read + lazy migration + deleteStore cleanup
    const localWid = "testlegacymigloc00000001";
    const localDir = path.join(process.cwd(), ".offerhunt-data", "workspaces", localWid);
    try {
      const { mkdir, writeFile, stat } = await import("node:fs/promises");
      await mkdir(localDir, { recursive: true });
      await writeFile(path.join(localDir, "store.json"), JSON.stringify(sample), "utf-8");

      const loaded = await readStore(localWid);
      assert.equal(loaded.offers.length, 2);
      assert.equal(loaded.profile.avatarUrl, "data:image/png;base64,LEGACYAVATAR");

      const migrated = await updateStore(localWid, (draft) => {
        draft.offers[0]!.notes = "migrated-local";
      });
      assert.equal(migrated.offers[0]!.notes, "migrated-local");
      assert.equal(migrated.profile.avatarUrl, "data:image/png;base64,LEGACYAVATAR");
      await stat(path.join(localDir, "manifest.json"));
      await stat(path.join(localDir, "offers", "off-1.json"));
      await assert.rejects(() => stat(path.join(localDir, "store.json")), { code: "ENOENT" });

      await deleteStore(localWid);
      await assert.rejects(() => stat(localDir), { code: "ENOENT" });
    } finally {
      await rm(localDir, { recursive: true, force: true });
    }
  });

  it("revalidates only changed entity keys on cloud revalidation and avoids re-stringifying untouched records on next write", async () => {
    const mockD1 = createMockD1();
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    const wid = "testcloudrevalcache00001";

    try {
      await writeStore(wid, makeSampleDb());
      const snap1 = await getStoreSnapshot(wid);

      // Simulate another isolate updating ONLY offers/off-2.json and manifest.json
      const offer2Key = `workspaces/${wid}/offers/off-2.json`;
      const manifestKey = `workspaces/${wid}/manifest.json`;
      const externalOffer2 = JSON.parse(mockD1.rows.get(offer2Key)!.value) as { notes: string };
      externalOffer2.notes = "from-other-isolate";
      const newOffer2Rev = createRevisionToken();
      mockD1.rows.set(offer2Key, {
        value: JSON.stringify(externalOffer2),
        etag: newOffer2Rev,
        updated_at: Date.now(),
      });
      const manifest = JSON.parse(mockD1.rows.get(manifestKey)!.value) as {
        offerRevs: Record<string, string>;
      };
      manifest.offerRevs["off-2"] = newOffer2Rev;
      mockD1.rows.set(manifestKey, {
        value: JSON.stringify(manifest),
        etag: createRevisionToken(),
        updated_at: Date.now(),
      });

      // Revalidate snapshot: must preserve untouched references and NOT stringify anything
      let stringifyCount = 0;
      const origStringify = JSON.stringify;
      JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
        stringifyCount++;
        return origStringify(...args);
      }) as typeof JSON.stringify;

      let snap2;
      try {
        snap2 = await getStoreSnapshot(wid);
      } finally {
        JSON.stringify = origStringify;
      }

      assert.equal(stringifyCount, 0, "Cloud revalidation must not re-stringify unchanged data");
      assert.equal(snap2.db.offers[1]!.notes, "from-other-isolate");
      assert.strictEqual(snap2.db.profile, snap1.db.profile);
      assert.strictEqual(snap2.db.materials, snap1.db.materials);
      assert.strictEqual(snap2.db.generatedResumes, snap1.db.generatedResumes);
      assert.strictEqual(snap2.db.offers[0], snap1.db.offers[0]);

      // Subsequent updateStore on off-1 must stringify ONLY off-1, offers-index, and manifest (3 calls)
      mockD1.resetTracking();
      stringifyCount = 0;
      JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
        stringifyCount++;
        return origStringify(...args);
      }) as typeof JSON.stringify;
      try {
        await updateStore(wid, (draft) => {
          draft.offers[0]!.stage = "applied";
        });
      } finally {
        JSON.stringify = origStringify;
      }
      assert.equal(
        stringifyCount,
        3,
        "Post-revalidation updateStore must only stringify changed offer + offers-index + manifest",
      );
      assert.deepEqual(mockD1.writtenKeys, [
        `workspaces/${wid}/offers/off-1.json`,
        `workspaces/${wid}/offers-index.json`,
        `workspaces/${wid}/manifest.json`,
      ]);
    } finally {
      setCfContext(undefined);
    }
  });
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface InternalWorkspaceCache {
  snapshot: { fingerprint: string; db: OfferHuntDatabase } | null;
  pending: unknown;
  lastCheckedAt: number;
  cacheGeneration: number;
}

interface InternalStoreLock {
  readers: number;
  writer: boolean;
  waiters: Array<{ type: "read" | "write" }>;
}

function getWorkspaceCacheEntry(wid: string): InternalWorkspaceCache | undefined {
  const holder = globalThis as unknown as {
    __offerhuntStoreCache?: { byWorkspace: Map<string, InternalWorkspaceCache> };
  };
  return holder.__offerhuntStoreCache?.byWorkspace.get(wid);
}

function getWorkspaceLockState(wid: string): InternalStoreLock | undefined {
  const holder = globalThis as unknown as {
    __offerhuntStoreLocks?: Map<string, InternalStoreLock>;
  };
  return holder.__offerhuntStoreLocks?.get(wid);
}

describe("Cloud lock bypass & monotonic cache publishing", () => {
  it("resolves concurrent cloud getStoreSnapshot calls before a delayed updateStore finishes without acquiring store lock", async () => {
    const mockD1 = createMockD1();
    const wid = "testcloudconcwrite000001";
    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();
    let delayNextBatch = false;

    const origBatch = mockD1.batch.bind(mockD1);
    mockD1.batch = async (statements) => {
      if (delayNextBatch) {
        delayNextBatch = false;
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      return origBatch(statements);
    };

    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    try {
      await writeStore(wid, makeSampleDb());
      await getStoreSnapshot(wid);

      // Verify cloud operations do not create or acquire an in-process store lock
      assert.equal(getWorkspaceLockState(wid), undefined);

      delayNextBatch = true;
      let writeFinished = false;
      const writePromise = updateStore(wid, (draft) => {
        draft.profile.name = "Updated During Concurrency";
      }).then((res) => {
        writeFinished = true;
        return res;
      });

      await writeStarted.promise;
      assert.equal(writeFinished, false);
      assert.equal(getWorkspaceLockState(wid), undefined);

      // Launch 5 concurrent reads while the cloud write is paused in-flight
      const t0 = performance.now();
      const snapshots = await Promise.all(
        Array.from({ length: 5 }, () => getStoreSnapshot(wid)),
      );
      const elapsedMs = performance.now() - t0;

      assert.equal(
        writeFinished,
        false,
        "Concurrent cloud getStoreSnapshot calls must resolve before delayed updateStore finishes",
      );
      assert.ok(elapsedMs < 50, `Expected non-blocking concurrent reads, got ${elapsedMs.toFixed(2)}ms`);
      for (const snap of snapshots) {
        assert.equal(snap.db.profile.name, "林知行");
      }

      releaseWrite.resolve();
      const updated = await writePromise;
      assert.equal(writeFinished, true);
      assert.equal(updated.profile.name, "Updated During Concurrency");

      const afterSnap = await getStoreSnapshot(wid);
      assert.equal(afterSnap.db.profile.name, "Updated During Concurrency");
    } finally {
      releaseWrite.resolve();
      setCfContext(undefined);
    }
  });

  it("resolves concurrent cloud getStoreSnapshot calls without blocking during a delayed multi-page R2 deleteStore", async () => {
    const mockR2 = createMockR2();
    const wid = "testcloudconcdelete00001";
    const deletePageStarted = createDeferred();
    const releaseDeletePage = createDeferred();
    let trackDeletePages = false;
    let listCalls = 0;

    // Pause on the first deleteStore list page; cfStoreDeletePrefix paginates in chunks of 500
    const origList = mockR2.list.bind(mockR2);
    mockR2.list = async (options) => {
      if (trackDeletePages) {
        listCalls += 1;
        if (listCalls === 1) {
          deletePageStarted.resolve();
          await releaseDeletePage.promise;
        }
      }
      return origList(options);
    };

    setCfContext({ STORE_BUCKET: mockR2, OFFERHUNT_STORAGE: "r2" });
    try {
      await writeStore(wid, makeSampleDb());
      // Seed >500 blob keys under the workspace prefix so cfStoreDeletePrefix takes >=2 pages
      for (let i = 0; i < 505; i++) {
        mockR2.objects.set(`workspaces/${wid}/blobs/pad-${i}`, {
          value: "x",
          etag: `pad-${i}`,
        });
      }
      const beforeSnap = await getStoreSnapshot(wid);
      assert.equal(beforeSnap.db.profile.name, "林知行");
      assert.equal(getWorkspaceLockState(wid), undefined);

      trackDeletePages = true;
      let deleteFinished = false;
      const deletePromise = deleteStore(wid).then((res) => {
        deleteFinished = true;
        return res;
      });

      await deletePageStarted.promise;
      assert.equal(deleteFinished, false);

      // Concurrent reads must not block on multi-page R2 delete pagination
      const concurrentSnaps = await Promise.all([
        getStoreSnapshot(wid),
        getStoreSnapshot(wid),
        getStoreSnapshot(wid),
      ]);
      assert.equal(
        deleteFinished,
        false,
        "Concurrent cloud getStoreSnapshot calls must resolve before deleteStore finishes",
      );
      for (const snap of concurrentSnaps) {
        assert.equal(snap.db.profile.name, "林知行");
      }

      releaseDeletePage.resolve();
      const deletedDb = await deletePromise;
      assert.equal(deleteFinished, true);
      assert.equal(deletedDb.profile.name, "");
      assert.ok(listCalls >= 2, `Expected multi-page R2 delete, saw ${listCalls} list calls`);

      // Once reset completes, subsequent reads observe the empty workspace state
      const afterSnap = await getStoreSnapshot(wid);
      assert.equal(afterSnap.fingerprint, "missing");
      assert.equal(afterSnap.db.profile.name, "");
      assert.equal(afterSnap.db.offers.length, 0);
    } finally {
      releaseDeletePage.resolve();
      setCfContext(undefined);
    }
  });

  it("prevents a slow cloud getStoreSnapshot started before updateStore or deleteStore from overwriting newer cached snapshots", async () => {
    const mockD1 = createMockD1();
    const wid = "teststalereadrace0000001";
    const manifestKey = `workspaces/${wid}/manifest.json`;
    const profileKey = `workspaces/${wid}/profile.json`;

    let pauseNextEntityFetch = false;
    let pauseNextManifestRead = false;
    let readPaused = createDeferred();
    let releaseRead = createDeferred();

    const origPrepare = mockD1.prepare.bind(mockD1);
    mockD1.prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      const origBind = stmt.bind.bind(stmt);
      let boundArgs: unknown[] = [];
      stmt.bind = (...args: unknown[]) => {
        boundArgs = args;
        return origBind(...args);
      };
      const origFirst = stmt.first.bind(stmt);
      stmt.first = async <T>() => {
        const result = await origFirst<T>();
        if (pauseNextManifestRead && boundArgs.includes(manifestKey)) {
          pauseNextManifestRead = false;
          readPaused.resolve();
          await releaseRead.promise;
        }
        return result;
      };
      const origAll = stmt.all.bind(stmt);
      stmt.all = async <T>() => {
        const result = await origAll<T>();
        if (pauseNextEntityFetch && boundArgs.includes(profileKey)) {
          pauseNextEntityFetch = false;
          readPaused.resolve();
          await releaseRead.promise;
        }
        return result;
      };
      return stmt;
    };

    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    try {
      // Seed v1
      await writeStore(wid, makeSampleDb());
      const entryAfterSeed = getWorkspaceCacheEntry(wid)!;
      assert.ok(entryAfterSeed);
      const genAfterSeed = entryAfterSeed.cacheGeneration;
      assert.equal(genAfterSeed, 1);

      // Simulate another isolate writing v1-external so our slow read takes the "changed" publish path
      const extProfile = JSON.parse(mockD1.rows.get(profileKey)!.value) as { name: string };
      extProfile.name = "Stale External v1";
      const extProfileRev = createRevisionToken();
      mockD1.rows.set(profileKey, {
        value: JSON.stringify(extProfile),
        etag: extProfileRev,
        updated_at: Date.now(),
      });
      const extManifest = JSON.parse(mockD1.rows.get(manifestKey)!.value) as {
        branches: { profile: string };
      };
      extManifest.branches.profile = extProfileRev;
      mockD1.rows.set(manifestKey, {
        value: JSON.stringify(extManifest),
        etag: createRevisionToken(),
        updated_at: Date.now(),
      });

      // Part 1: Slow read fetches "Stale External v1" before committed updateStore, then pauses before publishSnapshot
      pauseNextEntityFetch = true;
      const slowReadBeforeUpdate = getStoreSnapshot(wid);
      await readPaused.promise;

      // Commit a newer updateStore while the slow read is paused
      const committedV2 = await updateStore(wid, (draft) => {
        draft.profile.name = "Committed v2";
      });
      assert.equal(committedV2.profile.name, "Committed v2");
      const entryAfterUpdate = getWorkspaceCacheEntry(wid)!;
      assert.equal(entryAfterUpdate.cacheGeneration, genAfterSeed + 1);
      assert.equal(entryAfterUpdate.snapshot?.db.profile.name, "Committed v2");

      // Release slow read — it must NOT regress WorkspaceCacheEntry.snapshot
      releaseRead.resolve();
      const slowResult1 = await slowReadBeforeUpdate;
      assert.equal(slowResult1.db.profile.name, "Stale External v1");
      assert.equal(
        entryAfterUpdate.snapshot?.db.profile.name,
        "Committed v2",
        "Stale read must not overwrite newer snapshot from committed updateStore",
      );
      assert.equal(entryAfterUpdate.cacheGeneration, genAfterSeed + 1);

      // Part 2: Slow read starts before committed deleteStore
      readPaused = createDeferred();
      releaseRead = createDeferred();
      // Force the slow read to see a manifest change so it will attempt publishSnapshot
      const extManifest2 = JSON.parse(mockD1.rows.get(manifestKey)!.value) as {
        updatedAt: number;
      };
      extManifest2.updatedAt += 1;
      mockD1.rows.set(manifestKey, {
        value: JSON.stringify(extManifest2),
        etag: createRevisionToken(),
        updated_at: Date.now(),
      });

      pauseNextManifestRead = true;
      const slowReadBeforeDelete = getStoreSnapshot(wid);
      await readPaused.promise;

      // Commit deleteStore while slow read is paused
      await deleteStore(wid);
      const entryAfterDelete = getWorkspaceCacheEntry(wid)!;
      assert.equal(entryAfterDelete.cacheGeneration, genAfterSeed + 2);
      assert.equal(entryAfterDelete.snapshot?.fingerprint, "missing");

      // Release slow read — it must NOT resurrect pre-delete snapshot in cache
      releaseRead.resolve();
      await slowReadBeforeDelete;
      assert.equal(
        entryAfterDelete.snapshot?.fingerprint,
        "missing",
        "Stale read must not overwrite empty snapshot from committed deleteStore",
      );
      assert.equal(entryAfterDelete.snapshot?.db.profile.name, "");
      assert.equal(entryAfterDelete.cacheGeneration, genAfterSeed + 2);
    } finally {
      releaseRead.resolve();
      setCfContext(undefined);
    }
  });

  it("keeps acquireStoreLock active to serialize local filesystem writeStore, updateStore, deleteStore, and reads", async () => {
    setCfContext(undefined);
    const localWid = "testlocallockserial00001";
    const localDir = path.join(process.cwd(), ".offerhunt-data", "workspaces", localWid);

    try {
      await writeStore(localWid, makeSampleDb());

      const order: string[] = [];
      let queuedReadPromise!: Promise<Awaited<ReturnType<typeof getStoreSnapshot>>>;
      let queuedUpdatePromise!: Promise<OfferHuntDatabase>;
      let queuedWritePromise!: Promise<void>;
      let queuedDeletePromise!: Promise<OfferHuntDatabase>;

      const firstUpdatePromise = updateStore(localWid, (draft) => {
        const lock = getWorkspaceLockState(localWid);
        assert.ok(lock, "Local updateStore must acquire per-workspace store lock");
        assert.equal(lock.writer, true, "Local updateStore must hold exclusive write lock");
        draft.profile.name = "Local v1";

        // Enqueue concurrent read, update, write, and delete while first writer holds lock
        queuedReadPromise = getStoreSnapshot(localWid).then((snap) => {
          order.push(`read:${snap.db.profile.name}`);
          return snap;
        });
        queuedUpdatePromise = updateStore(localWid, (d2) => {
          d2.profile.name = `${d2.profile.name}->v2`;
        }).then((db) => {
          order.push(`update2:${db.profile.name}`);
          return db;
        });
        const replacement = makeSampleDb();
        replacement.profile.name = "Local v3";
        queuedWritePromise = writeStore(localWid, replacement).then(() => {
          order.push("write3:Local v3");
        });
        queuedDeletePromise = deleteStore(localWid).then((db) => {
          order.push(`delete:${db.profile.name}`);
          return db;
        });

        assert.equal(lock.waiters.length, 4, "Concurrent local ops must wait in FIFO lock queue");
        assert.deepEqual(
          lock.waiters.map((w) => w.type),
          ["read", "write", "write", "write"],
        );
      }).then((db) => {
        order.push(`update1:${db.profile.name}`);
        return db;
      });

      await firstUpdatePromise;
      await Promise.all([
        queuedReadPromise,
        queuedUpdatePromise,
        queuedWritePromise,
        queuedDeletePromise,
      ]);

      assert.deepEqual(order, [
        "update1:Local v1",
        "read:Local v1",
        "update2:Local v1->v2",
        "write3:Local v3",
        "delete:",
      ]);

      const lockAfter = getWorkspaceLockState(localWid);
      assert.ok(lockAfter);
      assert.equal(lockAfter.writer, false);
      assert.equal(lockAfter.readers, 0);
      assert.equal(lockAfter.waiters.length, 0);
    } finally {
      await rm(localDir, { recursive: true, force: true });
    }
  });

  it("isolates in-flight cloud read promises across distinct Cloudflare Workers getCloudRequestContext() objects", async () => {
    const cfContextALS = new AsyncLocalStorage<Record<string, unknown>>();
    const mockD1 = createMockD1();
    const wid = "testcfreqisolation000001";
    const manifestKey = `workspaces/${wid}/manifest.json`;

    const reqAPaused = createDeferred();
    const releaseReqA = createDeferred();
    let manifestReadCount = 0;

    const origPrepare = mockD1.prepare.bind(mockD1);
    mockD1.prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      const origBind = stmt.bind.bind(stmt);
      let boundArgs: unknown[] = [];
      stmt.bind = (...args: unknown[]) => {
        boundArgs = args;
        return origBind(...args);
      };
      const origFirst = stmt.first.bind(stmt);
      stmt.first = async <T>() => {
        if (boundArgs.includes(manifestKey)) {
          manifestReadCount += 1;
          if (manifestReadCount === 1) {
            reqAPaused.resolve();
            await releaseReqA.promise;
          }
        }
        return origFirst<T>();
      };
      return stmt;
    };

    const origDescriptor = Object.getOwnPropertyDescriptor(globalThis, CF_CONTEXT_SYMBOL);
    Object.defineProperty(globalThis, CF_CONTEXT_SYMBOL, {
      configurable: true,
      get() {
        return cfContextALS.getStore();
      },
    });

    const env = { STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" };
    try {
      // Seed workspace in an initial request context
      await cfContextALS.run({ env, ctx: {}, cf: {} }, () => writeStore(wid, makeSampleDb()));
      manifestReadCount = 0;

      // Start Request A (distinct context object) — its manifest read pauses at reqAPaused
      let reqAFinished = false;
      const reqAPromise = cfContextALS
        .run({ env, ctx: {}, cf: {} }, () => getStoreSnapshot(wid))
        .then((snap) => {
          reqAFinished = true;
          return snap;
        });

      await reqAPaused.promise;
      assert.equal(reqAFinished, false);

      // Start Request B (distinct context object) — must NOT await Request A's promise
      const reqBSnap = await cfContextALS.run({ env, ctx: {}, cf: {} }, () =>
        getStoreSnapshot(wid),
      );
      assert.equal(reqBSnap.db.profile.name, "林知行");
      assert.equal(
        reqAFinished,
        false,
        "Request B must resolve independently without awaiting Request A's in-flight promise",
      );
      assert.equal(manifestReadCount, 2, "Each distinct request context must run its own cloud read");

      releaseReqA.resolve();
      const reqASnap = await reqAPromise;
      assert.equal(reqASnap.db.profile.name, "林知行");
    } finally {
      releaseReqA.resolve();
      delete (globalThis as Record<PropertyKey, unknown>)[CF_CONTEXT_SYMBOL];
      if (origDescriptor) {
        Object.defineProperty(globalThis, CF_CONTEXT_SYMBOL, origDescriptor);
      }
    }
  });
});

function makeLargeIndexedDb(count: number, now = 1_700_000_000_000): OfferHuntDatabase {
  const base = makeSampleDb(now);
  const largeHtml = `<html><body><h1>Resume</h1><p>${"Detailed experience content ".repeat(120)}</p></body></html>`;
  const largeMarkdown = `# Resume\n${"- Delivered measurable system improvements\n".repeat(80)}`;
  base.generatedResumes = Array.from({ length: count }, (_, idx) => ({
    id: `res-${idx + 1}`,
    sourceOfferId: `off-${idx + 1}`,
    targetRole: `Staff Engineer ${idx + 1}`,
    style: "offerhunter" as const,
    highlight: `Highlight ${idx + 1}`,
    customCss: `.page { --i: ${idx + 1}; }`,
    html: largeHtml,
    markdown: largeMarkdown,
    latex: `\\section{Resume ${idx + 1}}`,
    createdAt: now + idx,
  }));
  base.offers = Array.from({ length: count }, (_, idx) => ({
    ...base.offers[0]!,
    id: `off-${idx + 1}`,
    company: `Company ${idx + 1}`,
    role: `Senior Engineer ${idx + 1}`,
    matchScore: 70 + (idx % 30),
    aestheticDna: {
      ...base.offers[0]!.aestheticDna,
      website:
        idx % 2 === 0
          ? {
              capturedAt: now + idx,
              headingColor: "#111111",
              thumbnail: `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB${idx}`,
              alignment: "left" as const,
              density: "regular" as const,
              structure: "columns" as const,
              radius: 8,
              headingWeight: 600,
              titleScale: 1.2,
              divider: "hairline" as const,
            }
          : undefined,
    },
    tailoredResume: {
      ...base.offers[0]!.tailoredResume,
      highlight: `Tailored ${idx + 1}`,
      markdown: idx % 5 === 0 ? "" : largeMarkdown,
      html: idx % 5 === 0 ? "" : largeHtml,
    },
    notes: `Note ${idx + 1}`,
    savedAt: now + idx,
    updatedAt: now + idx,
    sortOrder: idx,
  }));
  base.latestPlaybook = {
    strategySummary: "Focus on top-tier roles",
    dailyCadence: [
      { phase: "Morning", timeWindow: "9-11", action: "Apply", targetVolume: "5" },
    ],
    channelTactics: [
      { channel: "Direct", whenToUse: "S-tier", automationTip: "Template", antiSpamRule: "1/day" },
    ],
    followUpRules: ["Follow up after 3 days"],
    csvHeaders: ["Company", "Role"],
    csvRows: [["Company 1", "Senior Engineer 1"]],
  };
  return base;
}

function clearGlobalStoreCache(): void {
  const holder = globalThis as unknown as Record<string, unknown>;
  delete holder.__offerhuntStoreCache;
}

describe("Materialized resume & offer index keys", () => {
  it("fetches at most 2 keys for scope=resumes and 3 keys for scope=offers (excl. manifest) on 50-item workspaces and matches projected payloads byte-for-byte", async () => {
    const mockD1 = createMockD1();
    const readKeys: string[] = [];
    const origPrepare = mockD1.prepare.bind(mockD1);
    mockD1.prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      let boundArgs: unknown[] = [];
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        boundArgs = args;
        return origBind(...args);
      };
      const origFirst = stmt.first.bind(stmt);
      stmt.first = async <T>() => {
        if (boundArgs.length > 0) readKeys.push(String(boundArgs[boundArgs.length - 1]));
        return origFirst<T>();
      };
      const origAll = stmt.all.bind(stmt);
      stmt.all = async <T>() => {
        if (sql.includes("WHERE key IN")) {
          for (const k of boundArgs) readKeys.push(String(k));
        }
        return origAll<T>();
      };
      return stmt;
    };

    const wid = "testindex50items00000001";
    const sample50 = makeLargeIndexedDb(50);
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });

    try {
      await writeStore(wid, sample50);
      assert.equal(mockD1.rows.has(`workspaces/${wid}/resumes-index.json`), true);
      assert.equal(mockD1.rows.has(`workspaces/${wid}/offers-index.json`), true);

      // Verify resumes scope across valid, missing, and invalid selectedId
      for (const selectedId of [undefined, "res-25", "non-existent-resume"]) {
        clearGlobalStoreCache();
        readKeys.length = 0;
        const result = await getScopedStorePayload(wid, "resumes", { selectedId });
        assert.equal(result.notModified, false);

        const nonManifestKeys = readKeys.filter((k) => k !== `workspaces/${wid}/manifest.json`);
        assert.ok(
          nonManifestKeys.length <= 2,
          `scope=resumes must read <= 2 non-manifest keys, read ${nonManifestKeys.length}: ${nonManifestKeys.join(", ")}`,
        );
        const expectedActiveId =
          selectedId && sample50.generatedResumes.some((r) => r.id === selectedId)
            ? selectedId
            : "res-1";
        assert.deepEqual(nonManifestKeys.sort(), [
          `workspaces/${wid}/resumes-index.json`,
          `workspaces/${wid}/resumes/${expectedActiveId}.json`,
        ]);
        // Regression guard: no unselected resume entity key may be fetched
        const fetchedUnselected = nonManifestKeys.filter(
          (k) => k.includes("/resumes/") && k !== `workspaces/${wid}/resumes/${expectedActiveId}.json`,
        );
        assert.deepEqual(fetchedUnselected, []);

        const expectedBody = Buffer.from(
          JSON.stringify(projectResumesStore(sample50, selectedId)),
          "utf-8",
        );
        assert.deepEqual(result.body, expectedBody);
      }

      // Verify offers scope across valid, missing, and invalid selectedId
      for (const selectedId of [undefined, "off-30", "off-1", "non-existent-offer"]) {
        clearGlobalStoreCache();
        readKeys.length = 0;
        const result = await getScopedStorePayload(wid, "offers", { selectedId });
        assert.equal(result.notModified, false);

        const nonManifestKeys = readKeys.filter((k) => k !== `workspaces/${wid}/manifest.json`);
        assert.ok(
          nonManifestKeys.length <= 3,
          `scope=offers must read <= 3 non-manifest keys, read ${nonManifestKeys.length}: ${nonManifestKeys.join(", ")}`,
        );
        const expectedActiveId =
          selectedId && sample50.offers.some((o) => o.id === selectedId) ? selectedId : "off-1";
        assert.deepEqual(nonManifestKeys.sort(), [
          `workspaces/${wid}/latestPlaybook.json`,
          `workspaces/${wid}/offers-index.json`,
          `workspaces/${wid}/offers/${expectedActiveId}.json`,
        ]);
        // Regression guard: no unselected offer entity key may be fetched
        const fetchedUnselected = nonManifestKeys.filter(
          (k) => k.includes("/offers/") && k !== `workspaces/${wid}/offers/${expectedActiveId}.json`,
        );
        assert.deepEqual(fetchedUnselected, []);

        const expectedBody = Buffer.from(
          JSON.stringify(projectOffersStore(sample50, selectedId)),
          "utf-8",
        );
        assert.deepEqual(result.body, expectedBody);
      }
    } finally {
      clearGlobalStoreCache();
      setCfContext(undefined);
    }
  });

  it("falls back transparently when index keys are absent, corrupt, or out of sync, and populates them on next write", async () => {
    const mockD1 = createMockD1();
    const wid = "testindexfallback0000001";
    const sample = makeLargeIndexedDb(5);
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });

    try {
      await writeStore(wid, sample);
      const manifestKey = `workspaces/${wid}/manifest.json`;
      const resumesIdxKey = `workspaces/${wid}/resumes-index.json`;
      const offersIdxKey = `workspaces/${wid}/offers-index.json`;

      // 1. Legacy v2 manifest without resumesIndex / offersIndex + missing index keys
      const manifestObj = JSON.parse(mockD1.rows.get(manifestKey)!.value) as Record<string, unknown>;
      delete manifestObj.resumesIndex;
      delete manifestObj.offersIndex;
      mockD1.rows.set(manifestKey, {
        value: JSON.stringify(manifestObj),
        etag: createRevisionToken(),
        updated_at: Date.now(),
      });
      mockD1.rows.delete(resumesIdxKey);
      mockD1.rows.delete(offersIdxKey);

      clearGlobalStoreCache();
      const legacyResumes = await getScopedStorePayload(wid, "resumes", { selectedId: "res-3" });
      assert.equal(legacyResumes.notModified, false);
      assert.deepEqual(
        legacyResumes.body,
        Buffer.from(JSON.stringify(projectResumesStore(sample, "res-3")), "utf-8"),
      );

      clearGlobalStoreCache();
      const legacyOffers = await getScopedStorePayload(wid, "offers", { selectedId: "off-4" });
      assert.equal(legacyOffers.notModified, false);
      assert.deepEqual(
        legacyOffers.body,
        Buffer.from(JSON.stringify(projectOffersStore(sample, "off-4")), "utf-8"),
      );

      // Next unrelated updateStore (profile only) must backfill both missing index keys
      clearGlobalStoreCache();
      mockD1.resetTracking();
      await updateStore(wid, (draft) => {
        draft.profile.name = "Backfilled User";
      });
      assert.equal(mockD1.rows.has(resumesIdxKey), true);
      assert.equal(mockD1.rows.has(offersIdxKey), true);
      assert.equal(mockD1.writtenKeys.includes(resumesIdxKey), true);
      assert.equal(mockD1.writtenKeys.includes(offersIdxKey), true);

      // Subsequent unrelated updateStore must NOT rewrite unchanged index keys
      mockD1.resetTracking();
      await updateStore(wid, (draft) => {
        draft.profile.name = "Unrelated Update 2";
      });
      assert.equal(mockD1.writtenKeys.includes(resumesIdxKey), false);
      assert.equal(mockD1.writtenKeys.includes(offersIdxKey), false);

      // 2. Corrupt JSON in index keys triggers transparent fallback
      mockD1.rows.set(resumesIdxKey, {
        value: "{not-valid-json",
        etag: createRevisionToken(),
        updated_at: Date.now(),
      });
      mockD1.rows.set(offersIdxKey, {
        value: "[]", // out-of-sync length
        etag: createRevisionToken(),
        updated_at: Date.now(),
      });

      clearGlobalStoreCache();
      const corruptResumes = await getScopedStorePayload(wid, "resumes", { selectedId: "res-2" });
      assert.equal(corruptResumes.notModified, false);
      assert.deepEqual(
        corruptResumes.body,
        Buffer.from(JSON.stringify(projectResumesStore(sample, "res-2")), "utf-8"),
      );

      clearGlobalStoreCache();
      const outOfSyncOffers = await getScopedStorePayload(wid, "offers", { selectedId: "off-2" });
      assert.equal(outOfSyncOffers.notModified, false);
      assert.deepEqual(
        outOfSyncOffers.body,
        Buffer.from(JSON.stringify(projectOffersStore(sample, "off-2")), "utf-8"),
      );
    } finally {
      clearGlobalStoreCache();
      setCfContext(undefined);
    }
  });

  it("updates index keys atomically on delete and reorder, and removes them on deleteStore across D1, R2, and local disk", async () => {
    const sample = makeLargeIndexedDb(4);

    // 1. D1: reorder + delete + deleteStore
    const mockD1 = createMockD1();
    const d1Wid = "testindexmutd10000000001";
    setCfContext({ STORE_DB: mockD1, OFFERHUNT_STORAGE: "d1" });
    try {
      await writeStore(d1Wid, sample);
      mockD1.resetTracking();
      const afterReorder = await updateStore(d1Wid, (draft) => {
        draft.offers = [draft.offers[2]!, draft.offers[0]!];
        draft.generatedResumes = [draft.generatedResumes[3]!, draft.generatedResumes[1]!];
      });
      assert.equal(mockD1.batchCount, 1);
      assert.equal(mockD1.writtenKeys.includes(`workspaces/${d1Wid}/offers-index.json`), true);
      assert.equal(mockD1.writtenKeys.includes(`workspaces/${d1Wid}/resumes-index.json`), true);

      clearGlobalStoreCache();
      const scopedRes = await getScopedStorePayload(d1Wid, "resumes");
      assert.equal(scopedRes.notModified, false);
      assert.deepEqual(
        scopedRes.body,
        Buffer.from(JSON.stringify(projectResumesStore(afterReorder)), "utf-8"),
      );

      clearGlobalStoreCache();
      const scopedOff = await getScopedStorePayload(d1Wid, "offers", { selectedId: "off-1" });
      assert.equal(scopedOff.notModified, false);
      assert.deepEqual(
        scopedOff.body,
        Buffer.from(JSON.stringify(projectOffersStore(afterReorder, "off-1")), "utf-8"),
      );

      await deleteStore(d1Wid);
      assert.equal(mockD1.rows.has(`workspaces/${d1Wid}/resumes-index.json`), false);
      assert.equal(mockD1.rows.has(`workspaces/${d1Wid}/offers-index.json`), false);
    } finally {
      clearGlobalStoreCache();
      setCfContext(undefined);
    }

    // 2. R2: parity + deleteStore cleanup
    const mockR2 = createMockR2();
    const r2Wid = "testindexmutr20000000001";
    setCfContext({ STORE_BUCKET: mockR2, OFFERHUNT_STORAGE: "r2" });
    try {
      await writeStore(r2Wid, sample);
      assert.equal(mockR2.objects.has(`workspaces/${r2Wid}/resumes-index.json`), true);
      assert.equal(mockR2.objects.has(`workspaces/${r2Wid}/offers-index.json`), true);

      clearGlobalStoreCache();
      const r2Res = await getScopedStorePayload(r2Wid, "resumes", { selectedId: "res-2" });
      assert.equal(r2Res.notModified, false);
      assert.deepEqual(
        r2Res.body,
        Buffer.from(JSON.stringify(projectResumesStore(sample, "res-2")), "utf-8"),
      );

      await deleteStore(r2Wid);
      assert.equal(mockR2.objects.has(`workspaces/${r2Wid}/resumes-index.json`), false);
      assert.equal(mockR2.objects.has(`workspaces/${r2Wid}/offers-index.json`), false);
    } finally {
      clearGlobalStoreCache();
      setCfContext(undefined);
    }

    // 3. Local disk: parity + deleteStore cleanup
    const localWid = "testindexmutloc000000001";
    const localDir = path.join(process.cwd(), ".offerhunt-data", "workspaces", localWid);
    setCfContext(undefined);
    try {
      const { stat } = await import("node:fs/promises");
      await writeStore(localWid, sample);
      await stat(path.join(localDir, "resumes-index.json"));
      await stat(path.join(localDir, "offers-index.json"));

      clearGlobalStoreCache();
      const localOff = await getScopedStorePayload(localWid, "offers", { selectedId: "off-3" });
      assert.equal(localOff.notModified, false);
      assert.deepEqual(
        localOff.body,
        Buffer.from(JSON.stringify(projectOffersStore(sample, "off-3")), "utf-8"),
      );

      await deleteStore(localWid);
      await assert.rejects(() => stat(localDir), { code: "ENOENT" });
    } finally {
      clearGlobalStoreCache();
      await rm(localDir, { recursive: true, force: true });
    }
  });
});
