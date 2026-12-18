import { getCloudflareContext } from "@opennextjs/cloudflare";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { usesR2Storage } from "@/lib/storage/db";

export interface BetaBudgetSnapshot {
  enabled: boolean;
  budgetUsd: number;
  spentUsd: number;
  remainingUsd: number;
  remainingPct: number;
  totalCalls: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  cacheHitRatePct: number;
  exhausted: boolean;
}

export interface LlmUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface PersistedBudget {
  totalCalls: number;
  spentUsd: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  updatedAt: number;
}

interface BudgetState {
  totalCalls: number;
  spentUsd: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  pendingCalls: number;
  pendingSpentUsd: number;
  pendingPromptTokens: number;
  pendingCachedTokens: number;
  pendingCompletionTokens: number;
  lastSyncedAt: number;
  syncing: Promise<void> | null;
}

interface R2BudgetBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

const BUDGET_FILE = path.join(process.cwd(), ".offerhunt-data", "beta-budget.json");
const R2_BUDGET_KEY = "meta/beta-budget.json";
const REMOTE_REFRESH_MS = 30_000;

const g = globalThis as unknown as {
  __offerhuntBetaState?: BudgetState;
};

function getState(): BudgetState {
  if (!g.__offerhuntBetaState) {
    g.__offerhuntBetaState = {
      totalCalls: 0,
      spentUsd: 0,
      totalPromptTokens: 0,
      totalCachedTokens: 0,
      totalCompletionTokens: 0,
      pendingCalls: 0,
      pendingSpentUsd: 0,
      pendingPromptTokens: 0,
      pendingCachedTokens: 0,
      pendingCompletionTokens: 0,
      lastSyncedAt: 0,
      syncing: null,
    };
  }
  return g.__offerhuntBetaState;
}

function getBudgetUsd(): number {
  const raw = Number(process.env.OFFERHUNT_BETA_BUDGET_USD);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return 100;
}

function getFallbackCostPerCallUsd(): number {
  const raw = Number(process.env.OFFERHUNT_COST_PER_CALL_USD);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return 0.002;
}

function getTokenRatesPerMillion(): { input: number; cachedInput: number; output: number } {
  const input = Number(process.env.OFFERHUNT_INPUT_USD_PER_M);
  const cached = Number(process.env.OFFERHUNT_CACHED_INPUT_USD_PER_M);
  const output = Number(process.env.OFFERHUNT_OUTPUT_USD_PER_M);
  return {
    input: Number.isFinite(input) && input >= 0 ? input : 0.28,
    cachedInput: Number.isFinite(cached) && cached >= 0 ? cached : 0.028,
    output: Number.isFinite(output) && output >= 0 ? output : 0.42,
  };
}

function getR2Bucket(): R2BudgetBucket {
  const env = getCloudflareContext().env as unknown as { STORE_BUCKET?: R2BudgetBucket };
  if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET 缺失");
  return env.STORE_BUCKET;
}

