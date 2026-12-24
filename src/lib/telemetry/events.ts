import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  cfStoreListRange,
  cfStoreListValuesByPrefixes,
  cfStorePut,
  getCloudStorageMode,
  scheduleCloudBackgroundTask,
} from "@/lib/storage/cf-store";
import { usesR2Storage } from "@/lib/storage/db";

export const ALLOWED_EVENT_NAMES = new Set([
  "app_loaded",
  "workspace_entered",
  "view_changed",
  "auth_unlocked",
  "assistant_question_shown",
  "conversation_started",
  "user_replied",
  "profile_patch_created",
  "sample_loaded",
  "data_cleared",
  "material_uploaded",
  "material_note_added",
  "mentor_started",
  "mentor_completed",
  "mentor_aborted",
  "mentor_error",
  "resume_started",
  "resume_completed",
  "resume_aborted",
  "resume_error",
  "resume_exported",
  "hunt_started",
  "hunt_completed",
  "hunt_aborted",
  "hunt_error",
  "website_style_attempted",
  "website_style_succeeded",
  "website_style_failed",
  "feedback_submitted",
  "outreach_copied",
  "offer_tailor_started",
  "offer_tailor_completed",
  "tier_modal_opened",
  "tier_switched",
  "pricing_vote",
  "referral_attributed",
  "referral_link_copied",
  "referral_reward_claimed",
]);

export interface TelemetryRecord {
  ts: number;
  date: string;
  event: string;
  widHash: string;
  meta?: Record<string, string | number | boolean>;
  feedback?: {
    rating: "up" | "down" | "note";
    context: string;
    comment?: string;
  };
}

const TELEMETRY_DIR = path.join(process.cwd(), ".offerhunt-data", "telemetry");

export function hashWorkspaceId(workspaceId: string): string {
  return createHash("sha256").update(`oh-tel:${workspaceId}`).digest("hex").slice(0, 12);
}

function formatDateKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function sanitizeMeta(
  raw: unknown,
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 10) break;
    const key = k.trim().slice(0, 32);
    if (!key) continue;
    if (typeof v === "string") {
      out[key] = v.trim().slice(0, 120);
      count++;
    } else if (typeof v === "number" && Number.isFinite(v)) {
      out[key] = Math.round(v * 100) / 100;
      count++;
    } else if (typeof v === "boolean") {
      out[key] = v;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

async function persistTelemetryRecord(record: TelemetryRecord): Promise<void> {
  try {
    if (usesR2Storage()) {
      const rand = Math.random().toString(36).slice(2, 8);
      const key = `telemetry/${record.date}/${record.ts}-${rand}.json`;
      await cfStorePut(key, JSON.stringify(record));
    } else {
      await mkdir(TELEMETRY_DIR, { recursive: true });
      const filePath = path.join(TELEMETRY_DIR, `${record.date}.ndjson`);
      await appendFile(filePath, `${JSON.stringify(record)}\n`, "utf-8");
    }
  } catch {
    // Telemetry must never break user flows.
  }
}

export function recordTelemetryEvent(input: {
  workspaceId: string;
  event: string;
  meta?: Record<string, string | number | boolean>;
  feedback?: TelemetryRecord["feedback"];
}): Promise<void> {
  if (!ALLOWED_EVENT_NAMES.has(input.event)) return Promise.resolve();
  const ts = Date.now();
  const date = formatDateKey(ts);
  const record: TelemetryRecord = {
    ts,
    date,
    event: input.event,
    widHash: hashWorkspaceId(input.workspaceId),
    ...(input.meta ? { meta: input.meta } : {}),
    ...(input.feedback ? { feedback: input.feedback } : {}),
  };

  const writeTask = persistTelemetryRecord(record);
  scheduleCloudBackgroundTask(writeTask);
  return writeTask;
}

export interface TelemetryErrorEntry {
  ts: number;
  event: string;
  meta?: Record<string, string | number | boolean>;
}

export interface TelemetryFeedbackEntry {
  ts: number;
  widHash: string;
  rating: string;
  context: string;
  comment?: string;
}

export interface TelemetrySummary {
  days: number;
  totalEvents: number;
  uniqueUsers: number;
  eventCounts: Record<string, number>;
  funnel: {
    visited: number;
    authUnlocked: number;
    workspaceEntered: number;
    assistantQuestionShown: number;
    conversationStarted: number;
    userReplied: number;
    profilePatchCreated: number;
    mentored: number;
    hunted: number;
    ahaAction: number;
    openedUpgrade: number;
  };
  pricingVotes: Record<string, number>;
  referralsByCode: Record<string, number>;
  recentErrors: TelemetryErrorEntry[];
  feedbacks: TelemetryFeedbackEntry[];
}

const RECENT_ERRORS_LIMIT = 50;
const FEEDBACKS_LIMIT = 100;

class BoundedTopK<T extends { ts: number }> {
  private readonly items: T[] = [];
  private readonly maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    if (this.maxSize <= 0) return;
    if (this.items.length === this.maxSize && item.ts <= this.items[this.maxSize - 1].ts) {
      return;
    }

    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.items[mid].ts >= item.ts) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    if (this.items.length === this.maxSize) {
      this.items.pop();
    }
    this.items.splice(lo, 0, item);
  }

  toArray(): T[] {
    return this.items.slice();
  }
}

