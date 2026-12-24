import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { POST as postTelemetry } from "@/app/api/telemetry/route";
import { MemoryRateLimitBackend, setRateLimitBackend } from "@/lib/security/rate-limit";
import { cfStoreListRange, cfStoreListValues } from "@/lib/storage/cf-store";
import {
  createTelemetryAggregator,
  recordTelemetryEvent,
  summarizeTelemetry,
  type TelemetryRecord,
  type TelemetrySummary,
} from "@/lib/telemetry/events";

const execFileAsync = promisify(execFile);

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");

interface MockD1QueryLog {
  sql: string;
  bindings: unknown[];
}

function createMockD1(entries: Map<string, string>) {
  const queries: MockD1QueryLog[] = [];
  const sortedKeys = [...entries.keys()].sort();

  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          bindings = values;
          return stmt;
        },
        async first<T>() {
          queries.push({ sql, bindings: [...bindings] });
          const key = String(bindings[0] ?? "");
          const val = entries.get(key);
          if (val === undefined) return null;
          return { value: val, etag: "mock-etag" } as unknown as T;
        },
        async all<T>() {
          queries.push({ sql, bindings: [...bindings] });
          const start = String(bindings[0] ?? "");
          const end = String(bindings[1] ?? "");
          const limit = Number(bindings[2] ?? 500);
          const strictLower = sql.includes("key > ?");
          const rows: Array<{ key: string; value: string }> = [];
          for (const key of sortedKeys) {
            const matchesLower = strictLower ? key > start : key >= start;
            if (matchesLower && key < end) {
              rows.push({ key, value: entries.get(key)! });
              if (rows.length >= limit) break;
            }
          }
          return { results: rows as unknown as T[] };
        },
        async run() {
          queries.push({ sql, bindings: [...bindings] });
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };

  return { db, queries };
}

