import { createHmac } from "node:crypto";
import {
  buildCookieString,
  buildWorkspaceCookieHeader,
  getClientIp,
  isSecureRequest,
  parseCookieHeader,
  readHeaderValue,
  resolveWorkspaceSession,
  type HeaderLike,
  type WorkspaceSession,
} from "./session";
import { getAccountById, readAccountCookie, readEffectiveTier } from "./accounts";
import { recordBetaAiCall } from "./beta-budget";
import { checkRateLimits, type RateLimitResult } from "./rate-limit";
import { deriveSigningKey, safeEqual } from "./signing-secret";
import { getDefaultTier, getTierConfig, type TierConfig, type UserTier } from "./tiers";

export const AUTH_COOKIE_NAME = "oh_auth";
const AUTH_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

export function getConfiguredInviteCodes(): string[] {
  const raw = process.env.OFFERHUNT_INVITE_CODES?.trim();
  if (!raw) return [];
  return raw
    .split(/[,，\n\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isInviteGateEnabled(): boolean {
  return getConfiguredInviteCodes().length > 0;
}

function signInviteCode(code: string): string {
  return createHmac("sha256", deriveSigningKey("oh_auth"))
    .update(`invite:${code}`)
    .digest("base64url");
}

export function verifyInviteCode(input: string): string | null {
  const candidate = input.trim();
  if (!candidate) return null;
  for (const code of getConfiguredInviteCodes()) {
    if (safeEqual(candidate, code)) return code;
  }
  return null;
}

export function isRequestAuthenticated(headers: HeaderLike | undefined): boolean {
  if (!isInviteGateEnabled()) return true;
  const cookies = parseCookieHeader(readHeaderValue(headers, "cookie"));
  const token = cookies[AUTH_COOKIE_NAME];
  if (!token) return false;
  return getConfiguredInviteCodes().some((code) => safeEqual(token, signInviteCode(code)));
}

export function buildAuthCookieHeader(code: string, headers?: HeaderLike): string {
  return buildCookieString(AUTH_COOKIE_NAME, signInviteCode(code), {
    maxAge: AUTH_MAX_AGE_SECONDS,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function buildClearAuthCookieHeader(headers?: HeaderLike): string {
  return buildCookieString(AUTH_COOKIE_NAME, "", {
    maxAge: 0,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function isWebsiteCaptureSupported(): boolean {
  // Cloud-native HTML/CSS brand extraction works on Cloudflare Workers as well as local Playwright
  return true;
}

export function isAdminAuthorized(req: Request): boolean {
  const adminToken = process.env.OFFERHUNT_ADMIN_TOKEN?.trim();
  if (!adminToken) return false;
  const authHeader = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const provided = match[1].trim();
  if (!provided) return false;
  return safeEqual(provided, adminToken);
}

export type RateLimitProfile = "ai" | "upload" | "telemetry" | "store";

export interface GuardResult {
  ok: true;
  session: WorkspaceSession;
  workspaceId: string;
  accountId: string | null;
  tier: UserTier;
  tierConfig: TierConfig;
  ip: string;
  workspaceCookie: string | null;
}

export interface GuardError {
  ok: false;
  response: Response;
}

function getRateLimits(
  profile: RateLimitProfile,
  tierConfig: TierConfig,
): {
  shortLimit: number;
  shortWindowMs: number;
  dailyLimit?: number;
} {
  if (profile === "ai") {
    return {
      shortLimit: tierConfig.aiPer10m,
      shortWindowMs: 10 * 60 * 1000,
      dailyLimit: tierConfig.aiPerDay,
    };
  }
  if (profile === "upload") {
    return {
      shortLimit: tierConfig.id === "ultra" ? 60 : tierConfig.id === "pro" ? 25 : 10,
      shortWindowMs: 10 * 60 * 1000,
    };
  }
  if (profile === "telemetry") {
    return {
      shortLimit: 90,
      shortWindowMs: 60 * 1000,
    };
  }
  return {
    shortLimit: 120,
    shortWindowMs: 60 * 1000,
  };
}

export function getRateLimitKeys(
  profile: RateLimitProfile,
  identity: { ip: string; accountId: string | null },
): { shortKey: string; dailyKey: string } {
  const principal = identity.accountId ? `acct:${identity.accountId}` : `ip:${identity.ip}`;
  return {
    shortKey: `${profile}:short:${principal}`,
    dailyKey: `${profile}:day:${principal}`,
  };
}

const AI_IP_CEILING_MULTIPLIER = 1.5;

export function getAiIpCeilingLimits(tierConfig: TierConfig): {
  shortLimit: number;
  dailyLimit: number;
} {
  return {
    shortLimit: Math.max(
      tierConfig.aiPer10m,
      Math.ceil(tierConfig.aiPer10m * AI_IP_CEILING_MULTIPLIER),
    ),
    dailyLimit: Math.max(
      tierConfig.aiPerDay,
      Math.ceil(tierConfig.aiPerDay * AI_IP_CEILING_MULTIPLIER),
    ),
  };
}

function isTierIndependentRateLimit(profile: RateLimitProfile | undefined): profile is "store" | "telemetry" {
  return profile === "store" || profile === "telemetry";
}

export async function guardApiRequest(
  req: Request,
  options: { rateLimit?: RateLimitProfile; requireAuth?: boolean } = {},
): Promise<GuardResult | GuardError> {
  const acctCookie = readAccountCookie(req.headers);
  const guestSession = resolveWorkspaceSession(req.headers);
  const ip = getClientIp(req.headers);

  if (options.requireAuth !== false && !isRequestAuthenticated(req.headers)) {
    const account = acctCookie
      ? await getAccountById(acctCookie.accountId, { minUpdatedAt: acctCookie.updatedAt })
      : null;
    const session: WorkspaceSession = account
      ? { workspaceId: account.workspaceId, isNew: false }
      : guestSession;
    const workspaceCookie = buildWorkspaceCookieHeader(session, req.headers);
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    });
    if (workspaceCookie) headers.append("Set-Cookie", workspaceCookie);
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ error: "当前处于内测阶段，请先输入邀请码解锁。", code: "AUTH_REQUIRED" }),
        { status: 401, headers },
      ),
    };
  }

  let account = null;
  let precomputedRateLimitResults: RateLimitResult[] | null = null;

  if (acctCookie && isTierIndependentRateLimit(options.rateLimit)) {
    const fixedCfg = getRateLimits(options.rateLimit, getTierConfig(getDefaultTier()));
    const { shortKey } = getRateLimitKeys(options.rateLimit, {
      ip,
      accountId: acctCookie.accountId,
    });
    const [resolvedAccount, speculativeResults] = await Promise.all([
      getAccountById(acctCookie.accountId, { minUpdatedAt: acctCookie.updatedAt }),
      checkRateLimits([
        { key: shortKey, limit: fixedCfg.shortLimit, windowMs: fixedCfg.shortWindowMs },
      ]),
    ]);
    account = resolvedAccount;
    if (account) {
      precomputedRateLimitResults = speculativeResults;
    } else {
      const guestKeys = getRateLimitKeys(options.rateLimit, { ip, accountId: null });
      precomputedRateLimitResults = await checkRateLimits([
        {
          key: guestKeys.shortKey,
          limit: fixedCfg.shortLimit,
          windowMs: fixedCfg.shortWindowMs,
        },
      ]);
    }
  } else {
    account = acctCookie
      ? await getAccountById(acctCookie.accountId, { minUpdatedAt: acctCookie.updatedAt })
      : null;
  }

  const workspaceId = account?.workspaceId ?? guestSession.workspaceId;
  const session: WorkspaceSession = account
    ? { workspaceId: account.workspaceId, isNew: false }
    : guestSession;
  const tier: UserTier = account
    ? account.tier
    : acctCookie
      ? getDefaultTier()
      : await readEffectiveTier(req.headers);
  const tierConfig = getTierConfig(tier);
  const workspaceCookie = buildWorkspaceCookieHeader(session, req.headers);

  if (options.rateLimit) {
    let results: RateLimitResult[];
    let dailyIndex = -1;
    let ipShortIndex = -1;
    let ipDailyIndex = -1;

    if (precomputedRateLimitResults) {
      results = precomputedRateLimitResults;
    } else {
      const cfg = getRateLimits(options.rateLimit, tierConfig);
      const { shortKey, dailyKey } = getRateLimitKeys(options.rateLimit, {
        ip,
        accountId: account?.id ?? null,
      });
      const checks = [{ key: shortKey, limit: cfg.shortLimit, windowMs: cfg.shortWindowMs }];
      dailyIndex = cfg.dailyLimit ? checks.length : -1;
      if (cfg.dailyLimit) {
        checks.push({ key: dailyKey, limit: cfg.dailyLimit, windowMs: 24 * 60 * 60 * 1000 });
      }
      if (options.rateLimit === "ai") {
        const ipCeiling = getAiIpCeilingLimits(tierConfig);
        ipShortIndex = checks.length;
        checks.push({
          key: `ai:ip-ceiling:short:${ip}`,
          limit: ipCeiling.shortLimit,
          windowMs: cfg.shortWindowMs,
        });
        ipDailyIndex = checks.length;
        checks.push({
          key: `ai:ip-ceiling:day:${ip}`,
          limit: ipCeiling.dailyLimit,
          windowMs: 24 * 60 * 60 * 1000,
        });
      }

      results = await checkRateLimits(checks);
    }

    const shortCheck = results[0];
    const dailyCheck = dailyIndex >= 0 ? results[dailyIndex] : undefined;
    const ipShortCheck = ipShortIndex >= 0 ? results[ipShortIndex] : undefined;
    const ipDailyCheck = ipDailyIndex >= 0 ? results[ipDailyIndex] : undefined;

    if (!shortCheck.allowed) {
      const upgradeHint =
        tier === "free"
          ? "升级 Pro 或 Ultra 可获得更高使用额度。"
          : tier === "pro"
            ? "升级 Ultra 可享最高使用上限。"
            : "";
      return {
        ok: false,
        response: new Response(
          JSON.stringify({
            error: `当前 ${tierConfig.name} 档位操作过于频繁，请 ${shortCheck.retryAfterSec} 秒后重试。${upgradeHint}`,
            code: "RATE_LIMITED",
            tier,
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "private, no-store",
              "Retry-After": String(shortCheck.retryAfterSec),
            },
          },
        ),
      };
    }

    if (dailyCheck && !dailyCheck.allowed) {
      const upgradeHint =
        tier !== "ultra" ? `升级 ${tier === "free" ? "Pro / Ultra" : "Ultra"} 即可解锁更高每日配额。` : "";
      return {
        ok: false,
        response: new Response(
          JSON.stringify({
            error: `今日 ${tierConfig.name} 档位使用额度已达上限。${upgradeHint}`,
            code: "DAILY_LIMIT_REACHED",
            tier,
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "private, no-store",
              "Retry-After": String(dailyCheck.retryAfterSec),
            },
          },
        ),
      };
    }

    if (ipShortCheck && !ipShortCheck.allowed) {
      return {
        ok: false,
        response: new Response(
          JSON.stringify({
            error: `当前网络 AI 请求过于频繁，请 ${ipShortCheck.retryAfterSec} 秒后重试。`,
            code: "RATE_LIMITED",
            tier,
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "private, no-store",
              "Retry-After": String(ipShortCheck.retryAfterSec),
            },
          },
        ),
      };
    }

    if (ipDailyCheck && !ipDailyCheck.allowed) {
      return {
        ok: false,
        response: new Response(
          JSON.stringify({
            error: "当前网络今日 AI 使用额度已达上限，请明日再试。",
            code: "DAILY_LIMIT_REACHED",
            tier,
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "private, no-store",
              "Retry-After": String(ipDailyCheck.retryAfterSec),
            },
          },
        ),
      };
    }
  }

  if (options.rateLimit === "ai") {
    recordBetaAiCall();
  }

  return {
    ok: true,
    session,
    workspaceId,
    accountId: account?.id ?? null,
    tier,
    tierConfig,
    ip,
    workspaceCookie,
  };
}
