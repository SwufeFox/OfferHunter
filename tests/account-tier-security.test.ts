import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { GET as accountGet, POST as accountPost } from "@/app/api/account/route";
import { guardApiRequest } from "@/lib/security/access";
import {
  ACCOUNT_COOKIE_NAME,
  buildAccountSessionCookie,
  buildGuestTierCookie,
  normalizeEmail,
  readEffectiveTier,
  TIER_COOKIE_NAME,
  updateAccountTier,
} from "@/lib/security/accounts";
import { resetLocalRateLimitStore } from "@/lib/security/rate-limit";

const ACCOUNTS_DIR = path.join(process.cwd(), ".offerhunt-data", "accounts");
const RUN_ID = randomBytes(6).toString("hex");

function emailKey(email: string): string {
  return createHash("sha256")
    .update(`oh-email:${normalizeEmail(email)}`)
    .digest("hex")
    .slice(0, 32);
}

function getSetCookies(res: Response): string[] {
  return res.headers.getSetCookie?.() ?? [];
}

function extractCookieValue(res: Response, name: string): string | null {
  for (const header of getSetCookies(res)) {
    const [pair] = header.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq).trim() === name) {
      return pair.slice(eq + 1).trim();
    }
  }
  return null;
}

function makeAccountReq(
  body: Record<string, unknown>,
  cookie?: string,
  extraHeaders?: Record<string, string>,
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(extraHeaders ?? {}),
  };
  if (cookie) headers.cookie = cookie;
  return new Request("http://localhost:3000/api/account", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function makeApiReq(cookie?: string, extraHeaders?: Record<string, string>): Request {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (cookie) headers.cookie = cookie;
  return new Request("http://localhost:3000/api/store", {
    method: "GET",
    headers,
  });
}

describe("Server-side tier lookup, registration IP limits, and AI IP ceilings", () => {
  const createdFiles: string[] = [];
  const savedEnv = {
    OFFERHUNT_AUTH_SECRET: process.env.OFFERHUNT_AUTH_SECRET,
    OFFERHUNT_DEFAULT_TIER: process.env.OFFERHUNT_DEFAULT_TIER,
    OFFERHUNT_PRO_CODES: process.env.OFFERHUNT_PRO_CODES,
    OFFERHUNT_ULTRA_CODES: process.env.OFFERHUNT_ULTRA_CODES,
    OFFERHUNT_INVITE_CODES: process.env.OFFERHUNT_INVITE_CODES,
    OFFERHUNT_TRUST_PROXY: process.env.OFFERHUNT_TRUST_PROXY,
  };

  function trackAccount(id: string, email: string) {
    createdFiles.push(
      path.join(ACCOUNTS_DIR, "by-id", `${id}.json`),
      path.join(ACCOUNTS_DIR, "by-email", `${emailKey(email)}.json`),
    );
  }

  beforeEach(() => {
    resetLocalRateLimitStore();
    process.env.OFFERHUNT_AUTH_SECRET = "test-signing-secret-for-account-tier-security-0123456789";
    process.env.OFFERHUNT_DEFAULT_TIER = "free";
    process.env.OFFERHUNT_PRO_CODES = "PRO-TEST-CODE";
    process.env.OFFERHUNT_ULTRA_CODES = "ULTRA-TEST-CODE";
    delete process.env.OFFERHUNT_INVITE_CODES;
    delete process.env.OFFERHUNT_TRUST_PROXY;
  });

  after(async () => {
    resetLocalRateLimitStore();
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await Promise.all(createdFiles.map((f) => rm(f, { force: true }).catch(() => undefined)));
  });

  it("prevents cloning Pro tier via oh_acct or oh_tier on register and clears oh_tier on register & logout", async () => {
    // 1. Register acct1 and upgrade to Pro via valid redeem_code
    const email1 = `pro1-${RUN_ID}@example.com`;
    const reg1Res = await accountPost(
      makeAccountReq({ action: "register", email: email1, password: "password123" }),
    );
    assert.equal(reg1Res.status, 200);
    const reg1Body = (await reg1Res.json()) as { account: { id: string; tier: string }; tier: string };
    assert.equal(reg1Body.account.tier, "free");
    assert.equal(reg1Body.tier, "free");
    trackAccount(reg1Body.account.id, email1);

    const acct1Cookie = extractCookieValue(reg1Res, ACCOUNT_COOKIE_NAME);
    assert.ok(acct1Cookie, "Expected oh_acct cookie on register");

    const redeemRes = await accountPost(
      makeAccountReq(
        { action: "redeem_code", code: "PRO-TEST-CODE" },
        `${ACCOUNT_COOKIE_NAME}=${acct1Cookie}`,
      ),
    );
    assert.equal(redeemRes.status, 200);
    const redeemBody = (await redeemRes.json()) as { tier: string };
    assert.equal(redeemBody.tier, "pro");
    const proAcctCookie = extractCookieValue(redeemRes, ACCOUNT_COOKIE_NAME);
    assert.ok(proAcctCookie, "Expected refreshed oh_acct cookie after redeem_code");

    // 2. Clone attempt with existing Pro oh_acct cookie must NOT create a Pro account
    const email2 = `clone2-${RUN_ID}@example.com`;
    const reg2Res = await accountPost(
      makeAccountReq(
        { action: "register", email: email2, password: "password123" },
        `${ACCOUNT_COOKIE_NAME}=${proAcctCookie}`,
      ),
    );
    assert.equal(reg2Res.status, 200);
    const reg2Body = (await reg2Res.json()) as { account: { id: string; tier: string }; tier: string };
    trackAccount(reg2Body.account.id, email2);
    assert.equal(reg2Body.account.tier, "free");
    assert.equal(reg2Body.tier, "free");

    // oh_tier must be cleared (Max-Age=0) on register
    const reg2SetCookies = getSetCookies(reg2Res);
    assert.ok(
      reg2SetCookies.some((c) => c.startsWith(`${TIER_COOKIE_NAME}=`) && c.includes("Max-Age=0")),
      `Expected oh_tier to be cleared on register, got: ${reg2SetCookies.join(" | ")}`,
    );

    // 3. Clone attempt with valid Pro oh_tier guest cookie must also create a free account and clear oh_tier
    const guestProCookie = buildGuestTierCookie("pro").split(";")[0]!;
    const email3 = `clone3-${RUN_ID}@example.com`;
    const reg3Res = await accountPost(
      makeAccountReq({ action: "register", email: email3, password: "password123" }, guestProCookie),
    );
    assert.equal(reg3Res.status, 200);
    const reg3Body = (await reg3Res.json()) as { account: { id: string; tier: string }; tier: string };
    trackAccount(reg3Body.account.id, email3);
    assert.equal(reg3Body.account.tier, "free");
    assert.equal(reg3Body.tier, "free");
    const reg3SetCookies = getSetCookies(reg3Res);
    assert.ok(
      reg3SetCookies.some((c) => c.startsWith(`${TIER_COOKIE_NAME}=`) && c.includes("Max-Age=0")),
      "Expected oh_tier to be cleared on register with guest oh_tier cookie",
    );

    // 4. Logout clears both oh_acct and oh_tier
    const logoutRes = await accountPost(
      makeAccountReq({ action: "logout" }, `${ACCOUNT_COOKIE_NAME}=${proAcctCookie}; ${guestProCookie}`),
    );
    assert.equal(logoutRes.status, 200);
    const logoutSetCookies = getSetCookies(logoutRes);
    assert.ok(
      logoutSetCookies.some((c) => c.startsWith(`${ACCOUNT_COOKIE_NAME}=`) && c.includes("Max-Age=0")),
      "Expected oh_acct to be cleared on logout",
    );
    assert.ok(
      logoutSetCookies.some((c) => c.startsWith(`${TIER_COOKIE_NAME}=`) && c.includes("Max-Age=0")),
      "Expected oh_tier to be cleared on logout",
    );
  });

  it("enforces per-IP registration rate limit across distinct emails without blocking login or logout", async () => {
    let okCount = 0;
    let first429Index = -1;
    let first429RetryAfter: string | null = null;
    let registeredEmail = "";

    for (let i = 1; i <= 18; i++) {
      const email = `bulk${i}-${RUN_ID}@example.com`;
      const res = await accountPost(
        makeAccountReq({ action: "register", email, password: "password123" }),
      );
      if (res.status === 200) {
        okCount += 1;
        const body = (await res.json()) as { account: { id: string } };
        trackAccount(body.account.id, email);
        if (!registeredEmail) registeredEmail = email;
      } else if (res.status === 429) {
        if (first429Index === -1) {
          first429Index = i;
          first429RetryAfter = res.headers.get("retry-after");
        }
      } else {
        assert.fail(`Unexpected status ${res.status} on registration #${i}`);
      }
    }

    assert.ok(okCount > 0 && okCount <= 10, `Expected <= 10 registrations from one IP, got ${okCount}`);
    assert.ok(first429Index !== -1, "Expected HTTP 429 after exceeding per-IP registration limit");
    assert.ok(first429RetryAfter && Number(first429RetryAfter) > 0, "Expected Retry-After header on 429");

    // Normal login and logout from the same IP must still succeed
    const loginRes = await accountPost(
      makeAccountReq({ action: "login", email: registeredEmail, password: "password123" }),
    );
    assert.equal(loginRes.status, 200);
    const logoutRes = await accountPost(makeAccountReq({ action: "logout" }));
    assert.equal(logoutRes.status, 200);
  });

  it("enforces server-side tier downgrade immediately on old oh_acct cookie and treats deleted accounts as guest", async () => {
    const email = `downgrade-${RUN_ID}@example.com`;
    const regRes = await accountPost(
      makeAccountReq({ action: "register", email, password: "password123" }),
    );
    assert.equal(regRes.status, 200);
    const regBody = (await regRes.json()) as { account: { id: string } };
    trackAccount(regBody.account.id, email);

    // Upgrade to pro and capture signed Pro oh_acct cookie
    const upgraded = await updateAccountTier(regBody.account.id, "pro");
    assert.ok(upgraded);
    const proCookiePair = buildAccountSessionCookie(upgraded).split(";")[0]!;

    // Confirm guardApiRequest sees "pro"
    const beforeDowngrade = await guardApiRequest(makeApiReq(proCookiePair), { rateLimit: "store" });
    assert.equal(beforeDowngrade.ok, true);
    assert.equal(beforeDowngrade.tier, "pro");
    assert.equal(beforeDowngrade.accountId, upgraded.id);

    // Server-side downgrade to free; caller still presents old Pro oh_acct cookie
    await updateAccountTier(upgraded.id, "free");

    const afterDowngrade = await guardApiRequest(makeApiReq(proCookiePair), { rateLimit: "store" });
    assert.equal(afterDowngrade.ok, true);
    assert.equal(afterDowngrade.tier, "free");
    assert.equal(afterDowngrade.accountId, upgraded.id);

    const effectiveTier = await readEffectiveTier(new Headers({ cookie: proCookiePair }));
    assert.equal(effectiveTier, "free");

    // Delete account record from disk -> stale oh_acct cookie must be treated as unauthenticated guest
    await rm(path.join(ACCOUNTS_DIR, "by-id", `${upgraded.id}.json`), { force: true });
    await rm(path.join(ACCOUNTS_DIR, "by-email", `${emailKey(email)}.json`), { force: true });

    const guestProCookiePair = buildGuestTierCookie("pro").split(";")[0]!;
    const staleGuard = await guardApiRequest(
      makeApiReq(`${proCookiePair}; ${guestProCookiePair}`),
      { rateLimit: "store" },
    );
    assert.equal(staleGuard.ok, true);
    assert.equal(staleGuard.accountId, null);
    assert.equal(staleGuard.tier, "free");
    assert.notEqual(staleGuard.workspaceId, upgraded.workspaceId);

    const staleEffectiveTier = await readEffectiveTier(
      new Headers({ cookie: `${proCookiePair}; ${guestProCookiePair}` }),
    );
    assert.equal(staleEffectiveTier, "free");

    const staleGetRes = await accountGet(
      new Request("http://localhost:3000/api/account", {
        headers: { cookie: `${proCookiePair}; ${guestProCookiePair}` },
      }),
    );
    assert.equal(staleGetRes.status, 200);
    const staleGetBody = (await staleGetRes.json()) as { account: unknown; tier: string };
    assert.equal(staleGetBody.account, null);
    assert.equal(staleGetBody.tier, "free");
  });

  it("bounds cross-account AI quota from the same IP via secondary per-IP AI ceiling", async () => {
    // Register Pro account 1 and Free account 2 from the same IP
    const email1 = `ai-pro-${RUN_ID}@example.com`;
    const reg1 = await accountPost(
      makeAccountReq({ action: "register", email: email1, password: "password123" }),
    );
    assert.equal(reg1.status, 200);
    const acct1 = ((await reg1.json()) as { account: { id: string } }).account;
    trackAccount(acct1.id, email1);
    const proAcct1 = await updateAccountTier(acct1.id, "pro");
    assert.ok(proAcct1);
    const proCookie1 = buildAccountSessionCookie(proAcct1).split(";")[0]!;

    const email2 = `ai-free-${RUN_ID}@example.com`;
    const reg2 = await accountPost(
      makeAccountReq({ action: "register", email: email2, password: "password123" }),
    );
    assert.equal(reg2.status, 200);
    const acct2 = ((await reg2.json()) as { account: { id: string } }).account;
    trackAccount(acct2.id, email2);
    const freeCookie2 = extractCookieValue(reg2, ACCOUNT_COOKIE_NAME);
    assert.ok(freeCookie2);

    // Exhaust all 60 Pro 10m AI calls on account 1 (legitimate single-account quota must work)
    for (let i = 0; i < 60; i++) {
      const g = await guardApiRequest(makeApiReq(proCookie1), { rateLimit: "ai" });
      assert.equal(g.ok, true, `Expected Pro AI call #${i + 1} to succeed`);
    }
    const overPro = await guardApiRequest(makeApiReq(proCookie1), { rateLimit: "ai" });
    assert.equal(overPro.ok, false);
    assert.equal(overPro.response.status, 429);

    // Switching to newly registered Free account 2 from the SAME IP must be blocked immediately by per-IP AI ceiling
    const switched = await guardApiRequest(
      makeApiReq(`${ACCOUNT_COOKIE_NAME}=${freeCookie2}`),
      { rateLimit: "ai" },
    );
    assert.equal(switched.ok, false);
    assert.equal(switched.response.status, 429);
    assert.ok(switched.response.headers.get("retry-after"), "Expected Retry-After header on IP ceiling 429");
  });

  it("bounds multiple Free accounts from the same IP via per-IP AI ceiling", async () => {
    const cookies: string[] = [];
    for (let i = 0; i < 3; i++) {
      const email = `ai-multi-free-${i}-${RUN_ID}@example.com`;
      const reg = await accountPost(
        makeAccountReq({ action: "register", email, password: "password123" }),
      );
      assert.equal(reg.status, 200);
      const acct = ((await reg.json()) as { account: { id: string } }).account;
      trackAccount(acct.id, email);
      const cookieVal = extractCookieValue(reg, ACCOUNT_COOKIE_NAME);
      assert.ok(cookieVal);
      cookies.push(`${ACCOUNT_COOKIE_NAME}=${cookieVal}`);
    }

    // Account 1 uses full 16 Free calls
    for (let i = 0; i < 16; i++) {
      const g = await guardApiRequest(makeApiReq(cookies[0]), { rateLimit: "ai" });
      assert.equal(g.ok, true);
    }

    // Account 2 can only use up to the IP ceiling (24 total -> 8 more), then hits 429
    let acct2Allowed = 0;
    let acct2Denied = false;
    for (let i = 0; i < 16; i++) {
      const g = await guardApiRequest(makeApiReq(cookies[1]), { rateLimit: "ai" });
      if (g.ok) {
        acct2Allowed += 1;
      } else {
        assert.equal(g.response.status, 429);
        acct2Denied = true;
        break;
      }
    }
    assert.equal(acct2Allowed, 8, "Expected second Free account on same IP to be capped at IP ceiling");
    assert.equal(acct2Denied, true);

    // Account 3 gets 0 calls immediately
    const acct3 = await guardApiRequest(makeApiReq(cookies[2]), { rateLimit: "ai" });
    assert.equal(acct3.ok, false);
    assert.equal(acct3.response.status, 429);
  });
});
