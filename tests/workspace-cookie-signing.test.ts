import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { GET as storeGet } from "@/app/api/store/route";
import { guardApiRequest } from "@/lib/security/access";
import {
  buildWorkspaceCookieHeader,
  COOKIE_MAX_AGE_SECONDS,
  resolveWorkspaceSession,
  signWorkspaceToken,
  verifySignedWorkspaceToken,
} from "@/lib/security/session";
import {
  signCookieToken,
  SigningSecretConfigError,
} from "@/lib/security/signing-secret";
import { deleteStore, writeStore, type OfferHuntDatabase } from "@/lib/storage/db";

const ORIGINAL_ENV = { ...process.env };
const VALID_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";
const VICTIM_WID = "deadbeef01234567";

function resetEphemeralState(): void {
  const holder = globalThis as Record<string, unknown>;
  delete holder.__offerhuntEphemeralSigningSecret;
  delete holder.__offerhuntEphemeralSigningSecretWarned;
}

function setNodeEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) {
    delete env.NODE_ENV;
  } else {
    env.NODE_ENV = value;
  }
}

function createVictimDb(marker: string): OfferHuntDatabase {
  return {
    profile: {
      name: marker,
      contact: "victim@example.com",
      education: "CS",
      targetRoles: ["Security Engineer"],
      links: [],
      skills: ["TypeScript"],
      experiences: [],
      facts: [],
      preferences: [],
      completeness: 50,
      missingSlots: [],
      updatedAt: 1000,
    },
    materials: [],
    dialog: [],
    generatedResumes: [],
    offers: [],
    latestPlaybook: null,
  };
}

