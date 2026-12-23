import { NextResponse } from "next/server";
import {
  allowSelfTierSwitch,
  buildAccountSessionCookie,
  buildClearAccountCookie,
  buildClearGuestTierCookie,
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
  type AccountRecord,
} from "@/lib/security/accounts";
import {
  getRateLimitKeys,
  isInviteGateEnabled,
  isRequestAuthenticated,
} from "@/lib/security/access";
import { getBetaBudgetSnapshot } from "@/lib/security/beta-budget";
import { checkRateLimit, checkRateLimits, peekRateLimitCount } from "@/lib/security/rate-limit";
import {
  claimReferralAttribution,
  getOrCreateReferralStats,
  readReferralStats,
  sanitizeRefCode,
  toPublicReferralSummary,
  type ReferralStats,
} from "@/lib/security/referrals";
import {
  buildWorkspaceCookieHeader,
  getClientIp,
  resolveWorkspaceSession,
} from "@/lib/security/session";
import {
  getDefaultTier,
  getTierConfig,
  isValidTier,
  TIER_CONFIGS,
  type UserTier,
} from "@/lib/security/tiers";
import { recordTelemetryEvent } from "@/lib/telemetry/events";

const TIER_RANK: Record<UserTier, number> = { free: 0, pro: 1, ultra: 2 };

export const runtime = "nodejs";

function buildInviteGateDeniedResponse() {
  return NextResponse.json(
    { error: "当前处于内测阶段，请先输入邀请码解锁。", code: "AUTH_REQUIRED" },
    { status: 401, headers: { "Cache-Control": "private, no-store" } },
  );
}

type SpeculativeReferralRead =
  | { ok: true; stats: ReferralStats | null }
  | { ok: false };

async function buildAccountPayload(
  req: Request,
  overrideTier?: UserTier,
  overrideAccount?: AccountRecord | null,
  options?: { deferReferralIpWrite?: boolean },
) {
  const acctCookie = readAccountCookie(req.headers);
  const ip = getClientIp(req.headers);
  const deferReferralIpWrite = options?.deferReferralIpWrite === true;

  const isSpeculative = overrideAccount === undefined && Boolean(acctCookie);
  const speculativeAccountId =
    overrideAccount !== undefined ? (overrideAccount?.id ?? null) : (acctCookie?.accountId ?? null);
  const speculativeWorkspaceId =
    overrideAccount !== undefined
      ? (overrideAccount?.workspaceId ?? null)
      : (acctCookie?.workspaceId ?? null);

  const { shortKey, dailyKey } = getRateLimitKeys("ai", {
    ip,
    accountId: speculativeAccountId,
  });

  const [fetchedAccount, initialUsedToday, initialUsed10m, betaBudget, referralOutcome] =
    await Promise.all([
      overrideAccount !== undefined
        ? Promise.resolve(overrideAccount)
        : acctCookie
          ? getAccountById(acctCookie.accountId, { minUpdatedAt: acctCookie.updatedAt })
          : Promise.resolve(null),
      peekRateLimitCount(dailyKey, 24 * 60 * 60 * 1000),
      peekRateLimitCount(shortKey, 10 * 60 * 1000),
      getBetaBudgetSnapshot(),
      isSpeculative && speculativeWorkspaceId
        ? readReferralStats(speculativeWorkspaceId)
            .then((stats): SpeculativeReferralRead => ({ ok: true, stats }))
            .catch((): SpeculativeReferralRead => ({ ok: false }))
        : overrideAccount
          ? getOrCreateReferralStats(overrideAccount.workspaceId, {
              accountId: overrideAccount.id,
              clientIp: ip,
              deferIpWrite: deferReferralIpWrite,
            })
              .then((stats): SpeculativeReferralRead => ({ ok: true, stats }))
              .catch((): SpeculativeReferralRead => ({ ok: false }))
          : Promise.resolve<SpeculativeReferralRead>({ ok: true, stats: null }),
    ]);

  let account = fetchedAccount;
  if (account && overrideTier) {
    account = { ...account, tier: overrideTier };
  }

  let usedToday = initialUsedToday;
  let used10m = initialUsed10m;
  let referralStats: ReferralStats | null = referralOutcome.ok ? referralOutcome.stats : null;

  if (isSpeculative) {
    if (!account) {
      referralStats = null;
      const guestKeys = getRateLimitKeys("ai", { ip, accountId: null });
      [usedToday, used10m] = await Promise.all([
        peekRateLimitCount(guestKeys.dailyKey, 24 * 60 * 60 * 1000),
        peekRateLimitCount(guestKeys.shortKey, 10 * 60 * 1000),
      ]);
    } else {
      const sameWorkspace = account.workspaceId === speculativeWorkspaceId;
      if (sameWorkspace && !referralOutcome.ok) {
        referralStats = null;
      } else {
        referralStats = await getOrCreateReferralStats(account.workspaceId, {
          accountId: account.id,
          clientIp: ip,
          deferIpWrite: deferReferralIpWrite,
          ...(sameWorkspace && referralOutcome.ok
            ? { preloadedStats: referralOutcome.stats }
            : {}),
        }).catch(() => null);
      }
    }
  }

  const tier: UserTier =
    overrideTier ??
    account?.tier ??
    (acctCookie ? getDefaultTier() : await readEffectiveTier(req.headers));
  const tierConfig = getTierConfig(tier);
  const referral = referralStats ? toPublicReferralSummary(referralStats) : undefined;

  return {
    account: account ? toPublicAccount(account) : null,
    tier,
    tierConfig,
    usage: {
      usedToday,
      dailyLimit: tierConfig.aiPerDay,
      used10m,
      limit10m: tierConfig.aiPer10m,
    },
    betaBudget,
    referral,
    canSwitchTier: allowSelfTierSwitch(),
    allTiers: TIER_CONFIGS,
  };
}

