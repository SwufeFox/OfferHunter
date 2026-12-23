import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { cfStoreGet, cfStorePut, scheduleCloudBackgroundTask } from "@/lib/storage/cf-store";
import { usesR2Storage } from "@/lib/storage/db";
import { normalizeEmail } from "./accounts";
import type { UserTier } from "./tiers";

const REFERRALS_DIR = path.join(process.cwd(), ".offerhunt-data", "referrals");

export const PRO_REFERRAL_TARGET = 1;
export const ULTRA_REFERRAL_TARGET = 2;
export const REFERRAL_IP_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes
export const REFERRAL_IP_REFRESH_INTERVAL_MS = REFERRAL_IP_COOLDOWN_MS / 2; // 7.5 minutes
const MAX_RECENT_CLAIMS = 50;

export interface ReferralClaimRecord {
  accountId: string;
  emailHash: string;
  ipHash?: string;
  claimedAt: number;
}

export interface ReferralStats {
  code: string;
  workspaceId: string;
  accountId?: string;
  /** Legacy field preserved for backward-compatible reads; unsigned guest IDs are never credited here. */
  invitedWorkspaces: string[];
  /** Verified registered invitee account IDs credited to this inviter. */
  invitedAccountIds?: string[];
  /** SHA-256 hashes of normalized invitee emails credited to this inviter. */
  invitedEmailHashes?: string[];
  /** Recent verified claim records used to enforce origin-IP cooldowns. */
  recentClaims?: ReferralClaimRecord[];
  /** Hashed last-seen IP of the inviter to block same-IP self-crediting within cooldown. */
  lastSeenIpHash?: string;
  lastSeenIpAt?: number;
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

interface ReferralCodeOwner {
  workspaceId: string;
  code: string;
  accountId?: string;
}

interface InviteeClaimMarker {
  refCode: string;
  accountId: string;
  emailHash: string;
  claimedAt: number;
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

function hashEmailForReferral(email: string): string {
  return createHash("sha256")
    .update(`oh-ref-email:${normalizeEmail(email)}`)
    .digest("hex")
    .slice(0, 32);
}

function hashIpForReferral(ip: string | undefined): string | undefined {
  const trimmed = (ip ?? "").trim();
  if (!trimmed) return undefined;
  return createHash("sha256").update(`oh-ref-ip:${trimmed}`).digest("hex").slice(0, 24);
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

export function countQualifiedReferrals(stats: ReferralStats): number {
  const legacyCount = Array.isArray(stats.invitedWorkspaces) ? stats.invitedWorkspaces.length : 0;
  const verifiedCount = Array.isArray(stats.invitedAccountIds) ? stats.invitedAccountIds.length : 0;
  return legacyCount + verifiedCount;
}

export async function readReferralStats(workspaceId: string): Promise<ReferralStats | null> {
  return readReferralJson<ReferralStats>(`stats/${workspaceId}.json`);
}

export async function getOrCreateReferralStats(
  workspaceId: string,
  options?: {
    accountId?: string;
    clientIp?: string;
    now?: number;
    deferIpWrite?: boolean;
    preloadedStats?: ReferralStats | null;
  },
): Promise<ReferralStats> {
  const code = deriveReferralCode(workspaceId);
  const ipHash = hashIpForReferral(options?.clientIp);
  const now = options?.now ?? Date.now();
  const existing =
    options?.preloadedStats !== undefined
      ? options.preloadedStats
      : await readReferralStats(workspaceId);
  if (existing) {
    let statsChanged = false;
    let codeOwnerChanged = false;
    if (options?.accountId && existing.accountId !== options.accountId) {
      existing.accountId = options.accountId;
      statsChanged = true;
      codeOwnerChanged = true;
    }
    const ipChanged = Boolean(ipHash && existing.lastSeenIpHash !== ipHash);
    const ipRefreshDue = Boolean(
      ipHash &&
        existing.lastSeenIpHash === ipHash &&
        now - (existing.lastSeenIpAt ?? 0) > REFERRAL_IP_REFRESH_INTERVAL_MS,
    );
    if (ipHash && (ipChanged || ipRefreshDue)) {
      existing.lastSeenIpHash = ipHash;
      existing.lastSeenIpAt = now;
      statsChanged = true;
    }
    if (statsChanged) {
      existing.updatedAt = now;
      if (codeOwnerChanged) {
        await Promise.all([
          writeReferralJson(`stats/${workspaceId}.json`, existing),
          writeReferralJson(`codes/${existing.code.toLowerCase()}.json`, {
            workspaceId,
            code: existing.code,
            ...(existing.accountId ? { accountId: existing.accountId } : {}),
          } satisfies ReferralCodeOwner),
        ]);
      } else if (options?.deferIpWrite) {
        const writeTask = writeReferralJson(`stats/${workspaceId}.json`, existing).catch((err) => {
          console.error("[referrals] deferred IP stats write failed:", err);
        });
        scheduleCloudBackgroundTask(writeTask);
      } else {
        await writeReferralJson(`stats/${workspaceId}.json`, existing);
      }
    }
    return existing;
  }
  const fresh: ReferralStats = {
    code,
    workspaceId,
    ...(options?.accountId ? { accountId: options.accountId } : {}),
    invitedWorkspaces: [],
    invitedAccountIds: [],
    invitedEmailHashes: [],
    recentClaims: [],
    ...(ipHash ? { lastSeenIpHash: ipHash, lastSeenIpAt: now } : {}),
    updatedAt: now,
  };
  await Promise.all([
    writeReferralJson(`stats/${workspaceId}.json`, fresh),
    writeReferralJson(`codes/${code.toLowerCase()}.json`, {
      workspaceId,
      code,
      ...(options?.accountId ? { accountId: options.accountId } : {}),
    } satisfies ReferralCodeOwner),
  ]);
  return fresh;
}

export function toPublicReferralSummary(stats: ReferralStats): PublicReferralSummary {
  const invitedCount = countQualifiedReferrals(stats);
  return {
    code: stats.code,
    invitedCount,
    proTarget: PRO_REFERRAL_TARGET,
    ultraTarget: ULTRA_REFERRAL_TARGET,
    unlockedTier: unlockedTierFromCount(invitedCount),
    ...(stats.claimedByRef ? { referredBy: stats.claimedByRef } : {}),
  };
}

export type ReferralRejectionReason =
  | "invalid_code"
  | "unverified_account"
  | "already_claimed"
  | "self_referral"
  | "same_ip_cooldown"
  | "ip_cooldown";

export async function claimReferralAttribution(params: {
  inviteeAccountId: string;
  inviteeWorkspaceId: string;
  inviteeEmail: string;
  inviteeIp?: string;
  refCode: string;
  channel?: string;
  now?: number;
}): Promise<{
  attributed: boolean;
  refCode: string;
  channel?: string;
  inviterTierUnlocked?: UserTier | null;
  reason?: ReferralRejectionReason;
}> {
  const cleanRef = sanitizeRefCode(params.refCode);
  const cleanChannel = sanitizeRefCode(params.channel);
  if (!cleanRef) {
    return { attributed: false, refCode: "", reason: "invalid_code" };
  }

  const normalizedEmail = normalizeEmail(params.inviteeEmail ?? "");
  if (!params.inviteeAccountId || !params.inviteeWorkspaceId || !normalizedEmail) {
    return {
      attributed: false,
      refCode: cleanRef,
      channel: cleanChannel || undefined,
      reason: "unverified_account",
    };
  }

  const now = params.now ?? Date.now();
  const emailHash = hashEmailForReferral(normalizedEmail);
  const ipHash = hashIpForReferral(params.inviteeIp);

  const [inviteeStats, existingAccountClaim, existingEmailClaim] = await Promise.all([
    getOrCreateReferralStats(params.inviteeWorkspaceId, {
      accountId: params.inviteeAccountId,
    }),
    readReferralJson<InviteeClaimMarker>(`claims/by-account/${params.inviteeAccountId}.json`),
    readReferralJson<InviteeClaimMarker>(`claims/by-email/${emailHash}.json`),
  ]);

  // Self-referral by code match
  if (inviteeStats.code.toLowerCase() === cleanRef.toLowerCase()) {
    return {
      attributed: false,
      refCode: cleanRef,
      channel: cleanChannel || undefined,
      reason: "self_referral",
    };
  }

  // Already attributed for this account, email, or workspace
  if (inviteeStats.claimedByRef || existingAccountClaim || existingEmailClaim) {
    return {
      attributed: false,
      refCode: cleanRef,
      channel: cleanChannel || undefined,
      reason: "already_claimed",
    };
  }

  // Look up inviter if refCode belongs to a user workspace (e.g. OH-XXXXXX)
  const codeOwner = await readReferralJson<ReferralCodeOwner>(
    `codes/${cleanRef.toLowerCase()}.json`,
  );

  let inviterStats: ReferralStats | null = null;
  if (codeOwner) {
    if (
      codeOwner.workspaceId === params.inviteeWorkspaceId ||
      (codeOwner.accountId && codeOwner.accountId === params.inviteeAccountId)
    ) {
      return {
        attributed: false,
        refCode: cleanRef,
        channel: cleanChannel || undefined,
        reason: "self_referral",
      };
    }

    inviterStats = await getOrCreateReferralStats(codeOwner.workspaceId, {
      accountId: codeOwner.accountId,
    });

    if (inviterStats.accountId && inviterStats.accountId === params.inviteeAccountId) {
      return {
        attributed: false,
        refCode: cleanRef,
        channel: cleanChannel || undefined,
        reason: "self_referral",
      };
    }

    // Reject if inviter and invitee share the same origin IP within the cooldown window
    if (
      ipHash &&
      inviterStats.lastSeenIpHash === ipHash &&
      typeof inviterStats.lastSeenIpAt === "number" &&
      now - inviterStats.lastSeenIpAt < REFERRAL_IP_COOLDOWN_MS
    ) {
      return {
        attributed: false,
        refCode: cleanRef,
        channel: cleanChannel || undefined,
        reason: "same_ip_cooldown",
      };
    }

    // Reject if another claim for this referral code came from the same IP within the cooldown window
    const recentClaims = Array.isArray(inviterStats.recentClaims) ? inviterStats.recentClaims : [];
    if (
      ipHash &&
      recentClaims.some(
        (c) => c.ipHash === ipHash && now - c.claimedAt < REFERRAL_IP_COOLDOWN_MS,
      )
    ) {
      return {
        attributed: false,
        refCode: cleanRef,
        channel: cleanChannel || undefined,
        reason: "ip_cooldown",
      };
    }
  }

  const claimMarker: InviteeClaimMarker = {
    refCode: cleanRef,
    accountId: params.inviteeAccountId,
    emailHash,
    claimedAt: now,
  };

  inviteeStats.claimedByRef = cleanRef;
  if (cleanChannel) inviteeStats.claimedChannel = cleanChannel;
  inviteeStats.updatedAt = now;

  const writes: Promise<void>[] = [
    writeReferralJson(`stats/${params.inviteeWorkspaceId}.json`, inviteeStats),
    writeReferralJson(`claims/by-account/${params.inviteeAccountId}.json`, claimMarker),
    writeReferralJson(`claims/by-email/${emailHash}.json`, claimMarker),
  ];

  let inviterTierUnlocked: UserTier | null = null;
  if (codeOwner && inviterStats) {
    const invitedAccountIds = Array.isArray(inviterStats.invitedAccountIds)
      ? inviterStats.invitedAccountIds
      : [];
    const invitedEmailHashes = Array.isArray(inviterStats.invitedEmailHashes)
      ? inviterStats.invitedEmailHashes
      : [];
    const recentClaims = Array.isArray(inviterStats.recentClaims) ? inviterStats.recentClaims : [];

    const alreadyCredited =
      invitedAccountIds.includes(params.inviteeAccountId) ||
      invitedEmailHashes.includes(emailHash);

    if (!alreadyCredited) {
      invitedAccountIds.push(params.inviteeAccountId);
      invitedEmailHashes.push(emailHash);
      recentClaims.push({
        accountId: params.inviteeAccountId,
        emailHash,
        ...(ipHash ? { ipHash } : {}),
        claimedAt: now,
      });
      inviterStats.invitedAccountIds = invitedAccountIds;
      inviterStats.invitedEmailHashes = invitedEmailHashes;
      inviterStats.recentClaims = recentClaims.slice(-MAX_RECENT_CLAIMS);
      inviterStats.updatedAt = now;
      writes.push(writeReferralJson(`stats/${codeOwner.workspaceId}.json`, inviterStats));
    }
    inviterTierUnlocked = unlockedTierFromCount(countQualifiedReferrals(inviterStats));
  }

  await Promise.all(writes);

  return {
    attributed: true,
    refCode: cleanRef,
    channel: cleanChannel || undefined,
    inviterTierUnlocked,
  };
}
