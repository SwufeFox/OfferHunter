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
  exhausted: boolean;
}

interface PersistedBudget {
  totalCalls: number;
  updatedAt: number;
}

interface R2BudgetBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

const BUDGET_FILE = path.join(process.cwd(), ".offerhunt-data", "beta-budget.json");
const R2_BUDGET_KEY = "meta/beta-budget.json";

const g = globalThis as unknown as {
  __offerhuntBetaCalls?: number;
  __offerhuntBetaLoaded?: boolean;
  __offerhuntBetaDirtyCalls?: number;
};

function getBudgetUsd(): number {
  const raw = Number(process.env.OFFERHUNT_BETA_BUDGET_USD);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return 100;
}

function getCostPerCallUsd(): number {
  const raw = Number(process.env.OFFERHUNT_COST_PER_CALL_USD);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return 0.004;
}

function getR2Bucket(): R2BudgetBucket {
  const env = getCloudflareContext().env as unknown as { STORE_BUCKET?: R2BudgetBucket };
  if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET 缺失");
  return env.STORE_BUCKET;
}

async function ensureLoaded(): Promise<void> {
  if (g.__offerhuntBetaLoaded) return;
  g.__offerhuntBetaLoaded = true;
  try {
    let raw: string | null = null;
    if (usesR2Storage()) {
      const obj = await getR2Bucket().get(R2_BUDGET_KEY);
      raw = obj ? await obj.text() : null;
    } else {
      raw = await readFile(BUDGET_FILE, "utf-8");
    }
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedBudget>;
      if (typeof parsed.totalCalls === "number" && Number.isFinite(parsed.totalCalls)) {
        g.__offerhuntBetaCalls = Math.max(g.__offerhuntBetaCalls ?? 0, Math.floor(parsed.totalCalls));
      }
    }
  } catch {
    // File does not exist yet
  }
}

async function persistCalls(totalCalls: number): Promise<void> {
  const body = JSON.stringify({ totalCalls, updatedAt: Date.now() } satisfies PersistedBudget);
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

export function recordBetaAiCall(): void {
  const next = (g.__offerhuntBetaCalls ?? 0) + 1;
  g.__offerhuntBetaCalls = next;
  const dirty = (g.__offerhuntBetaDirtyCalls ?? 0) + 1;
  if (dirty >= 5) {
    g.__offerhuntBetaDirtyCalls = 0;
    void persistCalls(next);
  } else {
    g.__offerhuntBetaDirtyCalls = dirty;
  }
}

export function isBetaBudgetExhaustedSync(): boolean {
  const budgetUsd = getBudgetUsd();
  if (budgetUsd <= 0) return false;
  const spentUsd = (g.__offerhuntBetaCalls ?? 0) * getCostPerCallUsd();
  return spentUsd >= budgetUsd;
}

export async function getBetaBudgetSnapshot(): Promise<BetaBudgetSnapshot> {
  await ensureLoaded();
  const budgetUsd = getBudgetUsd();
  const enabled = budgetUsd > 0;
  const totalCalls = g.__offerhuntBetaCalls ?? 0;
  const spentUsd = Math.round(totalCalls * getCostPerCallUsd() * 100) / 100;
  const remainingUsd = enabled ? Math.max(0, Math.round((budgetUsd - spentUsd) * 100) / 100) : 0;
  const remainingPct = enabled
    ? Math.max(0, Math.min(100, Math.round((remainingUsd / budgetUsd) * 100)))
    : 100;

  return {
    enabled,
    budgetUsd,
    spentUsd,
    remainingUsd,
    remainingPct,
    totalCalls,
    exhausted: enabled && remainingUsd <= 0,
  };
}