export async function GET(req: Request) {
  if (isInviteGateEnabled() && !isRequestAuthenticated(req.headers)) {
    return buildInviteGateDeniedResponse();
  }
  const guestSession = resolveWorkspaceSession(req.headers);
  const workspaceCookie = buildWorkspaceCookieHeader(guestSession, req.headers);
  const payload = await buildAccountPayload(req, undefined, undefined, {
    deferReferralIpWrite: true,
  });
  const res = NextResponse.json(payload, {
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
  if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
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
    action?:
      | "register"
      | "login"
      | "logout"
      | "switch_tier"
      | "redeem_code"
      | "claim_referral"
      | "claim_referral_reward";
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

  if (
    (body.action === "claim_referral" || body.action === "claim_referral_reward") &&
    isInviteGateEnabled() &&
    !isRequestAuthenticated(req.headers)
  ) {
    return buildInviteGateDeniedResponse();
  }

  // Never block logout or tier upgrades behind tight IP rate limits (e.g. campus NAT WiFi).
  // Scope brute-force protection specifically to password login / registration / code redemption / referrals.
  if (body.action === "register") {
    const ipRl = await checkRateLimit(`acct:register:ip:${ip}`, 10, 60 * 60 * 1000);
    if (!ipRl.allowed) {
      return NextResponse.json(
        { error: `当前网络注册过于频繁，请 ${ipRl.retryAfterSec} 秒后再试。` },
        { status: 429, headers: { "Retry-After": String(ipRl.retryAfterSec) } },
      );
    }
  }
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
  } else if (body.action === "claim_referral") {
    const refBucket = sanitizeRefCode(body.refCode).toLowerCase() || "empty";
    const [ipRl, refRl] = await checkRateLimits([
      { key: `acct:referral:ip:${ip}`, limit: 5, windowMs: 10 * 60 * 1000 },
      { key: `acct:referral:code:${refBucket}`, limit: 10, windowMs: 10 * 60 * 1000 },
    ]);
    if (!ipRl.allowed) {
      return NextResponse.json(
        { error: `邀请码核验过于频繁，请 ${ipRl.retryAfterSec} 秒后再试。` },
        { status: 429, headers: { "Retry-After": String(ipRl.retryAfterSec) } },
      );
    }
    if (!refRl.allowed) {
      return NextResponse.json(
        { error: `该邀请码当前请求过多，请 ${refRl.retryAfterSec} 秒后再试。` },
        { status: 429, headers: { "Retry-After": String(refRl.retryAfterSec) } },
      );
    }
  } else if (body.action === "claim_referral_reward") {
    const rl = await checkRateLimit(`acct:referral_reward:ip:${ip}`, 10, 10 * 60 * 1000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `奖励领取尝试过于频繁，请 ${rl.retryAfterSec} 秒后再试。` },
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
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    const payload = await buildAccountPayload(req, result.account.tier, result.account);
    const res = NextResponse.json(
      { ...payload, account: toPublicAccount(result.account) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    res.headers.append("Set-Cookie", buildAccountSessionCookie(result.account, req.headers));
    res.headers.append("Set-Cookie", buildClearGuestTierCookie(req.headers));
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
    const payload = await buildAccountPayload(req, result.account.tier, result.account);
    const res = NextResponse.json(
      {
        ...payload,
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
    res.headers.append("Set-Cookie", buildClearGuestTierCookie(req.headers));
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
    const payload = await buildAccountPayload(req, body.tier, updatedAccount ?? undefined);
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
    const payload = await buildAccountPayload(req, unlockedTier, updatedAccount ?? undefined);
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
    const acctCookie = readAccountCookie(req.headers);
    const account = acctCookie
      ? await getAccountById(acctCookie.accountId, { bypassCache: true })
      : null;
    if (!account) {
      return NextResponse.json(
        { error: "请先注册并登录账号后再完成邀请绑定。", code: "ACCOUNT_REQUIRED" },
        { status: 401, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const result = await claimReferralAttribution({
      inviteeAccountId: account.id,
      inviteeWorkspaceId: account.workspaceId,
      inviteeEmail: account.email,
      inviteeIp: ip,
      refCode: body.refCode ?? "",
      channel: body.channel,
    });
    if (result.attributed) {
      void recordTelemetryEvent({
        workspaceId: account.workspaceId,
        event: "referral_attributed",
        meta: {
          ref: result.refCode,
          ...(result.channel ? { channel: result.channel } : {}),
        },
      });
    }
    const status =
      result.reason === "self_referral" ||
      result.reason === "same_ip_cooldown" ||
      result.reason === "ip_cooldown"
        ? 403
        : 200;
    return NextResponse.json(result, {
      status,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  if (body.action === "claim_referral_reward") {
    const acctCookie = readAccountCookie(req.headers);
    const account = acctCookie
      ? await getAccountById(acctCookie.accountId, { bypassCache: true })
      : null;
    if (!account) {
      return NextResponse.json(
        { error: "请先注册并登录账号后再领取邀请奖励。", code: "ACCOUNT_REQUIRED" },
        { status: 401, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const referralStats = await getOrCreateReferralStats(account.workspaceId, {
      accountId: account.id,
      clientIp: ip,
    });
    const summary = toPublicReferralSummary(referralStats);
    if (!summary.unlockedTier || TIER_RANK[summary.unlockedTier] <= TIER_RANK[account.tier]) {
      return NextResponse.json(
        { error: "当前暂无可领取的邀请升级奖励。" },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const updatedAccount = await updateAccountTier(account.id, summary.unlockedTier);
    if (!updatedAccount) {
      return NextResponse.json(
        { error: "账号状态更新失败，请稍后重试。" },
        { status: 500, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    void recordTelemetryEvent({
      workspaceId: updatedAccount.workspaceId,
      event: "referral_reward_claimed",
      meta: { tier: updatedAccount.tier, invitedCount: summary.invitedCount },
    });

    const payload = await buildAccountPayload(req, updatedAccount.tier, updatedAccount);
    const res = NextResponse.json(payload, { headers: { "Cache-Control": "private, no-store" } });
    res.headers.append("Set-Cookie", buildAccountSessionCookie(updatedAccount, req.headers));
    return res;
  }

  return NextResponse.json({ error: "不支持的操作。" }, { status: 400 });
}
