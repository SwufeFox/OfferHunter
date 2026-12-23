import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { cfStoreListRange, cfStoreListValues } from "@/lib/storage/cf-store";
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
          const strictLower = sql.includes("key > ?");
          const rows: Array<{ key: string; value?: string }> = [];
          const includeValue = sql.includes("value");
          for (const key of sortedKeys) {
            const matchesLower = strictLower ? key > start : key >= start;
            if (matchesLower && key < end) {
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
  const clampedDays = Math.min(30, Math.max(1, Math.floor(days)));
  const aggregator = createTelemetryAggregator(clampedDays);
  let peakRecentErrorsBuffer = 0;
  let peakFeedbacksBuffer = 0;

  for (let i = 0; i < clampedDays; i++) {
    const date = formatDateKey(now - i * 24 * 60 * 60 * 1000);
    const items = await cfStoreListValues(`telemetry/${date}/`, 500);
    for (const item of items) {
      try {
        aggregator.ingest(JSON.parse(item.text) as TelemetryRecord);
        const sizes = aggregator.getBufferSizes();
        if (sizes.recentErrors > peakRecentErrorsBuffer) peakRecentErrorsBuffer = sizes.recentErrors;
        if (sizes.feedbacks > peakFeedbacksBuffer) peakFeedbacksBuffer = sizes.feedbacks;
      } catch {
        // ignore malformed entry
      }
    }
  }

  return {
    summary: aggregator.finalize(),
    peakRecentErrorsBuffer,
    peakFeedbacksBuffer,
  };
}

async function measureStreamingBufferPeaks(days: number, now: number) {
  const clampedDays = Math.min(30, Math.max(1, Math.floor(days)));
  const aggregator = createTelemetryAggregator(clampedDays);
  let peakRecentErrorsBuffer = 0;
  let peakFeedbacksBuffer = 0;

  const startDate = formatDateKey(now - (clampedDays - 1) * 24 * 60 * 60 * 1000);
  const endDatePlus1 = formatDateKey(now + 24 * 60 * 60 * 1000);
  const items = await cfStoreListRange(
    `telemetry/${startDate}/`,
    `telemetry/${endDatePlus1}/`,
    clampedDays * 500,
  );
  for (const item of items) {
    aggregator.ingest(JSON.parse(item.text) as TelemetryRecord);
    const sizes = aggregator.getBufferSizes();
    if (sizes.recentErrors > peakRecentErrorsBuffer) peakRecentErrorsBuffer = sizes.recentErrors;
    if (sizes.feedbacks > peakFeedbacksBuffer) peakFeedbacksBuffer = sizes.feedbacks;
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
