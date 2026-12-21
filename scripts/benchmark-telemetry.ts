import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { cfStoreGet, cfStoreListKeys, cfStoreListValues } from "@/lib/storage/cf-store";
import {
  createTelemetryAggregator,
  summarizeTelemetry,
  type TelemetryRecord,
  type TelemetrySummary,
} from "@/lib/telemetry/events";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");

function formatDateKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function buildDataset(days: number, eventsPerDay: number, now: number) {
  const entries = new Map<string, string>();
  const events = [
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
    "hunt_error",
    "website_style_failed",
    "feedback_submitted",
  ] as const;

  for (let d = 0; d < days; d++) {
    const dayTs = now - d * 24 * 60 * 60 * 1000;
    const date = formatDateKey(dayTs);
    for (let i = 0; i < eventsPerDay; i++) {
      const event = events[(d * eventsPerDay + i) % events.length];
      const ts = dayTs - Math.floor(i / 2) * 1000;
      const record: TelemetryRecord = {
        ts,
        date,
        event,
        widHash: `w_${(i % 80).toString().padStart(3, "0")}`,
        ...(event === "pricing_vote"
          ? { meta: { price: i % 2 === 0 ? "$9" : "$19" } }
          : event === "referral_attributed"
            ? { meta: { ref: `CODE_${i % 6}` } }
            : event.endsWith("_error") || event.endsWith("_failed")
              ? { meta: { id: d * eventsPerDay + i } }
              : {}),
        ...(event === "feedback_submitted"
          ? {
              feedback: {
                rating: i % 3 === 0 ? "up" : i % 3 === 1 ? "down" : "note",
                context: "resume",
                comment: `feedback-${d}-${i}`,
              },
            }
          : {}),
      };
      const key = `telemetry/${date}/${String(i).padStart(4, "0")}-${ts}.json`;
      entries.set(key, JSON.stringify(record));
    }
  }
  return entries;
}

function createCountingMockD1(entries: Map<string, string>) {
  const sortedKeys = [...entries.keys()].sort();
  let queryCount = 0;

  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          bindings = values;
          return stmt;
        },
        async first<T>() {
          queryCount++;
          const key = String(bindings[0] ?? "");
          const val = entries.get(key);
          if (val === undefined) return null;
          return { value: val, etag: "bench-etag" } as unknown as T;
        },
        async all<T>() {
          queryCount++;
          const start = String(bindings[0] ?? "");
          const end = String(bindings[1] ?? "");
          const limit = Number(bindings[2] ?? 500);
          const rows: Array<{ key: string; value?: string }> = [];
          const includeValue = sql.includes("value");
          for (const key of sortedKeys) {
            if (key >= start && key < end) {
              rows.push(includeValue ? { key, value: entries.get(key)! } : { key });
              if (rows.length >= limit) break;
            }
          }
          return { results: rows as unknown as T[] };
        },
        async run() {
          queryCount++;
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };

  return {
    db,
    getQueryCount: () => queryCount,
    resetQueryCount: () => {
      queryCount = 0;
    },
  };
}

async function runBaselineSummarize(
  days: number,
  now: number,
): Promise<{
  summary: TelemetrySummary;
  peakRecentErrorsBuffer: number;
  peakFeedbacksBuffer: number;
}> {
  const records: TelemetryRecord[] = [];
  const clampedDays = Math.min(30, Math.max(1, Math.floor(days)));
  const dates: string[] = [];
  for (let i = 0; i < clampedDays; i++) {
    dates.push(formatDateKey(now - i * 24 * 60 * 60 * 1000));
  }
  for (const date of dates) {
    const keys = await cfStoreListKeys(`telemetry/${date}/`, 500);
    for (const key of keys) {
      const item = await cfStoreGet(key);
      if (!item) continue;
      try {
        records.push(JSON.parse(item.text) as TelemetryRecord);
      } catch {
        // ignore malformed entry
      }
    }
  }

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

  const peakRecentErrorsBuffer = recentErrors.length;
  const peakFeedbacksBuffer = feedbacks.length;
  recentErrors.sort((a, b) => b.ts - a.ts);
  feedbacks.sort((a, b) => b.ts - a.ts);

  return {
    summary: {
      days: clampedDays,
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
    },
    peakRecentErrorsBuffer,
    peakFeedbacksBuffer,
  };
}

async function measureStreamingBufferPeaks(days: number, now: number) {
  const clampedDays = Math.min(30, Math.max(1, Math.floor(days)));
  const aggregator = createTelemetryAggregator(clampedDays);
  let peakRecentErrorsBuffer = 0;
  let peakFeedbacksBuffer = 0;

  for (let i = 0; i < clampedDays; i++) {
    const date = formatDateKey(now - i * 24 * 60 * 60 * 1000);
    const items = await cfStoreListValues(`telemetry/${date}/`, 500);
    for (const item of items) {
      aggregator.ingest(JSON.parse(item.text) as TelemetryRecord);
      const sizes = aggregator.getBufferSizes();
      if (sizes.recentErrors > peakRecentErrorsBuffer) peakRecentErrorsBuffer = sizes.recentErrors;
      if (sizes.feedbacks > peakFeedbacksBuffer) peakFeedbacksBuffer = sizes.feedbacks;
    }
  }

  return { peakRecentErrorsBuffer, peakFeedbacksBuffer };
}

async function benchmarkWindow(days: number, eventsPerDay: number) {
  const now = Date.now();
  const entries = buildDataset(days, eventsPerDay, now);
  const mockD1 = createCountingMockD1(entries);

  const globalObj = globalThis as Record<symbol, unknown>;
  globalObj[CF_CONTEXT_SYMBOL] = { env: { OFFERHUNT_STORAGE: "d1", STORE_DB: mockD1.db } };
  process.env.OFFERHUNT_STORAGE = "d1";

  mockD1.resetQueryCount();
  const t0 = performance.now();
  const baseline = await runBaselineSummarize(days, now);
  const baselineMs = performance.now() - t0;
  const baselineQueries = mockD1.getQueryCount();

  mockD1.resetQueryCount();
  const t1 = performance.now();
  const optimizedSummary = await summarizeTelemetry(days);
  const optimizedMs = performance.now() - t1;
  const optimizedQueries = mockD1.getQueryCount();

  assert.deepStrictEqual(optimizedSummary, baseline.summary);

  const optimizedPeaks = await measureStreamingBufferPeaks(days, now);

  return {
    window: `${days}d (${days * eventsPerDay} events)`,
    baseline: {
      queries: baselineQueries,
      durationMs: Number(baselineMs.toFixed(2)),
      peakRecentErrorsBuffer: baseline.peakRecentErrorsBuffer,
      peakFeedbacksBuffer: baseline.peakFeedbacksBuffer,
    },
    optimized: {
      queries: optimizedQueries,
      durationMs: Number(optimizedMs.toFixed(2)),
      peakRecentErrorsBuffer: optimizedPeaks.peakRecentErrorsBuffer,
      peakFeedbacksBuffer: optimizedPeaks.peakFeedbacksBuffer,
    },
    queryReductionPct: Number((((baselineQueries - optimizedQueries) / baselineQueries) * 100).toFixed(2)),
  };
}

const results = [
  await benchmarkWindow(7, 500),
  await benchmarkWindow(30, 500),
];

console.log(JSON.stringify(results, null, 2));