describe("oh_wid workspace cookie signing security", () => {
  beforeEach(() => {
    resetEphemeralState();
    delete process.env.OFFERHUNT_AUTH_SECRET;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OFFERHUNT_INVITE_CODES;
  });

  afterEach(() => {
    resetEphemeralState();
    for (const key of Object.keys(process.env)) {
      if (!(key in ORIGINAL_ENV)) delete process.env[key];
    }
    Object.assign(process.env, ORIGINAL_ENV);
  });

  after(async () => {
    await deleteStore(VICTIM_WID).catch(() => undefined);
    await rm(path.join(process.cwd(), ".offerhunt-data", "workspaces", VICTIM_WID), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  });

  it("fails closed with SigningSecretConfigError in production when OFFERHUNT_AUTH_SECRET is unset or too short", async () => {
    setNodeEnv("production");
    process.env.OPENAI_API_KEY = "sk-live-openai-secret-that-must-never-be-used-for-signing";

    const legacyForgedSig = createHmac("sha256", "offerhunt-workspace-dev-secret")
      .update(`wid:${VICTIM_WID}`)
      .digest("base64url");
    const legacyForgedToken = `${VICTIM_WID}.${legacyForgedSig}`;

    // Unset secret in production
    assert.throws(() => signWorkspaceToken(VICTIM_WID), SigningSecretConfigError);
    assert.throws(() => verifySignedWorkspaceToken(legacyForgedToken), SigningSecretConfigError);
    assert.throws(
      () => resolveWorkspaceSession(new Headers({ cookie: `oh_wid=${legacyForgedToken}` })),
      SigningSecretConfigError,
    );
    assert.throws(
      () => buildWorkspaceCookieHeader({ workspaceId: VICTIM_WID, isNew: true }),
      SigningSecretConfigError,
    );

    const forgedReq = new Request("http://127.0.0.1/api/store", {
      headers: { cookie: `oh_wid=${legacyForgedToken}` },
    });
    await assert.rejects(
      () => guardApiRequest(forgedReq, { rateLimit: "store" }),
      SigningSecretConfigError,
    );

    // Request with no oh_wid cookie also fails closed in guardApiRequest when issuing a new cookie
    const emptyReq = new Request("http://127.0.0.1/api/store");
    await assert.rejects(
      () => guardApiRequest(emptyReq, { rateLimit: "store" }),
      SigningSecretConfigError,
    );

    // Short secret (< 32 chars) in production
    process.env.OFFERHUNT_AUTH_SECRET = "too-short-secret-under-32-ch";
    assert.throws(() => signWorkspaceToken(VICTIM_WID), SigningSecretConfigError);
    assert.throws(() => verifySignedWorkspaceToken(legacyForgedToken), SigningSecretConfigError);
    await assert.rejects(
      () => guardApiRequest(forgedReq, { rateLimit: "store" }),
      SigningSecretConfigError,
    );
  });

  it("blocks forged oh_wid cookie from reading a seeded workspace via GET /api/store in production", async () => {
    const marker = "VICTIM_SECRET_WORKSPACE_MARKER";
    await writeStore(VICTIM_WID, createVictimDb(marker));

    setNodeEnv("production");
    delete process.env.OFFERHUNT_AUTH_SECRET;
    delete process.env.OPENAI_API_KEY;

    const sig = createHmac("sha256", "offerhunt-workspace-dev-secret")
      .update(`wid:${VICTIM_WID}`)
      .digest("base64url");
    const req = new Request("http://127.0.0.1/api/store", {
      headers: { cookie: `oh_wid=${VICTIM_WID}.${sig}` },
    });

    await assert.rejects(() => storeGet(req), SigningSecretConfigError);
  });

  it("rejects hardcoded dev secret and OPENAI_API_KEY signatures in both production and development", () => {
    const openaiKey = "sk-live-openai-secret-that-must-never-be-reused-as-signing-key";
    process.env.OPENAI_API_KEY = openaiKey;

    const legacyHardcoded = `${VICTIM_WID}.${createHmac("sha256", "offerhunt-workspace-dev-secret")
      .update(`wid:${VICTIM_WID}`)
      .digest("base64url")}`;
    const legacyOpenAi = `${VICTIM_WID}.${createHmac("sha256", openaiKey)
      .update(`wid:${VICTIM_WID}`)
      .digest("base64url")}`;

    const encodedBody = Buffer.from(
      JSON.stringify({ d: VICTIM_WID, exp: Math.floor(Date.now() / 1000) + 3600 }),
      "utf8",
    ).toString("base64url");
    const jsonHardcoded = `${encodedBody}.${createHmac("sha256", "offerhunt-workspace-dev-secret")
      .update(encodedBody)
      .digest("base64url")}`;
    const jsonOpenAi = `${encodedBody}.${createHmac("sha256", openaiKey)
      .update(encodedBody)
      .digest("base64url")}`;

    // Production with valid OFFERHUNT_AUTH_SECRET
    setNodeEnv("production");
    process.env.OFFERHUNT_AUTH_SECRET = VALID_SECRET;
    assert.equal(verifySignedWorkspaceToken(legacyHardcoded), null);
    assert.equal(verifySignedWorkspaceToken(legacyOpenAi), null);
    assert.equal(verifySignedWorkspaceToken(jsonHardcoded), null);
    assert.equal(verifySignedWorkspaceToken(jsonOpenAi), null);

    // Development without OFFERHUNT_AUTH_SECRET (ephemeral per-process secret)
    setNodeEnv("development");
    delete process.env.OFFERHUNT_AUTH_SECRET;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(verifySignedWorkspaceToken(legacyHardcoded), null);
      assert.equal(verifySignedWorkspaceToken(legacyOpenAi), null);
      assert.equal(verifySignedWorkspaceToken(jsonHardcoded), null);
      assert.equal(verifySignedWorkspaceToken(jsonOpenAi), null);

      const devToken = signWorkspaceToken(VICTIM_WID);
      assert.equal(verifySignedWorkspaceToken(devToken), VICTIM_WID);
    } finally {
      console.warn = origWarn;
    }
  });

  it("enforces domain separation from oh_acct and oh_tier tokens", () => {
    setNodeEnv("production");
    process.env.OFFERHUNT_AUTH_SECRET = VALID_SECRET;

    const nowMs = 1_700_000_000_000;
    const acctToken = signCookieToken(VICTIM_WID, "oh_acct", COOKIE_MAX_AGE_SECONDS, nowMs);
    const tierToken = signCookieToken(VICTIM_WID, "oh_tier", COOKIE_MAX_AGE_SECONDS, nowMs);

    assert.equal(verifySignedWorkspaceToken(acctToken, nowMs + 1000), null);
    assert.equal(verifySignedWorkspaceToken(tierToken, nowMs + 1000), null);
  });

  it("includes 90-day exp claim, rejects expired tokens, validates workspaceId format, and preserves cookie attributes", () => {
    setNodeEnv("production");
    process.env.OFFERHUNT_AUTH_SECRET = VALID_SECRET;

    const issuedAtMs = 1_700_000_000_000;
    const token = signWorkspaceToken(VICTIM_WID, issuedAtMs);

    const [encoded] = token.split(".");
    const decoded = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
      d: string;
      exp: number;
    };
    assert.equal(decoded.d, VICTIM_WID);
    assert.equal(decoded.exp, Math.floor(issuedAtMs / 1000) + COOKIE_MAX_AGE_SECONDS);
    assert.equal(COOKIE_MAX_AGE_SECONDS, 60 * 60 * 24 * 90);

    // Valid before exp
    assert.equal(verifySignedWorkspaceToken(token, issuedAtMs + 1000), VICTIM_WID);
    assert.equal(
      verifySignedWorkspaceToken(token, issuedAtMs + (COOKIE_MAX_AGE_SECONDS - 1) * 1000),
      VICTIM_WID,
    );

    // Rejected at and after exp
    assert.equal(
      verifySignedWorkspaceToken(token, issuedAtMs + COOKIE_MAX_AGE_SECONDS * 1000),
      null,
    );
    assert.equal(
      verifySignedWorkspaceToken(token, issuedAtMs + (COOKIE_MAX_AGE_SECONDS + 60) * 1000),
      null,
    );

    // Valid signature but invalid workspaceId payload must be rejected
    const invalidWidToken = signCookieToken("../etc/passwd", "oh_wid", COOKIE_MAX_AGE_SECONDS, issuedAtMs);
    assert.equal(verifySignedWorkspaceToken(invalidWidToken, issuedAtMs + 1000), null);

    // Cookie header preserves HttpOnly, SameSite=Lax, Max-Age=7776000, and Secure
    const cookieHeader = buildWorkspaceCookieHeader(
      { workspaceId: VICTIM_WID, isNew: true },
      new Headers({ "x-forwarded-proto": "https" }),
    );
    assert.ok(cookieHeader);
    assert.match(cookieHeader, /^oh_wid=/);
    assert.ok(cookieHeader.includes(`Max-Age=${COOKIE_MAX_AGE_SECONDS}`));
    assert.ok(cookieHeader.includes("HttpOnly"));
    assert.ok(cookieHeader.includes("SameSite=Lax"));
    assert.ok(cookieHeader.includes("Secure"));
  });
});
