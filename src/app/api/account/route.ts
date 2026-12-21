import { NextResponse } from "next/server";
import {
  allowSelfTierSwitch,
  buildAccountSessionCookie,
  buildClearAccountCookie,
  buildGuestTierCookie,
  getAccountById,
  loginAccount,
  normalizeEmail,
  readAccountCookie,
  readEffectiveTier,
  registerAccount,
  toPublicAccount,
  updateAccountTier,
  verifyTierUpgradeCode,
} from "@/lib/security/accounts";
import {
  getRateLimitKeys,
  isInviteGateEnabled,
  isRequestAuthenticated,
} from "@/lib/security/access";
import { getBetaBudgetSnapshot } from "@/lib/security/beta-budget";
import { checkRateLimit, peekRateLimitCount } from "@/lib/security/rate-limit";
import {
  claimReferralAttribution,
  getOrCreateReferralStats,
  toPublicReferralSummary,
} from "@/lib/security/referrals";
import {
  buildWorkspaceCookieHeader,
  getClientIp,
  resolveWorkspaceSession,
} from "@/lib/security/session";
import { getTierConfig, isValidTier, TIER_CONFIGS, type UserTier } from "@/lib/security/tiers";
import { recordTelemetryEvent } from "@/lib/telemetry/events";

const TIER_RANK: Record<UserTier, number> = { free: 0, pro: 1, ultra: 2 };

export const runtime = "nodejs";

async function buildAccountPayload(req: Request, overrideTier?: UserTier) {
  const acctCookie = readAccountCookie(req.headers);
  const guestSession = resolveWorkspaceSession(req.headers);
  const ip = getClientIp(req.headers);

  let account = acctCookie ? await getAccountById(acctCookie.accountId) : null;
  if (account && overrideTier) {
    account = { ...account, tier: overrideTier };
  }
  const workspaceId = account?.workspaceId ?? guestSession.workspaceId;
  const tier: UserTier = overrideTier ?? account?.tier ?? readEffectiveTier(req.headers);
  const tierConfig = getTierConfig(tier);

  const { shortKey, dailyKey } = getRateLimitKeys("ai", {
    ip,
    accountId: account?.id ?? null,
  });
  const [usedToday, used10m, betaBudget, referralStats] = await Promise.all([
    peekRateLimitCount(dailyKey, 24 * 60 * 60 * 1000),
    peekRateLimitCount(shortKey, 10 * 60 * 1000),
    getBetaBudgetSnapshot(),
    getOrCreateReferralStats(workspaceId).catch(() => null),
  ]);
  const referral = referralStats ? toPublicReferralSummary(referralStats) : undefined;
  let effectiveTier = tier;
  let autoUpgradedTier: UserTier | null = null;
  if (
    !overrideTier &&
    referral?.unlockedTier &&
    TIER_RANK[referral.unlockedTier] > TIER_RANK[effectiveTier]
  ) {
    effectiveTier = referral.unlockedTier;
    autoUpgradedTier = referral.unlockedTier;
  }
  const effectiveTierConfig = getTierConfig(effectiveTier);

  return {
    account: account ? toPublicAccount(account) : null,
    tier: effectiveTier,
    tierConfig: effectiveTierConfig,
    usage: {
      usedToday,
      dailyLimit: effectiveTierConfig.aiPerDay,
      used10m,
      limit10m: effectiveTierConfig.aiPer10m,
    },
    betaBudget,
    referral,
    canSwitchTier: allowSelfTierSwitch(),
    allTiers: TIER_CONFIGS,
    _autoUpgradedTier: autoUpgradedTier,
  };
}

