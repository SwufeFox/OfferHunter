import { NextResponse } from "next/server";
import {
  allowSelfTierSwitch,
  buildAccountSessionCookie,
  buildClearAccountCookie,
  buildGuestTierCookie,
  getAccountById,
  loginAccount,
  readAccountCookie,
  readEffectiveTier,
  registerAccount,
  toPublicAccount,
  updateAccountTier,
  verifyTierUpgradeCode,
} from "@/lib/security/accounts";
import { getBetaBudgetSnapshot } from "@/lib/security/beta-budget";
import { checkRateLimit, peekRateLimitCount } from "@/lib/security/rate-limit";
import {
  buildWorkspaceCookieHeader,
  getClientIp,
  resolveWorkspaceSession,
} from "@/lib/security/session";
import { getTierConfig, isValidTier, TIER_CONFIGS, type UserTier } from "@/lib/security/tiers";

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

  const usedToday = peekRateLimitCount(`ai:day:${workspaceId}`, 24 * 60 * 60 * 1000);
  const used10m = peekRateLimitCount(`ai:short:${ip}:${workspaceId}`, 10 * 60 * 1000);
  const betaBudget = await getBetaBudgetSnapshot();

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
    canSwitchTier: allowSelfTierSwitch(),
    allTiers: TIER_CONFIGS,
  };
}

export async function GET(req: Request) {
  const guestSession = resolveWorkspaceSession(req.headers);
  const workspaceCookie = buildWorkspaceCookieHeader(guestSession, req.headers);
  const payload = await buildAccountPayload(req);
  const res = NextResponse.json(payload, {
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
  if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
  return res;
}

export async function POST(req: Request) {
  const ip = getClientIp(req.headers);
  const body = (await req.json().catch(() => ({}))) as {
    action?: "register" | "login" | "logout" | "switch_tier" | "redeem_code";
    email?: string;
    password?: string;
    name?: string;
    tier?: UserTier;
    code?: string;
  };

  const guestSession = resolveWorkspaceSession(req.headers);
  const currentTier = readEffectiveTier(req.headers);

  // Never block logout or tier upgrades behind tight IP rate limits (e.g. campus NAT WiFi).
  // Scope brute-force protection specifically to password login / registration / code redemption.
  if (body.action === "login" || body.action === "register") {
    const emailBucket = (body.email ?? "").trim().toLowerCase().slice(0, 80) || "anon";
    const rl = checkRateLimit(`acct:${body.action}:${ip}:${emailBucket}`, 15, 5 * 60 * 1000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `该账号尝试次数过多，请 ${rl.retryAfterSec} 秒后再试。` },
        { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } },
      );
    }
  } else if (body.action === "redeem_code") {
    const rl = checkRateLimit(`acct:redeem:${ip}:${guestSession.workspaceId}`, 20, 10 * 60 * 1000);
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
    const usedToday = peekRateLimitCount(`ai:day:${result.account.workspaceId}`, 24 * 60 * 60 * 1000);
    const used10m = peekRateLimitCount(`ai:short:${ip}:${result.account.workspaceId}`, 10 * 60 * 1000);
    const betaBudget = await getBetaBudgetSnapshot();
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
    const acctCookie = readAccountCookie(req.headers);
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
    const acctCookie = readAccountCookie(req.headers);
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
    if (updatedAccount) {
      res.headers.append("Set-Cookie", buildAccountSessionCookie(updatedAccount, req.headers));
    } else {
      res.headers.append("Set-Cookie", buildGuestTierCookie(unlockedTier, req.headers));
    }
    return res;
  }

  return NextResponse.json({ error: "不支持的操作。" }, { status: 400 });
}