function withCloudflareEnv<T>(
  env: Record<string, unknown> | undefined,
  fn: () => Promise<T>,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<T> {
  const globalObj = globalThis as Record<symbol, unknown>;
  const prevContext = globalObj[CF_CONTEXT_SYMBOL];
  const prevStorageEnv = process.env.OFFERHUNT_STORAGE;
  if (env) {
    globalObj[CF_CONTEXT_SYMBOL] = ctx ? { env, ctx } : { env };
    if (typeof env.OFFERHUNT_STORAGE === "string") {
      process.env.OFFERHUNT_STORAGE = env.OFFERHUNT_STORAGE;
    } else {
      delete process.env.OFFERHUNT_STORAGE;
    }
  } else {
    delete globalObj[CF_CONTEXT_SYMBOL];
    delete process.env.OFFERHUNT_STORAGE;
  }

  return fn().finally(() => {
    if (prevContext === undefined) {
      delete globalObj[CF_CONTEXT_SYMBOL];
    } else {
      globalObj[CF_CONTEXT_SYMBOL] = prevContext;
    }
    if (prevStorageEnv === undefined) {
      delete process.env.OFFERHUNT_STORAGE;
    } else {
      process.env.OFFERHUNT_STORAGE = prevStorageEnv;
    }
  });
}

function formatDateKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** Reference baseline implementation matching the pre-optimization full-array sort behavior. */
function baselineSummarizeRecords(days: number, records: TelemetryRecord[]): TelemetrySummary {
  const users = new Set<string>();
  const authUnlockedUsers = new Set<string>();
  const workspaceEnteredUsers = new Set<string>();
  const assistantQuestionShownUsers = new Set<string>();
  const conversationStartedUsers = new Set<string>();
  const userRepliedUsers = new Set<string>();
  const profilePatchCreatedUsers = new Set<string>();
  const mentoredUsers = new Set<string>();
  const huntedUsers = new Set<string>();
  const ahaUsers = new Set<string>();
  const upgradeUsers = new Set<string>();
  const pricingVotes: Record<string, number> = {};
  const referralsByCode: Record<string, number> = {};
  const eventCounts: Record<string, number> = {};
  const recentErrors: TelemetrySummary["recentErrors"] = [];
  const feedbacks: TelemetrySummary["feedbacks"] = [];

  for (const r of records) {
    users.add(r.widHash);
    eventCounts[r.event] = (eventCounts[r.event] ?? 0) + 1;
    if (r.event === "auth_unlocked") authUnlockedUsers.add(r.widHash);
    if (r.event === "workspace_entered") workspaceEnteredUsers.add(r.widHash);
    if (r.event === "assistant_question_shown") assistantQuestionShownUsers.add(r.widHash);
    if (r.event === "conversation_started") conversationStartedUsers.add(r.widHash);
    if (r.event === "user_replied") userRepliedUsers.add(r.widHash);
    if (r.event === "profile_patch_created") profilePatchCreatedUsers.add(r.widHash);
    if (r.event === "mentor_completed") mentoredUsers.add(r.widHash);
    if (r.event === "hunt_completed") huntedUsers.add(r.widHash);
    if (r.event === "resume_exported" || r.event === "outreach_copied") ahaUsers.add(r.widHash);
    if (r.event === "tier_modal_opened") upgradeUsers.add(r.widHash);
    if (r.event === "pricing_vote" && typeof r.meta?.price === "string") {
      pricingVotes[r.meta.price] = (pricingVotes[r.meta.price] ?? 0) + 1;
    }
    if (r.event === "referral_attributed" && typeof r.meta?.ref === "string") {
      referralsByCode[r.meta.ref] = (referralsByCode[r.meta.ref] ?? 0) + 1;
    }
    if (r.event.endsWith("_error") || r.event.endsWith("_failed")) {
      recentErrors.push({ ts: r.ts, event: r.event, meta: r.meta });
    }
    if (r.event === "feedback_submitted" && r.feedback) {
      feedbacks.push({
        ts: r.ts,
        widHash: r.widHash,
        rating: r.feedback.rating,
        context: r.feedback.context,
        comment: r.feedback.comment,
      });
    }
  }

  recentErrors.sort((a, b) => b.ts - a.ts);
  feedbacks.sort((a, b) => b.ts - a.ts);

  return {
    days,
    totalEvents: records.length,
    uniqueUsers: users.size,
    eventCounts,
    funnel: {
      visited: users.size,
      authUnlocked: authUnlockedUsers.size,
      workspaceEntered: workspaceEnteredUsers.size,
      assistantQuestionShown: assistantQuestionShownUsers.size,
      conversationStarted: conversationStartedUsers.size,
      userReplied: userRepliedUsers.size,
      profilePatchCreated: profilePatchCreatedUsers.size,
      mentored: mentoredUsers.size,
      hunted: huntedUsers.size,
      ahaAction: ahaUsers.size,
      openedUpgrade: upgradeUsers.size,
    },
    pricingVotes,
    referralsByCode,
    recentErrors: recentErrors.slice(0, 50),
    feedbacks: feedbacks.slice(0, 100),
  };
}

function buildSyntheticDataset(days: number, eventsPerDay: number, now = Date.now()) {
  const entries = new Map<string, string>();
  const orderedRecords: TelemetryRecord[] = [];
  const funnelEvents = [
    "app_loaded",
    "auth_unlocked",
    "workspace_entered",
    "assistant_question_shown",
    "conversation_started",
    "user_replied",
    "profile_patch_created",
    "mentor_completed",
    "hunt_completed",
    "resume_exported",
    "outreach_copied",
    "tier_modal_opened",
    "pricing_vote",
    "referral_attributed",
    "mentor_error",
    "website_style_failed",
    "feedback_submitted",
  ] as const;

  for (let d = 0; d < days; d++) {
    const dayTs = now - d * 24 * 60 * 60 * 1000;
    const date = formatDateKey(dayTs);
    const dayKeys: Array<{ key: string; record: TelemetryRecord }> = [];

    for (let i = 0; i < eventsPerDay; i++) {
      const event = funnelEvents[(d * eventsPerDay + i) % funnelEvents.length];
      // Intentionally create timestamp ties every 3 events to exercise tie-breaking
      const ts = dayTs - Math.floor(i / 3) * 1000;
      const widHash = `user_${(i % 40).toString().padStart(3, "0")}`;
      const record: TelemetryRecord = {
        ts,
        date,
        event,
        widHash,
        ...(event === "pricing_vote"
          ? { meta: { price: i % 2 === 0 ? "$9/mo" : "$19/mo" } }
          : event === "referral_attributed"
            ? { meta: { ref: `REF_${i % 5}` } }
            : event.endsWith("_error") || event.endsWith("_failed")
              ? { meta: { seq: d * eventsPerDay + i, code: 500 + (i % 4) } }
              : {}),
        ...(event === "feedback_submitted"
          ? {
              feedback: {
                rating: i % 3 === 0 ? "up" : i % 3 === 1 ? "down" : "note",
                context: i % 2 === 0 ? "resume" : "hunt",
                ...(i % 4 === 0 ? {} : { comment: `comment-${d}-${i}` }),
              },
            }
          : {}),
      };
      const key = `telemetry/${date}/${String(i).padStart(4, "0")}-${ts}.json`;
      entries.set(key, JSON.stringify(record));
      dayKeys.push({ key, record });
    }

    dayKeys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const item of dayKeys.slice(0, 500)) {
      orderedRecords.push(item.record);
    }
  }

  return { entries, orderedRecords };
}

