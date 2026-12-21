import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { cfStoreListValues } from "@/lib/storage/cf-store";
import {
  createTelemetryAggregator,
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
          const rows: Array<{ key: string; value: string }> = [];
          for (const key of sortedKeys) {
            if (key >= start && key < end) {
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

function withCloudflareEnv<T>(env: Record<string, unknown> | undefined, fn: () => Promise<T>): Promise<T> {
  const globalObj = globalThis as Record<symbol, unknown>;
  const prevContext = globalObj[CF_CONTEXT_SYMBOL];
  const prevStorageEnv = process.env.OFFERHUNT_STORAGE;
  if (env) {
    globalObj[CF_CONTEXT_SYMBOL] = { env };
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

describe("cfStoreListValues & summarizeTelemetry", () => {
  it("issues exactly 7 SQL queries for summarizeTelemetry(7) with 500 events/day on D1", async () => {
    const { entries, orderedRecords } = buildSyntheticDataset(7, 500);
    const { db, queries } = createMockD1(entries);

    const summary = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(7),
    );

    assert.equal(queries.length, 7);
    for (const q of queries) {
      assert.equal(
        q.sql,
        "SELECT key, value FROM kv_blobs WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?",
      );
      assert.equal(q.bindings[2], 500);
    }
    assert.deepStrictEqual(summary, baselineSummarizeRecords(7, orderedRecords));
  });

  it("issues exactly 30 SQL queries for summarizeTelemetry(30) with 500 events/day on D1", async () => {
    const { entries, orderedRecords } = buildSyntheticDataset(30, 500);
    const { db, queries } = createMockD1(entries);

    const summary = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(30),
    );

    assert.equal(queries.length, 30);
    assert.deepStrictEqual(summary, baselineSummarizeRecords(30, orderedRecords));
  });

  it("enforces the 500-key daily cap, days clamping [1, 30], and skips malformed JSON", async () => {
    const now = Date.now();
    const today = formatDateKey(now);
    const entries = new Map<string, string>();
    const validRecords: TelemetryRecord[] = [];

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
        if (i < 500) validRecords.push(rec);
      }
    }

    const { db, queries } = createMockD1(entries);

    const low = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(0),
    );
    assert.equal(low.days, 1);
    assert.equal(queries.length, 1);
    assert.equal(low.totalEvents, validRecords.length);

    queries.length = 0;
    const high = await withCloudflareEnv(
      { OFFERHUNT_STORAGE: "d1", STORE_DB: db },
      () => summarizeTelemetry(99),
    );
    assert.equal(high.days, 30);
    assert.equal(queries.length, 30);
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

  it("shares streaming aggregation on local filesystem NDJSON reads", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "offerhunt-tel-test-"));
    const prevCwd = process.cwd();
    const now = Date.now();
    const today = formatDateKey(now);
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
      assert.deepStrictEqual(summary, baselineSummarizeRecords(7, todayRecords));
    } finally {
      process.chdir(prevCwd);
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
