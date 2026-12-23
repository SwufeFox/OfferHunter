import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const REPO_ROOT = process.cwd();
const RUN_ID = randomBytes(6).toString("hex");
const AUTH_SECRET = `test-referral-signing-secret-${RUN_ID}`;
const DATA_DIR = path.join(REPO_ROOT, ".offerhunt-data");

function signTestWorkspaceCookie(workspaceId) {
  const key = createHmac("sha256", AUTH_SECRET)
    .update("offerhunt:cookie-key:v1:oh_wid")
    .digest();
  const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 90;
  const encoded = Buffer.from(JSON.stringify({ d: workspaceId, exp }), "utf8").toString("base64url");
  const sig = createHmac("sha256", key).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function extractCookies(res) {
  const raw = res.headers.getSetCookie?.() ?? [];
  const map = {};
  for (const header of raw) {
    const [pair] = header.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) {
      map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
  }
  return { raw, map };
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function waitForServer(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/auth`);
      if (res.ok) return;
    } catch {
      // server not ready yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

describe("Referral security & rate-limit regression suite", () => {
  let serverProc;
  let baseUrl;
  let inviteCookie;
  const createdWorkspaces = [];

  before(async () => {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const hasBuild = existsSync(path.join(REPO_ROOT, ".next", "BUILD_ID"));
    const args = ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "server.mjs", "--port", String(port), "--hostname", "127.0.0.1"];
    if (!hasBuild) args.push("--dev");

    serverProc = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        OFFERHUNT_DEFAULT_TIER: "free",
        OFFERHUNT_PRO_CODES: "p",
        OFFERHUNT_ULTRA_CODES: "u",
        OFFERHUNT_INVITE_CODES: "i",
        OFFERHUNT_AUTH_SECRET: AUTH_SECRET,
        OFFERHUNT_TRUST_PROXY: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    await waitForServer(baseUrl);

    // Obtain a valid invite-gate cookie for authenticated test cases
    const authRes = await fetch(`${baseUrl}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.1" },
      body: JSON.stringify({ action: "login", code: "i" }),
    });
    assert.equal(authRes.status, 200);
    const { map } = extractCookies(authRes);
    assert.ok(map.oh_auth, "Expected oh_auth cookie after invite login");
    inviteCookie = map.oh_auth;
  });

  after(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill("SIGTERM");
      await new Promise((resolve) => {
        serverProc.once("exit", resolve);
        setTimeout(resolve, 3000);
      });
    }
    for (const wid of createdWorkspaces) {
      await rm(path.join(DATA_DIR, "referrals", "stats", `${wid}.json`), { force: true }).catch(() => {});
    }
  });

  async function registerUser({ email, password = "password123", name = "Tester", ip, wid }) {
    const workspaceId = wid ?? `testws${RUN_ID}${randomBytes(4).toString("hex")}`;
    createdWorkspaces.push(workspaceId);
    const res = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": ip,
        Cookie: cookieHeader({
          oh_auth: inviteCookie,
          oh_wid: signTestWorkspaceCookie(workspaceId),
        }),
      },
      body: JSON.stringify({ action: "register", email, password, name }),
    });
    const body = await res.json();
    const cookies = extractCookies(res);
    return { res, body, cookies, workspaceId };
  }

  it("blocks unauthenticated GET/POST referral exploitation when invite gate is enabled", async () => {
    const get1 = await fetch(`${baseUrl}/api/account`, {
      headers: {
        Cookie: "oh_wid=testworkspace00001",
        "X-Forwarded-For": "198.51.100.1",
      },
    });
    assert.equal(get1.status, 401);
    const get1Cookies = extractCookies(get1);
    assert.equal(get1Cookies.map.oh_tier, undefined);

    const claim1 = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "oh_wid=testworkspace00002",
        "X-Forwarded-For": "198.51.100.2",
      },
      body: JSON.stringify({ action: "claim_referral", refCode: "OH-000000" }),
    });
    assert.equal(claim1.status, 401);

    const claim2 = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "oh_wid=testworkspace00003",
        "X-Forwarded-For": "198.51.100.3",
      },
      body: JSON.stringify({ action: "claim_referral", refCode: "OH-000000" }),
    });
    assert.equal(claim2.status, 401);

    const reward = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "oh_wid=testworkspace00001",
        "X-Forwarded-For": "198.51.100.1",
      },
      body: JSON.stringify({ action: "claim_referral_reward" }),
    });
    assert.equal(reward.status, 401);
  });

  it("blocks anonymous guest oh_wid rotation even after invite gate is unlocked", async () => {
    const guestGet = await fetch(`${baseUrl}/api/account`, {
      headers: {
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_wid: "testworkspace00001" }),
        "X-Forwarded-For": "198.51.100.10",
      },
    });
    assert.equal(guestGet.status, 200);
    const guestData = await guestGet.json();
    assert.equal(guestData.tier, "free");
    assert.equal(guestData.referral, undefined);
    assert.equal(extractCookies(guestGet).map.oh_tier, undefined);

    const guestClaim = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_wid: "testworkspace00002" }),
        "X-Forwarded-For": "198.51.100.11",
      },
      body: JSON.stringify({ action: "claim_referral", refCode: "OH-ABCDEF" }),
    });
    assert.equal(guestClaim.status, 401);
    const claimBody = await guestClaim.json();
    assert.equal(claimBody.code, "ACCOUNT_REQUIRED");
  });

  it("enforces self-referral, same-IP cooldown, explicit reward redemption, and no GET auto-upgrade", async () => {
    const inviter = await registerUser({
      email: `inviter-${RUN_ID}@example.test`,
      ip: "203.0.113.10",
    });
    assert.equal(inviter.res.status, 200);
    assert.equal(inviter.body.tier, "free");
    const refCode = inviter.body.referral?.code;
    assert.ok(refCode && refCode.startsWith("OH-"), "Registered account should receive referral code");

    // Self-referral rejected with 403
    const selfClaim = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: inviter.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "claim_referral", refCode }),
    });
    assert.equal(selfClaim.status, 403);
    assert.equal((await selfClaim.json()).reason, "self_referral");

    // Invitee from same origin IP as inviter rejected with 403 (same_ip_cooldown)
    const sameIpInvitee = await registerUser({
      email: `sameip-${RUN_ID}@example.test`,
      ip: "203.0.113.10",
    });
    assert.equal(sameIpInvitee.res.status, 200);
    const sameIpClaim = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: sameIpInvitee.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "claim_referral", refCode }),
    });
    assert.equal(sameIpClaim.status, 403);
    assert.equal((await sameIpClaim.json()).reason, "same_ip_cooldown");

    // Legitimate invitee 1 from distinct IP
    const invitee1 = await registerUser({
      email: `invitee1-${RUN_ID}@example.test`,
      ip: "203.0.113.21",
    });
    assert.equal(invitee1.res.status, 200);
    const claim1 = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.21",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: invitee1.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "claim_referral", refCode }),
    });
    assert.equal(claim1.status, 200);
    const claim1Body = await claim1.json();
    assert.equal(claim1Body.attributed, true);
    assert.equal(claim1Body.inviterTierUnlocked, "pro");

    // Duplicate claim by same invitee is ignored
    const dupClaim = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.29",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: invitee1.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "claim_referral", refCode }),
    });
    assert.equal(dupClaim.status, 200);
    assert.equal((await dupClaim.json()).reason, "already_claimed");

    // Another invitee from the same IP as invitee1 within cooldown is rejected
    const sameClaimIpInvitee = await registerUser({
      email: `sameclaimip-${RUN_ID}@example.test`,
      ip: "203.0.113.21",
    });
    const cooldownClaim = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.21",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: sameClaimIpInvitee.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "claim_referral", refCode }),
    });
    assert.equal(cooldownClaim.status, 403);
    assert.equal((await cooldownClaim.json()).reason, "ip_cooldown");

    // GET /api/account MUST NOT auto-upgrade tier or emit oh_tier / oh_acct cookies
    const inviterGet = await fetch(`${baseUrl}/api/account`, {
      headers: {
        "X-Forwarded-For": "203.0.113.10",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: inviter.cookies.map.oh_acct }),
      },
    });
    assert.equal(inviterGet.status, 200);
    const inviterGetBody = await inviterGet.json();
    assert.equal(inviterGetBody.tier, "free");
    assert.equal(inviterGetBody.referral.invitedCount, 1);
    assert.equal(inviterGetBody.referral.unlockedTier, "pro");
    const inviterGetCookies = extractCookies(inviterGet);
    assert.equal(inviterGetCookies.map.oh_tier, undefined);
    assert.equal(inviterGetCookies.map.oh_acct, undefined);

    // Explicit authenticated POST claim_referral_reward upgrades inviter to pro
    const claimProReward = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: inviter.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "claim_referral_reward" }),
    });
    assert.equal(claimProReward.status, 200);
    const claimProBody = await claimProReward.json();
    assert.equal(claimProBody.tier, "pro");
    const updatedAcctCookie = extractCookies(claimProReward).map.oh_acct;
    assert.ok(updatedAcctCookie, "Expected refreshed oh_acct cookie after explicit reward claim");

    // Second legitimate invitee unlocks ultra
    const invitee2 = await registerUser({
      email: `invitee2-${RUN_ID}@example.test`,
      ip: "203.0.113.22",
    });
    const claim2 = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.22",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: invitee2.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "claim_referral", refCode }),
    });
    assert.equal(claim2.status, 200);
    assert.equal((await claim2.json()).inviterTierUnlocked, "ultra");

    const claimUltraReward = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: updatedAcctCookie }),
      },
      body: JSON.stringify({ action: "claim_referral_reward" }),
    });
    assert.equal(claimUltraReward.status, 200);
    assert.equal((await claimUltraReward.json()).tier, "ultra");
  });

  it("enforces per-IP and per-refCode rate limits on claim_referral", async () => {
    let sawIp429 = false;
    for (let i = 0; i < 6; i++) {
      const res = await fetch(`${baseUrl}/api/account`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.99",
          Cookie: cookieHeader({ oh_auth: inviteCookie, oh_wid: `ratelimitws${RUN_ID}${i}` }),
        },
        body: JSON.stringify({ action: "claim_referral", refCode: "OH-RATELM" }),
      });
      if (res.status === 429) {
        sawIp429 = true;
        assert.ok(res.headers.get("retry-after"), "Expected Retry-After header on 429");
        break;
      }
    }
    assert.equal(sawIp429, true, "Expected HTTP 429 after exceeding per-IP claim_referral rate limit");

    let sawRef429 = false;
    const targetRef = `OH-REF${RUN_ID.slice(0, 4).toUpperCase()}`;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${baseUrl}/api/account`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": `203.0.114.${i + 1}`,
          Cookie: cookieHeader({ oh_auth: inviteCookie, oh_wid: `refratelimit${RUN_ID}${i}` }),
        },
        body: JSON.stringify({ action: "claim_referral", refCode: targetRef }),
      });
      if (res.status === 429) {
        sawRef429 = true;
        assert.ok(res.headers.get("retry-after"), "Expected Retry-After header on 429");
        break;
      }
    }
    assert.equal(sawRef429, true, "Expected HTTP 429 after exceeding per-refCode claim_referral rate limit");
  });

  it("preserves backward compatibility with legacy invitedWorkspaces stats without GET auto-upgrade", async () => {
    const legacyWid = `legacyws${RUN_ID}0001`;
    createdWorkspaces.push(legacyWid);
    const statsDir = path.join(DATA_DIR, "referrals", "stats");
    await mkdir(statsDir, { recursive: true });
    await writeFile(
      path.join(statsDir, `${legacyWid}.json`),
      JSON.stringify({
        code: "OH-LEGACY",
        workspaceId: legacyWid,
        invitedWorkspaces: ["oldguestworkspace0001"],
        updatedAt: Date.now(),
      }),
      "utf-8",
    );

    const legacyUser = await registerUser({
      email: `legacy-${RUN_ID}@example.test`,
      ip: "203.0.113.50",
      wid: legacyWid,
    });
    assert.equal(legacyUser.res.status, 200);
    assert.equal(legacyUser.body.tier, "free");
    assert.equal(legacyUser.body.referral.invitedCount, 1);
    assert.equal(legacyUser.body.referral.unlockedTier, "pro");
  });

  it("keeps redeem_code, logout, and login unaffected", async () => {
    const user = await registerUser({
      email: `paid-${RUN_ID}@example.test`,
      password: "secretpassword",
      ip: "203.0.113.60",
    });
    assert.equal(user.res.status, 200);
    assert.equal(user.body.tier, "free");

    const redeem = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.60",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: user.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "redeem_code", code: "p" }),
    });
    assert.equal(redeem.status, 200);
    assert.equal((await redeem.json()).tier, "pro");

    const logout = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.60",
        Cookie: cookieHeader({ oh_auth: inviteCookie, oh_acct: user.cookies.map.oh_acct }),
      },
      body: JSON.stringify({ action: "logout" }),
    });
    assert.equal(logout.status, 200);

    const login = await fetch(`${baseUrl}/api/account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.60",
        Cookie: cookieHeader({ oh_auth: inviteCookie }),
      },
      body: JSON.stringify({
        action: "login",
        email: `paid-${RUN_ID}@example.test`,
        password: "secretpassword",
      }),
    });
    assert.equal(login.status, 200);
    const loginBody = await login.json();
    assert.equal(loginBody.tier, "pro");
    assert.ok(loginBody.referral?.code, "Login response should include referral summary");
  });
});