export async function GET(req: Request) {
  const guestSession = resolveWorkspaceSession(req.headers);
  const workspaceCookie = buildWorkspaceCookieHeader(guestSession, req.headers);
  const { _autoUpgradedTier, ...payload } = await buildAccountPayload(req);
  const res = NextResponse.json(payload, {
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
  if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
  if (_autoUpgradedTier) {
    const acctCookie = readAccountCookie(req.headers);
    if (acctCookie) {
      const updated = await updateAccountTier(acctCookie.accountId, _autoUpgradedTier).catch(() => null);
      if (updated) {
        res.headers.append("Set-Cookie", buildAccountSessionCookie(updated, req.headers));
      } else {
        res.headers.append("Set-Cookie", buildGuestTierCookie(_autoUpgradedTier, req.headers));
      }
    } else {
      res.headers.append("Set-Cookie", buildGuestTierCookie(_autoUpgradedTier, req.headers));
    }
    void recordTelemetryEvent({
      workspaceId: payload.account?.id ?? guestSession.workspaceId,
      event: "referral_reward_claimed",
      meta: { tier: _autoUpgradedTier, invitedCount: payload.referral?.invitedCount ?? 0 },
    });
  }
  return res;
}

export async function POST(req: Request) {
  if (isInviteGateEnabled() && !isRequestAuthenticated(req.headers)) {
    return NextResponse.json(
      { error: "当前处于内测阶段，请先输入邀请码解锁。", code: "AUTH_REQUIRED" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const ip = getClientIp(req.headers);
  const body = (await req.json().catch(() => ({}))) as {
    action?: "register" | "login" | "logout" | "switch_tier" | "redeem_code" | "claim_referral";
    email?: string;
    password?: string;
    name?: string;
    tier?: UserTier;
    code?: string;
    refCode?: string;
    channel?: string;
  };

  const acctCookie = readAccountCookie(req.headers);
  const guestSession = resolveWorkspaceSession(req.headers);
  const workspaceCookie = buildWorkspaceCookieHeader(guestSession, req.headers);
  const currentTier = readEffectiveTier(req.headers);

  // Never block logout or tier upgrades behind tight IP rate limits (e.g. campus NAT WiFi).
  // Scope brute-force protection specifically to password login / registration / code redemption.
  if (body.action === "login" || body.action === "register") {
    const emailBucket = normalizeEmail(body.email ?? "").slice(0, 80) || "anon";
    const rl = await checkRateLimit(`acct:${body.action}:${ip}:${emailBucket}`, 15, 5 * 60 * 1000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `该账号尝试次数过多，请 ${rl.retryAfterSec} 秒后再试。` },
        { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } },
      );
    }
  } else if (body.action === "redeem_code") {
    const targetId = acctCookie ? `acct:${acctCookie.accountId}` : "guest";
    const rl = await checkRateLimit(`acct:redeem:${ip}:${targetId}`, 20, 10 * 60 * 1000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `兑换尝试过于频繁，请 ${rl.retryAfterSec} 秒后再试。` },
        { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } },
      );
    }
  }

  if (body.action === "register") {
    const result = await registerAccount({
      email: body.email ?? "",
      password: body.password ?? "",
      name: body.name,
      currentWorkspaceId: guestSession.workspaceId,
      initialTier: currentTier,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    const payload = await buildAccountPayload(req, result.account.tier);
    const res = NextResponse.json(
      { ...payload, account: toPublicAccount(result.account) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    res.headers.append("Set-Cookie", buildAccountSessionCookie(result.account, req.headers));
    return res;
  }

  if (body.action === "login") {
    const result = await loginAccount({
      email: body.email ?? "",
      password: body.password ?? "",
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 401 });
    }
    const tierConfig = getTierConfig(result.account.tier);
    const { shortKey, dailyKey } = getRateLimitKeys("ai", {
      ip,
      accountId: result.account.id,
    });
    const [usedToday, used10m, betaBudget] = await Promise.all([
      peekRateLimitCount(dailyKey, 24 * 60 * 60 * 1000),
      peekRateLimitCount(shortKey, 10 * 60 * 1000),
      getBetaBudgetSnapshot(),
    ]);
    const res = NextResponse.json(
      {
        account: toPublicAccount(result.account),
        tier: result.account.tier,
        tierConfig,
        usage: {
          usedToday,
          dailyLimit: tierConfig.aiPerDay,
          used10m,
          limit10m: tierConfig.aiPer10m,
        },
        betaBudget,
        canSwitchTier: allowSelfTierSwitch(),
        allTiers: TIER_CONFIGS,
        workspaceChanged: result.account.workspaceId !== guestSession.workspaceId,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    res.headers.append("Set-Cookie", buildAccountSessionCookie(result.account, req.headers));
    return res;
  }

  if (body.action === "logout") {
    const res = NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    res.headers.append("Set-Cookie", buildClearAccountCookie(req.headers));
    return res;
  }

  if (body.action === "switch_tier") {
    if (!allowSelfTierSwitch()) {
      return NextResponse.json(
        { error: "当前环境需使用兑换码升级等级。" },
        { status: 403 },
      );
    }
    if (!isValidTier(body.tier)) {
      return NextResponse.json({ error: "无效的会员等级。" }, { status: 400 });
    }
    let updatedAccount = null;
    if (acctCookie) {
      try {
        updatedAccount = await updateAccountTier(acctCookie.accountId, body.tier);
      } catch (err) {
        console.error("[account/switch_tier] updateAccountTier failed:", err);
      }
    }
    const payload = await buildAccountPayload(req, body.tier);
    const res = NextResponse.json(payload, { headers: { "Cache-Control": "private, no-store" } });
    if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
    if (updatedAccount) {
      res.headers.append("Set-Cookie", buildAccountSessionCookie(updatedAccount, req.headers));
    } else if (!acctCookie) {
      res.headers.append("Set-Cookie", buildGuestTierCookie(body.tier, req.headers));
    } else {
      // Fallback: keep cookie tier in sync even if D1 write was transiently unavailable
      res.headers.append("Set-Cookie", buildGuestTierCookie(body.tier, req.headers));
    }
    return res;
  }

  if (body.action === "redeem_code") {
    const unlockedTier = verifyTierUpgradeCode(body.code ?? "");
    if (!unlockedTier) {
      return NextResponse.json({ error: "兑换码无效或已过期。" }, { status: 400 });
    }
    let updatedAccount = null;
    if (acctCookie) {
      try {
        updatedAccount = await updateAccountTier(acctCookie.accountId, unlockedTier);
      } catch (err) {
        console.error("[account/redeem_code] updateAccountTier failed:", err);
      }
    }
    const payload = await buildAccountPayload(req, unlockedTier);
    const res = NextResponse.json(payload, { headers: { "Cache-Control": "private, no-store" } });
    if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
    if (updatedAccount) {
      res.headers.append("Set-Cookie", buildAccountSessionCookie(updatedAccount, req.headers));
    } else {
      res.headers.append("Set-Cookie", buildGuestTierCookie(unlockedTier, req.headers));
    }
    return res;
  }

  if (body.action === "claim_referral") {
    const workspaceId = acctCookie?.workspaceId ?? guestSession.workspaceId;
    const result = await claimReferralAttribution({
      inviteeWorkspaceId: workspaceId,
      refCode: body.refCode ?? "",
      channel: body.channel,
    });
    if (result.attributed) {
      void recordTelemetryEvent({
        workspaceId,
        event: "referral_attributed",
        meta: {
          ref: result.refCode,
          ...(result.channel ? { channel: result.channel } : {}),
        },
      });
    }
    return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
  }

  return NextResponse.json({ error: "不支持的操作。" }, { status: 400 });
}