export function createTelemetryAggregator(days: number) {
  let totalEvents = 0;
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
  const recentErrors = new BoundedTopK<TelemetryErrorEntry>(RECENT_ERRORS_LIMIT);
  const feedbacks = new BoundedTopK<TelemetryFeedbackEntry>(FEEDBACKS_LIMIT);

  return {
    ingest(r: TelemetryRecord): void {
      totalEvents++;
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
    },
    getBufferSizes(): { recentErrors: number; feedbacks: number } {
      return {
        recentErrors: recentErrors.size,
        feedbacks: feedbacks.size,
      };
    },
    finalize(): TelemetrySummary {
      return {
        days,
        totalEvents,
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
        recentErrors: recentErrors.toArray(),
        feedbacks: feedbacks.toArray(),
      };
    },
  };
}

const TELEMETRY_MAX_EVENTS_PER_DAY = 500;
const LOCAL_READ_CONCURRENCY = 6;

export async function summarizeTelemetry(days = 7): Promise<TelemetrySummary> {
  const clampedDays = Math.min(30, Math.max(1, Math.floor(days)));
  const now = Date.now();
  const cutoffDate = new Date(now - (clampedDays - 1) * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  const aggregator = createTelemetryAggregator(clampedDays);
  const storageMode = getCloudStorageMode();

  if (storageMode === "d1") {
    const startDate = cutoffDate;
    const endDatePlus1 = formatDateKey(now + 24 * 60 * 60 * 1000);
    const items = await cfStoreListRange(
      `telemetry/${startDate}/`,
      `telemetry/${endDatePlus1}/`,
      clampedDays * TELEMETRY_MAX_EVENTS_PER_DAY,
    );
    for (const item of items) {
      try {
        aggregator.ingest(JSON.parse(item.text) as TelemetryRecord);
      } catch {
        // ignore malformed entry
      }
    }
  } else if (storageMode === "r2") {
    const prefixes: string[] = [];
    for (let i = 0; i < clampedDays; i++) {
      prefixes.push(`telemetry/${formatDateKey(now - i * 24 * 60 * 60 * 1000)}/`);
    }
    const items = await cfStoreListValuesByPrefixes(prefixes, TELEMETRY_MAX_EVENTS_PER_DAY);
    for (const item of items) {
      try {
        aggregator.ingest(JSON.parse(item.text) as TelemetryRecord);
      } catch {
        // ignore malformed entry
      }
    }
  } else {
    try {
      const files = await readdir(TELEMETRY_DIR);
      const matchingFiles = files
        .filter((file) => file.endsWith(".ndjson") && file.slice(0, 10) >= cutoffDate)
        .sort();
      const contents: Array<string | null> = new Array(matchingFiles.length).fill(null);
      let nextIndex = 0;
      const workerCount = Math.min(LOCAL_READ_CONCURRENCY, matchingFiles.length);

      async function readWorker(): Promise<void> {
        while (nextIndex < matchingFiles.length) {
          const idx = nextIndex++;
          try {
            contents[idx] = await readFile(path.join(TELEMETRY_DIR, matchingFiles[idx]), "utf-8");
          } catch {
            // ignore unreadable/vanished file
          }
        }
      }

      await Promise.all(Array.from({ length: workerCount }, () => readWorker()));

      for (const content of contents) {
        if (!content) continue;
        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            aggregator.ingest(JSON.parse(line) as TelemetryRecord);
          } catch {
            // ignore malformed line
          }
        }
      }
    } catch {
      // telemetry dir doesn't exist yet
    }
  }

  return aggregator.finalize();
}