async function readRemoteBudget(): Promise<PersistedBudget | null> {
  try {
    let raw: string | null = null;
    if (usesR2Storage()) {
      const obj = await getR2Bucket().get(R2_BUDGET_KEY);
      raw = obj ? await obj.text() : null;
    } else {
      raw = await readFile(BUDGET_FILE, "utf-8");
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedBudget>;
    return {
      totalCalls: Math.max(0, Math.floor(Number(parsed.totalCalls) || 0)),
      spentUsd: Math.max(0, Number(parsed.spentUsd) || (Math.floor(Number(parsed.totalCalls) || 0) * getFallbackCostPerCallUsd())),
      totalPromptTokens: Math.max(0, Math.floor(Number(parsed.totalPromptTokens) || 0)),
      totalCachedTokens: Math.max(0, Math.floor(Number(parsed.totalCachedTokens) || 0)),
      totalCompletionTokens: Math.max(0, Math.floor(Number(parsed.totalCompletionTokens) || 0)),
      updatedAt: Number(parsed.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

async function writeRemoteBudget(data: PersistedBudget): Promise<void> {
  const body = JSON.stringify(data);
  try {
    if (usesR2Storage()) {
      await getR2Bucket().put(R2_BUDGET_KEY, body, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
    } else {
      await mkdir(path.dirname(BUDGET_FILE), { recursive: true });
      await writeFile(BUDGET_FILE, body, "utf-8");
    }
  } catch {
    // Never fail user flow on budget persistence
  }
}

/**
 * Delta-based sync so concurrent Cloudflare Worker edge isolates merge their
 * pending call/token increments onto the latest persisted R2 totals instead of
 * overwriting each other.
 */
async function syncWithPersistence(force = false): Promise<void> {
  const state = getState();
  const hasPending =
    state.pendingCalls > 0 ||
    state.pendingSpentUsd !== 0 ||
    state.pendingPromptTokens > 0 ||
    state.pendingCompletionTokens > 0;
  if (!force && !hasPending && Date.now() - state.lastSyncedAt < REMOTE_REFRESH_MS) {
    return;
  }
  if (state.syncing) return state.syncing;

  const task = (async () => {
    const remote = await readRemoteBudget();
    const dCalls = state.pendingCalls;
    const dSpent = state.pendingSpentUsd;
    const dPrompt = state.pendingPromptTokens;
    const dCached = state.pendingCachedTokens;
    const dCompletion = state.pendingCompletionTokens;

    state.pendingCalls -= dCalls;
    state.pendingSpentUsd -= dSpent;
    state.pendingPromptTokens -= dPrompt;
    state.pendingCachedTokens -= dCached;
    state.pendingCompletionTokens -= dCompletion;

    const merged: PersistedBudget = {
      totalCalls: Math.max(state.totalCalls, (remote?.totalCalls ?? 0) + dCalls),
      spentUsd: Math.max(0, Math.max(state.spentUsd, (remote?.spentUsd ?? 0) + dSpent)),
      totalPromptTokens: Math.max(state.totalPromptTokens, (remote?.totalPromptTokens ?? 0) + dPrompt),
      totalCachedTokens: Math.max(state.totalCachedTokens, (remote?.totalCachedTokens ?? 0) + dCached),
      totalCompletionTokens: Math.max(
        state.totalCompletionTokens,
        (remote?.totalCompletionTokens ?? 0) + dCompletion,
      ),
      updatedAt: Date.now(),
    };

    state.totalCalls = merged.totalCalls;
    state.spentUsd = merged.spentUsd;
    state.totalPromptTokens = merged.totalPromptTokens;
    state.totalCachedTokens = merged.totalCachedTokens;
    state.totalCompletionTokens = merged.totalCompletionTokens;
    state.lastSyncedAt = Date.now();

    if (dCalls > 0 || dSpent !== 0 || dPrompt > 0 || dCompletion > 0) {
      await writeRemoteBudget(merged);
    }
  })();

  state.syncing = task;
  try {
    await task;
  } finally {
    if (state.syncing === task) state.syncing = null;
  }
}

export function recordBetaAiCall(): void {
  const state = getState();
  const est = getFallbackCostPerCallUsd();
  state.totalCalls += 1;
  state.spentUsd += est;
  state.pendingCalls += 1;
  state.pendingSpentUsd += est;

  if (state.pendingCalls >= 5 || Date.now() - state.lastSyncedAt >= REMOTE_REFRESH_MS) {
    void syncWithPersistence(true);
  }
}

/**
 * Reconciles a completed LLM call's real token usage (including prompt cache hits)
 * against the provisional per-call estimate recorded by `recordBetaAiCall`.
 */
export function recordBetaTokenUsage(usage?: LlmUsagePayload | null): void {
  if (!usage) return;
  const promptTokens = Math.max(0, Math.floor(Number(usage.prompt_tokens) || 0));
  const completionTokens = Math.max(0, Math.floor(Number(usage.completion_tokens) || 0));
  if (promptTokens === 0 && completionTokens === 0) return;

  const rawCached =
    usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
  const cachedTokens = Math.min(promptTokens, Math.max(0, Math.floor(Number(rawCached) || 0)));
  const uncachedPromptTokens = Math.max(0, promptTokens - cachedTokens);

  const rates = getTokenRatesPerMillion();
  const realUsd =
    (uncachedPromptTokens / 1_000_000) * rates.input +
    (cachedTokens / 1_000_000) * rates.cachedInput +
    (completionTokens / 1_000_000) * rates.output;

  const deltaUsd = realUsd - getFallbackCostPerCallUsd();
  const state = getState();
  state.spentUsd = Math.max(0, state.spentUsd + deltaUsd);
  state.pendingSpentUsd += deltaUsd;
  state.totalPromptTokens += promptTokens;
  state.totalCachedTokens += cachedTokens;
  state.totalCompletionTokens += completionTokens;
  state.pendingPromptTokens += promptTokens;
  state.pendingCachedTokens += cachedTokens;
  state.pendingCompletionTokens += completionTokens;

  if (state.pendingCalls >= 3 || Date.now() - state.lastSyncedAt >= REMOTE_REFRESH_MS) {
    void syncWithPersistence(true);
  }
}

export function isBetaBudgetExhaustedSync(): boolean {
  const budgetUsd = getBudgetUsd();
  if (budgetUsd <= 0) return false;
  const state = getState();
  if (Date.now() - state.lastSyncedAt >= REMOTE_REFRESH_MS) {
    void syncWithPersistence(false);
  }
  return state.spentUsd >= budgetUsd;
}

export async function getBetaBudgetSnapshot(): Promise<BetaBudgetSnapshot> {
  await syncWithPersistence(false);
  const state = getState();
  const budgetUsd = getBudgetUsd();
  const enabled = budgetUsd > 0;
  const spentUsd = Math.round(state.spentUsd * 10000) / 10000;
  const remainingUsd = enabled ? Math.max(0, Math.round((budgetUsd - spentUsd) * 100) / 100) : 0;
  const remainingPct = enabled
    ? Math.max(0, Math.min(100, Math.round((remainingUsd / budgetUsd) * 100)))
    : 100;
  const cacheHitRatePct =
    state.totalPromptTokens > 0
      ? Math.round((state.totalCachedTokens / state.totalPromptTokens) * 1000) / 10
      : 0;

  return {
    enabled,
    budgetUsd,
    spentUsd: Math.round(spentUsd * 100) / 100,
    remainingUsd,
    remainingPct,
    totalCalls: state.totalCalls,
    totalPromptTokens: state.totalPromptTokens,
    totalCachedTokens: state.totalCachedTokens,
    totalCompletionTokens: state.totalCompletionTokens,
    cacheHitRatePct,
    exhausted: enabled && remainingUsd <= 0,
  };
}
