import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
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
  getStoreSnapshot,
  getStoreSnapshotForDb,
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
  const db = {
    rows,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              const key = String(args[0]);
              const row = rows.get(key);
              if (!row) return null;
              if (sql.includes("SELECT value, etag")) {
                return { value: row.value, etag: row.etag } as T;
              }
              return { etag: row.etag } as T;
            },
            async all<T>() {
              const [start, end, limit] = args as [string, string, number];
              const results = [...rows.keys()]
                .filter((k) => k >= start && k < end)
                .sort()
                .slice(0, limit)
                .map((key) => ({ key }));
              return { results: results as T[] };
            },
            async run() {
              if (sql.startsWith("INSERT OR IGNORE")) {
                const [key, value, etag, updatedAt] = args as [string, string, string, number];
                if (rows.has(key)) return { success: true, meta: { changes: 0 } };
                rows.set(key, { value, etag, updated_at: updatedAt });
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.startsWith("UPDATE kv_blobs")) {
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
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.startsWith("INSERT INTO kv_blobs")) {
                const [key, value, etag, updatedAt] = args as [string, string, string, number];
                rows.set(key, { value, etag, updated_at: updatedAt });
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.startsWith("DELETE FROM kv_blobs")) {
                const key = String(args[0]);
                const existed = rows.delete(key);
                return { success: true, meta: { changes: existed ? 1 : 0 } };
              }
              return { success: true, meta: { changes: 0 } };
            },
          };
        },
      };
    },
  };
  return db;
}

function createMockR2() {
  const objects = new Map<string, { value: string; etag: string }>();
  let version = 0;
  return {
    objects,
    async get(key: string) {
      const item = objects.get(key);
      if (!item) return null;
      return {
        async text() {
          return item.value;
        },
        httpEtag: `"${item.etag}"`,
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
      // profile.updatedAt updated without mutating cached before.profile
      assert.ok(after.profile.updatedAt >= before.profile.updatedAt);
      assert.notStrictEqual(after.profile, before.profile);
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
      const key = `workspaces/${wid}/store.json`;
      const afterConflict = await updateStore(wid, (draft) => {
        attempts += 1;
        if (attempts === 1) {
          // Mutate draft AND simulate a concurrent external write to D1 so first conditional put fails
          draft.offers[0]!.notes = "stale-attempt";
          const currentRow = mockD1.rows.get(key)!;
          const externalDb = JSON.parse(currentRow.value) as OfferHuntDatabase;
          externalDb.offers[1]!.notes = "external-update";
          mockD1.rows.set(key, {
            value: JSON.stringify(externalDb),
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

      // Non-profile mutation preserves skills reference and still updates updatedAt
      const afterOffer = await updateStore(wid, (draft) => {
        draft.offers[0]!.stage = "greeted";
      });
      assert.strictEqual(afterOffer.profile.skills, initial.profile.skills);
      assert.ok(afterOffer.profile.updatedAt >= initial.profile.updatedAt);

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
});