describe("cfStoreListRange, cfStoreListValues & summarizeTelemetry", () => {
  it("issues 1 SQL range query for summarizeTelemetry(7) with 500 events/day on D1", async () => {
    const now = Date.now();
    const { entries, orderedRecords } = buildSyntheticDataset(7, 500, now);
    const { db, queries } = createMockD1(entries);

    const summary = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(7),
    );

    assert.equal(queries.length, 1);
    assert.equal(
      queries[0].sql,
      "SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?",
    );
    assert.equal(queries[0].bindings[2], 3500);
    assert.deepStrictEqual(summary, baselineSummarizeRecords(7, orderedRecords));
  });

  it("issues 1 SQL range query for summarizeTelemetry(30) with 500 events/day on D1", async () => {
    const now = Date.now();
    const { entries, orderedRecords } = buildSyntheticDataset(30, 500, now);
    const { db, queries } = createMockD1(entries);

    const summary = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(30),
    );

    assert.equal(queries.length, 1);
    assert.equal(
      queries[0].sql,
      "SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?",
    );
    assert.equal(queries[0].bindings[2], 15000);
    assert.deepStrictEqual(summary, baselineSummarizeRecords(30, orderedRecords));
  });

  it("supports keyset pagination in cfStoreListRange when a D1 page reaches pageSize", async () => {
    const entries = new Map<string, string>();
    // Add keys before, inside, and after the target range
    entries.set("telemetry/2026-12-19/0000.json", JSON.stringify({ idx: -1 }));
    for (let i = 0; i < 35; i++) {
      const key = `telemetry/2026-12-20/${String(i).padStart(4, "0")}.json`;
      entries.set(key, JSON.stringify({ idx: i }));
    }
    entries.set("telemetry/2026-12-21/0000.json", JSON.stringify({ idx: 999 }));

    const { db, queries } = createMockD1(entries);

    // Case 1: Cap reached across 3 pages (10 + 10 + 5 = 25)
    const capped = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => cfStoreListRange("telemetry/2026-12-20/", "telemetry/2026-12-21/", 25, 10),
    );
    assert.equal(queries.length, 3);
    assert.equal(
      queries[0].sql,
      "SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?",
    );
    assert.equal(
      queries[1].sql,
      "SELECT key, value FROM kv_blobs WHERE key > ? AND key < ? ORDER BY key ASC LIMIT ?",
    );
    assert.equal(
      queries[2].sql,
      "SELECT key, value FROM kv_blobs WHERE key > ? AND key < ? ORDER BY key ASC LIMIT ?",
    );
    assert.equal(capped.length, 25);
    assert.deepStrictEqual(
      capped.map((item) => JSON.parse(item.text).idx),
      Array.from({ length: 25 }, (_, i) => i),
    );

    // Case 2: Exhausts range across 4 pages (10 + 10 + 10 + 5 = 35) without dropping events
    queries.length = 0;
    const allInRange = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => cfStoreListRange("telemetry/2026-12-20/", "telemetry/2026-12-21/", 100, 10),
    );
    assert.equal(queries.length, 4);
    assert.equal(allInRange.length, 35);
    assert.deepStrictEqual(
      allInRange.map((item) => JSON.parse(item.text).idx),
      Array.from({ length: 35 }, (_, i) => i),
    );
  });

  it("enforces row cap, days clamping [1, 30], single-day equivalence, and skips malformed JSON", async () => {
    const now = Date.now();
    const today = formatDateKey(now);
    const entries = new Map<string, string>();
    const cappedValidRecords: TelemetryRecord[] = [];
    const allValidRecords: TelemetryRecord[] = [];

    // 520 keys for today, with malformed JSON mixed in
    for (let i = 0; i < 520; i++) {
      const key = `telemetry/${today}/${String(i).padStart(4, "0")}.json`;
      if (i % 50 === 0) {
        entries.set(key, "{not-valid-json");
      } else {
        const rec: TelemetryRecord = {
          ts: now - i,
          date: today,
          event: "app_loaded",
          widHash: `u_${i}`,
        };
        entries.set(key, JSON.stringify(rec));
        allValidRecords.push(rec);
        if (i < 500) cappedValidRecords.push(rec);
      }
    }

    const { db, queries } = createMockD1(entries);

    const low = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(0),
    );
    assert.equal(low.days, 1);
    assert.equal(queries.length, 1);
    assert.deepStrictEqual(low, baselineSummarizeRecords(1, cappedValidRecords));

    queries.length = 0;
    const oneDay = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(1),
    );
    assert.equal(oneDay.days, 1);
    assert.equal(queries.length, 1);
    assert.deepStrictEqual(oneDay, baselineSummarizeRecords(1, cappedValidRecords));

    queries.length = 0;
    const high = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(99),
    );
    assert.equal(high.days, 30);
    assert.equal(queries.length, 1);
    assert.deepStrictEqual(high, baselineSummarizeRecords(30, allValidRecords));
  });

  it("bounds R2 fallback fetches to concurrency 6, preserves key order, and skips null objects", async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `telemetry/2026-12-21/${String(i).padStart(3, "0")}.json`);
    let activeFetches = 0;
    let peakConcurrency = 0;
    let listCalls = 0;

    const mockBucket = {
      async list(options?: { prefix?: string; limit?: number }) {
        listCalls++;
        const prefix = options?.prefix ?? "";
        const limit = options?.limit ?? 500;
        return {
          objects: keys
            .filter((k) => k.startsWith(prefix))
            .slice(0, limit)
            .map((key) => ({ key })),
        };
      },
      async get(key: string) {
        activeFetches++;
        peakConcurrency = Math.max(peakConcurrency, activeFetches);
        // Variable delay so out-of-order completion would happen if ordering wasn't preserved
        const idx = Number(key.slice(-8, -5));
        await new Promise((resolve) => setTimeout(resolve, 15 - (idx % 5) * 3));
        activeFetches--;
        if (idx === 7) return null; // Simulate missing/deleted object
        return {
          async text() {
            return JSON.stringify({ key, idx });
          },
        };
      },
      async head() {
        return null;
      },
      async put() {
        return null;
      },
      async delete() {},
    };

    const items = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "r2", STORE_BUCKET: mockBucket },
      () => cfStoreListValues("telemetry/2026-12-21/", 500),
    );

    assert.equal(listCalls, 1);
    assert.equal(peakConcurrency, 6);
    assert.equal(items.length, 24);
    const expectedKeys = keys.filter((_, i) => i !== 7);
    assert.deepStrictEqual(
      items.map((item) => item.key),
      expectedKeys,
    );
  });

  it("scans multi-day R2 prefixes concurrently while keeping total in-flight requests <= 6", async () => {
    const now = Date.now();
    const { entries, orderedRecords } = buildSyntheticDataset(7, 12, now);
    const sortedKeys = [...entries.keys()].sort();
    let activeRequests = 0;
    let peakRequests = 0;
    let peakListConcurrency = 0;
    let activeLists = 0;
    let listCalls = 0;

    const mockBucket = {
      async list(options?: { prefix?: string; limit?: number }) {
        listCalls++;
        activeLists++;
        activeRequests++;
        peakListConcurrency = Math.max(peakListConcurrency, activeLists);
        peakRequests = Math.max(peakRequests, activeRequests);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeLists--;
        activeRequests--;
        const prefix = options?.prefix ?? "";
        const limit = options?.limit ?? 500;
        return {
          objects: sortedKeys
            .filter((k) => k.startsWith(prefix))
            .slice(0, limit)
            .map((key) => ({ key })),
        };
      },
      async get(key: string) {
        activeRequests++;
        peakRequests = Math.max(peakRequests, activeRequests);
        await new Promise((resolve) => setTimeout(resolve, 5));
        activeRequests--;
        const text = entries.get(key);
        if (text === undefined) return null;
        return {
          async text() {
            return text;
          },
        };
      },
      async head() {
        return null;
      },
      async put() {
        return null;
      },
      async delete() {},
    };

    const summary = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "r2", STORE_BUCKET: mockBucket },
      () => summarizeTelemetry(7),
    );

    assert.equal(listCalls, 7);
    assert.equal(peakListConcurrency, 6);
    assert.ok(peakRequests <= 6, `Expected peak R2 concurrency <= 6, got ${peakRequests}`);
    assert.deepStrictEqual(summary, baselineSummarizeRecords(7, orderedRecords));
  });

  it("matches baseline exactly on error tie-breaking, feedback truncation, and all funnel stages", () => {
    const records: TelemetryRecord[] = [];
    const baseTs = 1_760_000_000_000;

    // Generate 120 errors with heavy timestamp collisions and non-monotonic arrival
    for (let i = 0; i < 120; i++) {
      records.push({
        ts: baseTs + (i % 7) * 1000,
        date: "2026-12-21",
        event: i % 2 === 0 ? "mentor_error" : "website_style_failed",
        widHash: `err_user_${i % 10}`,
        meta: { order: i },
      });
    }

    // Generate 220 feedbacks with timestamp collisions and optional comments
    for (let i = 0; i < 220; i++) {
      records.push({
        ts: baseTs + (i % 11) * 500,
        date: "2026-12-21",
        event: "feedback_submitted",
        widHash: `fb_user_${i % 15}`,
        feedback: {
          rating: i % 3 === 0 ? "up" : i % 3 === 1 ? "down" : "note",
          context: i % 2 === 0 ? "global" : "resume",
          ...(i % 5 === 0 ? {} : { comment: `fb-${i}` }),
        },
      });
    }

    const aggregator = createTelemetryAggregator(7);
    let peakErrors = 0;
    let peakFeedbacks = 0;
    for (const r of records) {
      aggregator.ingest(r);
      const sizes = aggregator.getBufferSizes();
      peakErrors = Math.max(peakErrors, sizes.recentErrors);
      peakFeedbacks = Math.max(peakFeedbacks, sizes.feedbacks);
    }

    assert.equal(peakErrors, 50);
    assert.equal(peakFeedbacks, 100);
    assert.deepStrictEqual(aggregator.finalize(), baselineSummarizeRecords(7, records));
  });

  it("reads multiple local NDJSON files concurrently, skips old files, and matches baseline", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "offerhunt-tel-test-"));
    const prevCwd = process.cwd();
    const now = Date.now();
    const today = formatDateKey(now);
    const twoDaysAgo = formatDateKey(now - 2 * 24 * 60 * 60 * 1000);
    const fiveDaysAgo = formatDateKey(now - 5 * 24 * 60 * 60 * 1000);
    const oldDate = formatDateKey(now - 20 * 24 * 60 * 60 * 1000);

    try {
      const telDir = path.join(tmpDir, ".offerhunt-data", "telemetry");
      await mkdir(telDir, { recursive: true });

      const todayRecords: TelemetryRecord[] = [
        { ts: now - 100, date: today, event: "auth_unlocked", widHash: "u1" },
        { ts: now - 90, date: today, event: "mentor_error", widHash: "u1", meta: { step: 1 } },
        {
          ts: now - 80,
          date: today,
          event: "feedback_submitted",
          widHash: "u2",
          feedback: { rating: "up", context: "global", comment: "great" },
        },
      ];
      const twoDaysAgoRecords: TelemetryRecord[] = [
        {
          ts: now - 2 * 24 * 60 * 60 * 1000,
          date: twoDaysAgo,
          event: "pricing_vote",
          widHash: "u3",
          meta: { price: "$19/mo" },
        },
      ];
      const fiveDaysAgoRecords: TelemetryRecord[] = [
        {
          ts: now - 5 * 24 * 60 * 60 * 1000,
          date: fiveDaysAgo,
          event: "referral_attributed",
          widHash: "u4",
          meta: { ref: "FRIEND1" },
        },
      ];
      const oldRecord: TelemetryRecord = {
        ts: now - 20 * 24 * 60 * 60 * 1000,
        date: oldDate,
        event: "app_loaded",
        widHash: "old_user",
      };

      await writeFile(
        path.join(telDir, `${today}.ndjson`),
        `${todayRecords.map((r) => JSON.stringify(r)).join("\n")}\n{malformed-json\n`,
        "utf-8",
      );
      await writeFile(
        path.join(telDir, `${twoDaysAgo}.ndjson`),
        `${twoDaysAgoRecords.map((r) => JSON.stringify(r)).join("\n")}\n`,
        "utf-8",
      );
      await writeFile(
        path.join(telDir, `${fiveDaysAgo}.ndjson`),
        `${fiveDaysAgoRecords.map((r) => JSON.stringify(r)).join("\n")}\n`,
        "utf-8",
      );
      await writeFile(
        path.join(telDir, `${oldDate}.ndjson`),
        `${JSON.stringify(oldRecord)}\n`,
        "utf-8",
      );

      const repoRoot = process.cwd();
      const loaderPath = path.join(repoRoot, "scripts", "ts-alias-loader.mjs");
      const eventsPath = path.join(repoRoot, "src", "lib", "telemetry", "events.ts");
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          "--import",
          loaderPath,
          "-e",
          `const { summarizeTelemetry } = await import(${JSON.stringify(eventsPath)}); console.log(JSON.stringify(await summarizeTelemetry(7)));`,
        ],
        {
          cwd: tmpDir,
          env: { ...process.env, OFFERHUNT_STORAGE: "" },
        },
      );
      const summary = JSON.parse(stdout.trim()) as TelemetrySummary;
      const expectedRecords = [...fiveDaysAgoRecords, ...twoDaysAgoRecords, ...todayRecords];
      assert.deepStrictEqual(summary, baselineSummarizeRecords(7, expectedRecords));
    } finally {
      process.chdir(prevCwd);
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("recordTelemetryEvent background scheduling & non-blocking routes", () => {
  it("calls ctx.waitUntil in Cloudflare mode and persists the telemetry record", async () => {
    const entries = new Map<string, string>();
    const { db, queries } = createMockD1(entries);
    const waitUntilTasks: Promise<unknown>[] = [];

    await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      async () => {
        const task = recordTelemetryEvent({
          workspaceId: "ws-waituntil-test",
          event: "app_loaded",
          meta: { source: "unit-test" },
        });
        assert.equal(waitUntilTasks.length, 1);
        assert.strictEqual(waitUntilTasks[0], task);
        await task;
      },
      {
        waitUntil(promise: Promise<unknown>) {
          waitUntilTasks.push(promise);
        },
      },
    );

    assert.equal(queries.length, 1);
    const key = String(queries[0].bindings[0]);
    const rawValue = String(queries[0].bindings[1]);
    assert.ok(key.startsWith("telemetry/"), `Expected telemetry key, got ${key}`);
    const parsed = JSON.parse(rawValue) as TelemetryRecord;
    assert.equal(parsed.event, "app_loaded");
    assert.deepStrictEqual(parsed.meta, { source: "unit-test" });
    assert.equal(typeof parsed.ts, "number");
  });

  it("skips ctx.waitUntil and storage writes for disallowed events", async () => {
    const entries = new Map<string, string>();
    const { db, queries } = createMockD1(entries);
    const waitUntilTasks: Promise<unknown>[] = [];

    await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      async () => {
        await recordTelemetryEvent({
          workspaceId: "ws-disallowed-test",
          event: "not_an_allowed_event",
        });
      },
      {
        waitUntil(promise: Promise<unknown>) {
          waitUntilTasks.push(promise);
        },
      },
    );

    assert.equal(waitUntilTasks.length, 0);
    assert.equal(queries.length, 0);
  });

  it("resolves cleanly and passes a non-rejecting promise to ctx.waitUntil on storage errors", async () => {
    const waitUntilTasks: Promise<unknown>[] = [];
    const failingDb = {
      prepare() {
        const stmt = {
          bind() {
            return stmt;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            throw new Error("Simulated D1 write outage");
          },
        };
        return stmt;
      },
    };

    await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: failingDb },
      async () => {
        const task = recordTelemetryEvent({
          workspaceId: "ws-error-test",
          event: "app_loaded",
        });
        assert.equal(waitUntilTasks.length, 1);
        await assert.doesNotReject(() => task);
        await assert.doesNotReject(() => Promise.all(waitUntilTasks));
      },
      {
        waitUntil(promise: Promise<unknown>) {
          waitUntilTasks.push(promise);
        },
      },
    );
  });

  it("captures ts synchronously before async persistence so back-to-back events keep order", async () => {
    const writtenRecords: TelemetryRecord[] = [];
    let callIndex = 0;
    const delayedDb = {
      prepare() {
        let bindings: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            bindings = values;
            return stmt;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            const idx = callIndex++;
            // First write finishes slower than second write
            await new Promise((resolve) => setTimeout(resolve, idx === 0 ? 40 : 5));
            writtenRecords.push(JSON.parse(String(bindings[1])) as TelemetryRecord);
            return { success: true, meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    };
    const waitUntilTasks: Promise<unknown>[] = [];

    await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: delayedDb },
      async () => {
        void recordTelemetryEvent({
          workspaceId: "ws-order-test",
          event: "website_style_attempted",
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        void recordTelemetryEvent({
          workspaceId: "ws-order-test",
          event: "website_style_succeeded",
        });
        await Promise.all(waitUntilTasks);
      },
      {
        waitUntil(promise: Promise<unknown>) {
          waitUntilTasks.push(promise);
        },
      },
    );

    assert.equal(waitUntilTasks.length, 2);
    assert.equal(writtenRecords.length, 2);
    const attempted = writtenRecords.find((r) => r.event === "website_style_attempted");
    const succeeded = writtenRecords.find((r) => r.event === "website_style_succeeded");
    assert.ok(attempted && succeeded);
    assert.ok(attempted.ts <= succeeded.ts, `Expected attempted.ts (${attempted.ts}) <= succeeded.ts (${succeeded.ts})`);
  });

  it("timing benchmark: POST /api/telemetry returns before delayed D1 write completes", async () => {
    const delayMs = 200;
    let writeStarted = false;
    let writeCompleted = false;
    let writtenRecord: TelemetryRecord | null = null;
    const waitUntilTasks: Promise<unknown>[] = [];

    const delayedDb = {
      prepare(sql: string) {
        let bindings: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            bindings = values;
            return stmt;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            const key = String(bindings[0] ?? "");
            if (sql.includes("INSERT INTO kv_blobs") && key.startsWith("telemetry/")) {
              writeStarted = true;
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              writtenRecord = JSON.parse(String(bindings[1])) as TelemetryRecord;
              writeCompleted = true;
            }
            return { success: true, meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    };

    const req = new Request("http://localhost/api/telemetry", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "198.51.100.42",
      },
      body: JSON.stringify({
        event: "app_loaded",
        meta: { bench: true },
      }),
    });

    const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
    process.env.OFFERHUNT_AUTH_SECRET = "test-telemetry-route-signing-secret-32chars!";
    setRateLimitBackend(new MemoryRateLimitBackend());
    try {
      await withCloudflareEnv(
        { OFFERHUNT_STORAGE: "d1", STORE_DB: delayedDb },
        async () => {
          const startedAt = performance.now();
          const res = await postTelemetry(req);
          const elapsedMs = performance.now() - startedAt;

          assert.equal(res.status, 200);
          const payload = (await res.json()) as { ok?: boolean };
          assert.equal(payload.ok, true);
          assert.ok(writeStarted, "Expected telemetry D1 write to have started");
          assert.equal(writeCompleted, false, "Handler must return before delayed telemetry write finishes");
          assert.ok(
            elapsedMs < delayMs / 2,
            `Expected handler to return in < ${delayMs / 2}ms without awaiting D1 write, took ${elapsedMs.toFixed(1)}ms`,
          );
          assert.ok(waitUntilTasks.length >= 1, "Expected telemetry write to be registered with ctx.waitUntil");

          await Promise.all(waitUntilTasks);
          assert.equal(writeCompleted, true, "Expected background telemetry write to finish via waitUntil");
          assert.ok(writtenRecord);
          assert.equal((writtenRecord as TelemetryRecord).event, "app_loaded");
          assert.deepStrictEqual((writtenRecord as TelemetryRecord).meta, { bench: true });
        },
        {
          waitUntil(promise: Promise<unknown>) {
            waitUntilTasks.push(promise);
          },
        },
      );
    } finally {
      setRateLimitBackend(null);
      if (prevAuthSecret === undefined) {
        delete process.env.OFFERHUNT_AUTH_SECRET;
      } else {
        process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
      }
    }
  });

  it("regression guard: no API route under src/app/api/ awaits recordTelemetryEvent", async () => {
    const apiDir = path.join(process.cwd(), "src", "app", "api");
    const routeFiles: string[] = [];

    async function walk(dir: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.name === "route.ts") {
          routeFiles.push(full);
        }
      }
    }

    await walk(apiDir);
    assert.ok(routeFiles.length > 0, "Expected to find API route files");

    const offenders: string[] = [];
    for (const file of routeFiles) {
      const content = await readFile(file, "utf-8");
      if (/\bawait\s+recordTelemetryEvent\b/.test(content)) {
        offenders.push(path.relative(process.cwd(), file));
      }
    }

    assert.deepStrictEqual(offenders, [], `Found blocking await recordTelemetryEvent in: ${offenders.join(", ")}`);
  });
});
