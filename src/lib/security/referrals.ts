import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { cfStoreGet, cfStorePut } from "@/lib/storage/cf-store";
import { usesR2Storage } from "@/lib/storage/db";
import type { UserTier } from "./tiers";

const REFERRALS_DIR = path.join(process.cwd(), ".offerhunt-data", "referrals");

export const PRO_REFERRAL_TARGET = 1;
export const ULTRA_REFERRAL_TARGET = 2;

export interface ReferralStats {
  code: string;
  workspaceId: string;
  invitedWorkspaces: string[];
  claimedByRef?: string;
  claimedChannel?: string;
  updatedAt: number;
}

export interface PublicReferralSummary {
  code: string;
  invitedCount: number;
  proTarget: number;
  ultraTarget: number;
  unlockedTier: UserTier | null;
  referredBy?: string;
}

export function deriveReferralCode(workspaceId: string): string {
  const hex = createHash("sha256")
    .update(`oh-ref:${workspaceId}`)
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
  return `OH-${hex}`;
}

export function sanitizeRefCode(raw: string | undefined | null): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 32);
}

async function readReferralJson<T>(relKey: string): Promise<T | null> {
  if (usesR2Storage()) {
    const obj = await cfStoreGet(`referrals/${relKey}`);
    if (!obj) return null;
    try {
      return JSON.parse(obj.text) as T;
    } catch {
      return null;
    }
  }
  try {
    const raw = await readFile(path.join(REFERRALS_DIR, relKey), "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeReferralJson(relKey: string, value: unknown): Promise<void> {
  const raw = JSON.stringify(value);
  if (usesR2Storage()) {
    await cfStorePut(`referrals/${relKey}`, raw);
    return;
  }
  const fullPath = path.join(REFERRALS_DIR, relKey);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, raw, "utf-8");
}

function unlockedTierFromCount(count: number): UserTier | null {
  if (count >= ULTRA_REFERRAL_TARGET) return "ultra";
  if (count >= PRO_REFERRAL_TARGET) return "pro";
  return null;
}

export async function getOrCreateReferralStats(workspaceId: string): Promise<ReferralStats> {
  const code = deriveReferralCode(workspaceId);
  const existing = await readReferralJson<ReferralStats>(`stats/${workspaceId}.json`);
  if (existing) {
    return existing;
  }
  const fresh: ReferralStats = {
    code,
    workspaceId,
    invitedWorkspaces: [],
    updatedAt: Date.now(),
  };
  await Promise.all([
    writeReferralJson(`stats/${workspaceId}.json`, fresh),
    writeReferralJson(`codes/${code.toLowerCase()}.json`, { workspaceId, code }),
  ]);
  return fresh;
}

export function toPublicReferralSummary(stats: ReferralStats): PublicReferralSummary {
  const invitedCount = stats.invitedWorkspaces.length;
  return {
    code: stats.code,
    invitedCount,
    proTarget: PRO_REFERRAL_TARGET,
    ultraTarget: ULTRA_REFERRAL_TARGET,
    unlockedTier: unlockedTierFromCount(invitedCount),
    ...(stats.claimedByRef ? { referredBy: stats.claimedByRef } : {}),
  };
}

export async function claimReferralAttribution(params: {
  inviteeWorkspaceId: string;
  refCode: string;
  channel?: string;
}): Promise<{
  attributed: boolean;
  refCode: string;
  channel?: string;
  inviterTierUnlocked?: UserTier | null;
}> {
  const cleanRef = sanitizeRefCode(params.refCode);
  const cleanChannel = sanitizeRefCode(params.channel);
  if (!cleanRef) return { attributed: false, refCode: "" };

  const inviteeStats = await getOrCreateReferralStats(params.inviteeWorkspaceId);
  // Already attributed once, or self-referral
  if (inviteeStats.claimedByRef || inviteeStats.code.toLowerCase() === cleanRef.toLowerCase()) {
    return { attributed: false, refCode: cleanRef, channel: cleanChannel || undefined };
  }

  inviteeStats.claimedByRef = cleanRef;
  if (cleanChannel) inviteeStats.claimedChannel = cleanChannel;
  inviteeStats.updatedAt = Date.now();
  await writeReferralJson(`stats/${params.inviteeWorkspaceId}.json`, inviteeStats);

  // If refCode belongs to a user workspace (e.g. OH-XXXXXX), credit that inviter
  const codeOwner = await readReferralJson<{ workspaceId: string; code: string }>(
    `codes/${cleanRef.toLowerCase()}.json`,
  );
  let inviterTierUnlocked: UserTier | null = null;
  if (codeOwner && codeOwner.workspaceId !== params.inviteeWorkspaceId) {
    const inviterStats = await getOrCreateReferralStats(codeOwner.workspaceId);
    if (!inviterStats.invitedWorkspaces.includes(params.inviteeWorkspaceId)) {
      inviterStats.invitedWorkspaces.push(params.inviteeWorkspaceId);
      inviterStats.updatedAt = Date.now();
      await writeReferralJson(`stats/${codeOwner.workspaceId}.json`, inviterStats);
    }
    inviterTierUnlocked = unlockedTierFromCount(inviterStats.invitedWorkspaces.length);
  }

  return {
    attributed: true,
    refCode: cleanRef,
    channel: cleanChannel || undefined,
    inviterTierUnlocked,
  };
}
