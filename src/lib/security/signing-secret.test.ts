import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  deriveSigningKey,
  getSigningSecret,
  MIN_SIGNING_SECRET_LENGTH,
  safeEqual,
  signCookieToken,
  SigningSecretConfigError,
  verifyCookieToken,
} from "./signing-secret.ts";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_NAVIGATOR = Object.getOwnPropertyDescriptor(globalThis, "navigator");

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

describe("signing-secret", () => {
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
    if (ORIGINAL_NAVIGATOR) {
      Object.defineProperty(globalThis, "navigator", ORIGINAL_NAVIGATOR);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("fails closed in production when OFFERHUNT_AUTH_SECRET is unset, ignoring OPENAI_API_KEY and invite codes", () => {
    setNodeEnv("production");
    process.env.OPENAI_API_KEY = "sk-live-openai-secret-that-must-never-be-reused-as-signing-key";
    process.env.OFFERHUNT_INVITE_CODES = "INVITE-1,INVITE-2";

    assert.throws(() => getSigningSecret(), SigningSecretConfigError);
  });

  it("fails closed when OFFERHUNT_AUTH_SECRET is shorter than 32 characters and does not leak it", () => {
    setNodeEnv("production");
    const shortSecret = "offerhunt-account-dev-secret";
    assert.ok(shortSecret.length < MIN_SIGNING_SECRET_LENGTH);
    process.env.OFFERHUNT_AUTH_SECRET = shortSecret;

    assert.throws(
      () => getSigningSecret(),
      (err: unknown) => {
        assert.ok(err instanceof SigningSecretConfigError);
        assert.ok(!err.message.includes(shortSecret));
        return true;
      },
    );
  });

  it("fails closed on Cloudflare Workers runtime even if NODE_ENV is development", () => {
    setNodeEnv("development");
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Cloudflare-Workers" },
      configurable: true,
    });

    assert.throws(() => getSigningSecret(), SigningSecretConfigError);
  });

  it("generates a cached ephemeral 32-byte hex secret and warns once in development", () => {
    setNodeEnv("development");
    process.env.OPENAI_API_KEY = "sk-dev-key-ignored";
    process.env.OFFERHUNT_INVITE_CODES = "DEV-CODE";

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      const first = getSigningSecret();
      const second = getSigningSecret();

      assert.equal(first, second);
      assert.match(first, /^[0-9a-f]{64}$/);
      assert.notEqual(first, "offerhunt-account-dev-secret");
      assert.notEqual(first, "offerhunt-local-dev");
      assert.notEqual(first, process.env.OPENAI_API_KEY);
      assert.equal(warnings.length, 1);
      assert.ok(!warnings[0].includes(first));
    } finally {
      console.warn = origWarn;
    }
  });

  it("derives distinct purpose-specific keys for oh_acct, oh_tier, oh_auth, and oh_wid", () => {
    setNodeEnv("production");
    process.env.OFFERHUNT_AUTH_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

    const acctKey = deriveSigningKey("oh_acct");
    const tierKey = deriveSigningKey("oh_tier");
    const authKey = deriveSigningKey("oh_auth");
    const widKey = deriveSigningKey("oh_wid");

    assert.equal(acctKey.length, 32);
    assert.equal(tierKey.length, 32);
    assert.equal(authKey.length, 32);
    assert.equal(widKey.length, 32);
    assert.notDeepEqual(acctKey, tierKey);
    assert.notDeepEqual(acctKey, authKey);
    assert.notDeepEqual(acctKey, widKey);
    assert.notDeepEqual(tierKey, authKey);
    assert.notDeepEqual(tierKey, widKey);
    assert.notDeepEqual(authKey, widKey);
    assert.deepEqual(acctKey, deriveSigningKey("oh_acct"));
    assert.deepEqual(widKey, deriveSigningKey("oh_wid"));
  });

  it("compares strings in constant time with safeEqual", () => {
    assert.equal(safeEqual("abc123", "abc123"), true);
    assert.equal(safeEqual("abc123", "abc124"), false);
    assert.equal(safeEqual("abc123", "abc12"), false);
  });

  it("enforces domain separation and expiration on oh_acct, oh_tier, and oh_wid tokens", () => {
    setNodeEnv("production");
    process.env.OFFERHUNT_AUTH_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

    const issuedAtMs = 1_700_000_000_000;
    const ttlSeconds = 3600;
    const acctToken = signCookieToken("acct1:ws1:ultra", "oh_acct", ttlSeconds, issuedAtMs);
    const tierToken = signCookieToken("ultra", "oh_tier", ttlSeconds, issuedAtMs);
    const widToken = signCookieToken("deadbeef01234567", "oh_wid", ttlSeconds, issuedAtMs);

    // Valid before expiration
    assert.equal(verifyCookieToken(acctToken, "oh_acct", issuedAtMs + 1000), "acct1:ws1:ultra");
    assert.equal(verifyCookieToken(tierToken, "oh_tier", issuedAtMs + 1000), "ultra");
    assert.equal(verifyCookieToken(widToken, "oh_wid", issuedAtMs + 1000), "deadbeef01234567");

    // Cross-purpose tokens must be rejected
    assert.equal(verifyCookieToken(acctToken, "oh_tier", issuedAtMs + 1000), null);
    assert.equal(verifyCookieToken(acctToken, "oh_wid", issuedAtMs + 1000), null);
    assert.equal(verifyCookieToken(tierToken, "oh_acct", issuedAtMs + 1000), null);
    assert.equal(verifyCookieToken(tierToken, "oh_wid", issuedAtMs + 1000), null);
    assert.equal(verifyCookieToken(widToken, "oh_acct", issuedAtMs + 1000), null);
    assert.equal(verifyCookieToken(widToken, "oh_tier", issuedAtMs + 1000), null);

    // Expired tokens (at exact exp boundary and after) must be rejected
    assert.equal(
      verifyCookieToken(acctToken, "oh_acct", issuedAtMs + ttlSeconds * 1000),
      null,
    );
    assert.equal(
      verifyCookieToken(tierToken, "oh_tier", issuedAtMs + (ttlSeconds + 60) * 1000),
      null,
    );
    assert.equal(
      verifyCookieToken(widToken, "oh_wid", issuedAtMs + ttlSeconds * 1000),
      null,
    );

    // Tampered tokens must be rejected
    const [encoded, sig] = tierToken.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ d: "ultra", exp: Math.floor(issuedAtMs / 1000) + 999_999 }),
      "utf8",
    ).toString("base64url");
    assert.equal(verifyCookieToken(`${tamperedPayload}.${sig}`, "oh_tier", issuedAtMs + 1000), null);
    assert.equal(verifyCookieToken(`${encoded}.bad-signature`, "oh_tier", issuedAtMs + 1000), null);

    // Legacy forged tokens signed with old hardcoded secret or without exp must be rejected
    const legacySig = createHmac("sha256", "offerhunt-account-dev-secret")
      .update("ultra")
      .digest("base64url");
    assert.equal(verifyCookieToken(`ultra.${legacySig}`, "oh_tier", issuedAtMs + 1000), null);

    const noExpSig = createHmac("sha256", deriveSigningKey("oh_tier"))
      .update("ultra")
      .digest("base64url");
    assert.equal(verifyCookieToken(`ultra.${noExpSig}`, "oh_tier", issuedAtMs + 1000), null);
  });
});
