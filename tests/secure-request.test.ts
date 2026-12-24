import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { GET as authGet, POST as authPost } from "@/app/api/auth/route";
import { POST as accountPost } from "@/app/api/account/route";
import { GET as storeGet } from "@/app/api/store/route";
import { buildAuthCookieHeader, buildClearAuthCookieHeader } from "@/lib/security/access";
import {
  buildAccountSessionCookie,
  buildClearAccountCookie,
  buildGuestTierCookie,
  type AccountRecord,
} from "@/lib/security/accounts";
import {
  buildWorkspaceCookieHeader,
  getClientIp,
  INTERNAL_PEER_IP_HEADER,
  INTERNAL_PEER_TOKEN_HEADER,
  isSecureRequest,
} from "@/lib/security/session";

const TEST_AUTH_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_PEER_SECRET = "peer-ip-test-secret-token-value";

const ENV_KEYS = [
  "NODE_ENV",
  "OFFERHUNT_TRUST_PROXY",
  "OFFERHUNT_AUTH_SECRET",
  "OFFERHUNT_INVITE_CODES",
  "OFFERHUNT_ULTRA_CODES",
  "OFFERHUNT_PRO_CODES",
  "__OFFERHUNT_PEER_IP_SECRET",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const originalEnv: Partial<Record<EnvKey, string | undefined>> = {};
for (const key of ENV_KEYS) {
  originalEnv[key] = process.env[key];
}

const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function setEnv(overrides: Partial<Record<EnvKey, string | undefined>>): void {
  const env = process.env as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(overrides) as Array<[EnvKey, string | undefined]>) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
}

function setCloudflareNavigator(enabled: boolean): void {
  if (enabled) {
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Cloudflare-Workers" },
      configurable: true,
      writable: true,
    });
  } else if (originalNavigatorDescriptor) {
    Object.defineProperty(globalThis, "navigator", originalNavigatorDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "navigator");
  }
}

function hasSecureAttribute(cookie: string | null | undefined): boolean {
  if (!cookie) return false;
  return cookie
    .split(";")
    .map((part) => part.trim().toLowerCase())
    .includes("secure");
}

function findCookie(cookies: string[], name: string): string | undefined {
  return cookies.find((cookie) => cookie.startsWith(`${name}=`));
}

afterEach(() => {
  setEnv(originalEnv);
  setCloudflareNavigator(false);
});

describe("isSecureRequest trusted proxy gating", () => {
  it("ignores X-Forwarded-Proto when OFFERHUNT_TRUST_PROXY is unset or disabled", () => {
    for (const value of [undefined, "", "0", "false", "no", "off"]) {
      setEnv({ NODE_ENV: "production", OFFERHUNT_TRUST_PROXY: value });
      assert.equal(
        isSecureRequest(new Headers({ "X-Forwarded-Proto": "http" })),
        true,
        `Expected Secure in production for OFFERHUNT_TRUST_PROXY=${String(value)}`,
      );
      assert.equal(isSecureRequest(new Headers()), true);
    }

    setEnv({ NODE_ENV: "development", OFFERHUNT_TRUST_PROXY: undefined });
    assert.equal(isSecureRequest(new Headers()), false);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "http" })), false);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "https" })), false);
  });

  it("selects the trusted hop from the right in hop-count mode", () => {
    setEnv({ NODE_ENV: "production", OFFERHUNT_TRUST_PROXY: "1" });
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "http, https" })), true);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "https, http" })), false);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "http" })), false);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "https" })), true);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": " , " })), true);
    assert.equal(isSecureRequest(new Headers()), true);

    setEnv({ NODE_ENV: "production", OFFERHUNT_TRUST_PROXY: "true" });
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "http, https" })), true);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "https, http" })), false);

    setEnv({ NODE_ENV: "production", OFFERHUNT_TRUST_PROXY: "2" });
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "http, https, http" })), true);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "https, http, http" })), false);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "https" })), true);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "http" })), false);
  });

  it("verifies peer IP against configured CIDRs before trusting X-Forwarded-Proto", () => {
    setEnv({
      NODE_ENV: "production",
      OFFERHUNT_TRUST_PROXY: "10.0.0.0/8",
      __OFFERHUNT_PEER_IP_SECRET: TEST_PEER_SECRET,
    });

    // Trusted verified peer IP
    assert.equal(
      isSecureRequest(
        new Headers({
          "X-Forwarded-Proto": "http",
          [INTERNAL_PEER_IP_HEADER]: "10.1.2.3",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        }),
      ),
      false,
    );
    assert.equal(
      isSecureRequest(
        new Headers({
          "X-Forwarded-Proto": "http, https",
          [INTERNAL_PEER_IP_HEADER]: "::ffff:10.1.2.3",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        }),
      ),
      true,
    );

    // Untrusted verified peer IP -> fall back to NODE_ENV === "production"
    assert.equal(
      isSecureRequest(
        new Headers({
          "X-Forwarded-Proto": "http",
          [INTERNAL_PEER_IP_HEADER]: "203.0.113.42",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        }),
      ),
      true,
    );

    // Unverified peer IP (missing or invalid token) -> fall back to NODE_ENV === "production"
    assert.equal(
      isSecureRequest(
        new Headers({
          "X-Forwarded-Proto": "http",
          [INTERNAL_PEER_IP_HEADER]: "10.1.2.3",
        }),
      ),
      true,
    );
    assert.equal(
      isSecureRequest(
        new Headers({
          "X-Forwarded-Proto": "http",
          [INTERNAL_PEER_IP_HEADER]: "10.1.2.3",
          [INTERNAL_PEER_TOKEN_HEADER]: "wrong-token",
        }),
      ),
      true,
    );
  });

  it("trusts the rightmost X-Forwarded-Proto value on Cloudflare Workers runtime", () => {
    setEnv({ NODE_ENV: "production", OFFERHUNT_TRUST_PROXY: undefined });
    setCloudflareNavigator(true);

    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "http, https" })), true);
    assert.equal(isSecureRequest(new Headers({ "X-Forwarded-Proto": "https, http" })), false);
    assert.equal(isSecureRequest(new Headers()), true);
  });
});

describe("getClientIp trusted proxy gating", () => {
  it("fails closed to local in CIDR mode when __OFFERHUNT_PEER_IP_SECRET is unset", () => {
    setEnv({
      OFFERHUNT_TRUST_PROXY: "10.0.0.0/8",
      __OFFERHUNT_PEER_IP_SECRET: undefined,
    });

    assert.equal(
      getClientIp(
        new Headers({
          "X-Forwarded-For": "198.51.100.42",
        }),
      ),
      "local",
    );

    // Spoofed raw peer IP header without secret must also be ignored
    assert.equal(
      getClientIp(
        new Headers({
          "X-Forwarded-For": "198.51.100.42",
          [INTERNAL_PEER_IP_HEADER]: "10.1.2.3",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        }),
      ),
      "local",
    );
  });

  it("fails closed to local in CIDR mode when peer token is missing or invalid", () => {
    setEnv({
      OFFERHUNT_TRUST_PROXY: "10.0.0.0/8",
      __OFFERHUNT_PEER_IP_SECRET: TEST_PEER_SECRET,
    });

    assert.equal(
      getClientIp(
        new Headers({
          "X-Forwarded-For": "198.51.100.42",
          [INTERNAL_PEER_IP_HEADER]: "10.1.2.3",
        }),
      ),
      "local",
    );

    assert.equal(
      getClientIp(
        new Headers({
          "X-Forwarded-For": "198.51.100.42",
          [INTERNAL_PEER_IP_HEADER]: "10.1.2.3",
          [INTERNAL_PEER_TOKEN_HEADER]: "wrong-token",
        }),
      ),
      "local",
    );
  });

  it("ignores X-Forwarded-For in CIDR mode when verified peer IP is untrusted", () => {
    setEnv({
      OFFERHUNT_TRUST_PROXY: "10.0.0.0/8",
      __OFFERHUNT_PEER_IP_SECRET: TEST_PEER_SECRET,
    });

    assert.equal(
      getClientIp(
        new Headers({
          "X-Forwarded-For": "198.51.100.42",
          [INTERNAL_PEER_IP_HEADER]: "203.0.113.7",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        }),
      ),
      "203.0.113.7",
    );
  });

  it("extracts rightmost untrusted hop in CIDR mode when verified peer IP is trusted", () => {
    setEnv({
      OFFERHUNT_TRUST_PROXY: "10.0.0.0/8",
      __OFFERHUNT_PEER_IP_SECRET: TEST_PEER_SECRET,
    });

    assert.equal(
      getClientIp(
        new Headers({
          "X-Forwarded-For": "192.0.2.10, 198.51.100.42, 10.2.3.4",
          [INTERNAL_PEER_IP_HEADER]: "10.1.2.3",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        }),
      ),
      "198.51.100.42",
    );

    assert.equal(
      getClientIp(
        new Headers({
          "X-Forwarded-For": "198.51.100.99",
          [INTERNAL_PEER_IP_HEADER]: "::ffff:10.1.2.3",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        }),
      ),
      "198.51.100.99",
    );
  });

  it("preserves hop-count mode and Cloudflare Workers cf-connecting-ip behavior", () => {
    setEnv({
      OFFERHUNT_TRUST_PROXY: "1",
      __OFFERHUNT_PEER_IP_SECRET: undefined,
    });
    assert.equal(
      getClientIp(new Headers({ "X-Forwarded-For": "192.0.2.10, 198.51.100.42" })),
      "198.51.100.42",
    );

    setEnv({
      OFFERHUNT_TRUST_PROXY: "2",
      __OFFERHUNT_PEER_IP_SECRET: undefined,
    });
    assert.equal(
      getClientIp(new Headers({ "X-Forwarded-For": "192.0.2.10, 198.51.100.42, 10.0.0.1" })),
      "198.51.100.42",
    );

    setEnv({ OFFERHUNT_TRUST_PROXY: undefined, __OFFERHUNT_PEER_IP_SECRET: undefined });
    setCloudflareNavigator(true);
    assert.equal(
      getClientIp(
        new Headers({
          "cf-connecting-ip": "203.0.113.55",
          "X-Forwarded-For": "198.51.100.42",
        }),
      ),
      "203.0.113.55",
    );
  });
});

describe("Cookie builders and API routes retain Secure under untrusted X-Forwarded-Proto", () => {
  it("keeps Secure on all six cookie builders in production when proxy is untrusted", () => {
    setEnv({
      NODE_ENV: "production",
      OFFERHUNT_TRUST_PROXY: undefined,
      OFFERHUNT_AUTH_SECRET: TEST_AUTH_SECRET,
    });

    const headers = new Headers({ "X-Forwarded-Proto": "http" });
    const sampleAccount: AccountRecord = {
      id: "0123456789abcdef01234567",
      email: "user@example.com",
      name: "User",
      passwordHash: "hash",
      passwordSalt: "salt",
      tier: "pro",
      workspaceId: "0123456789abcdef0123456789abcdef",
      createdAt: 1000,
      updatedAt: 1000,
    };

    const cookies = [
      buildWorkspaceCookieHeader(
        { workspaceId: "0123456789abcdef0123456789abcdef", isNew: true },
        headers,
      ),
      buildAuthCookieHeader("invite-code", headers),
      buildClearAuthCookieHeader(headers),
      buildAccountSessionCookie(sampleAccount, headers),
      buildClearAccountCookie(headers),
      buildGuestTierCookie("pro", headers),
    ];

    for (const cookie of cookies) {
      assert.ok(hasSecureAttribute(cookie), `Expected Secure attribute on cookie: ${cookie}`);
    }
  });

  it("emits Secure on GET/POST /api/auth, GET /api/store, and POST /api/account with untrusted X-Forwarded-Proto", async () => {
    setEnv({
      NODE_ENV: "production",
      OFFERHUNT_TRUST_PROXY: undefined,
      OFFERHUNT_AUTH_SECRET: TEST_AUTH_SECRET,
      OFFERHUNT_INVITE_CODES: "beta-code",
      OFFERHUNT_ULTRA_CODES: undefined,
      OFFERHUNT_PRO_CODES: undefined,
    });

    const authGetRes = await authGet(
      new Request("http://127.0.0.1:3000/api/auth", {
        headers: { "X-Forwarded-Proto": "http" },
      }),
    );
    assert.ok(hasSecureAttribute(findCookie(authGetRes.headers.getSetCookie(), "oh_wid")));

    const authPostRes = await authPost(
      new Request("http://127.0.0.1:3000/api/auth", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Proto": "http",
        },
        body: JSON.stringify({ action: "login", code: "beta-code" }),
      }),
    );
    assert.equal(authPostRes.status, 200);
    const authCookies = authPostRes.headers.getSetCookie();
    assert.ok(hasSecureAttribute(findCookie(authCookies, "oh_auth")));
    assert.ok(hasSecureAttribute(findCookie(authCookies, "oh_wid")));

    const authCookiePair = findCookie(authCookies, "oh_auth")!.split(";")[0]!;

    const storeGetRes = await storeGet(
      new Request("http://127.0.0.1:3000/api/store", {
        headers: {
          Cookie: authCookiePair,
          "X-Forwarded-Proto": "http",
        },
      }),
    );
    assert.ok(hasSecureAttribute(findCookie(storeGetRes.headers.getSetCookie(), "oh_wid")));

    const accountTierRes = await accountPost(
      new Request("http://127.0.0.1:3000/api/account", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookiePair,
          "X-Forwarded-Proto": "http",
        },
        body: JSON.stringify({ action: "switch_tier", tier: "pro" }),
      }),
    );
    assert.equal(accountTierRes.status, 200);
    const tierCookies = accountTierRes.headers.getSetCookie();
    assert.ok(hasSecureAttribute(findCookie(tierCookies, "oh_tier")));
    assert.ok(hasSecureAttribute(findCookie(tierCookies, "oh_wid")));

    const accountLogoutRes = await accountPost(
      new Request("http://127.0.0.1:3000/api/account", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookiePair,
          "X-Forwarded-Proto": "http",
        },
        body: JSON.stringify({ action: "logout" }),
      }),
    );
    assert.equal(accountLogoutRes.status, 200);
    assert.ok(hasSecureAttribute(findCookie(accountLogoutRes.headers.getSetCookie(), "oh_acct")));
  });

  it("emits Secure in CIDR mode for untrusted peers and in hop-count mode for spoofed leftmost proto", async () => {
    setEnv({
      NODE_ENV: "production",
      OFFERHUNT_TRUST_PROXY: "10.0.0.0/8",
      OFFERHUNT_AUTH_SECRET: TEST_AUTH_SECRET,
      __OFFERHUNT_PEER_IP_SECRET: TEST_PEER_SECRET,
    });

    const untrustedPeerRes = await authGet(
      new Request("http://127.0.0.1:3000/api/auth", {
        headers: {
          "X-Forwarded-Proto": "http",
          [INTERNAL_PEER_IP_HEADER]: "198.51.100.7",
          [INTERNAL_PEER_TOKEN_HEADER]: TEST_PEER_SECRET,
        },
      }),
    );
    assert.ok(hasSecureAttribute(findCookie(untrustedPeerRes.headers.getSetCookie(), "oh_wid")));

    setEnv({
      NODE_ENV: "production",
      OFFERHUNT_TRUST_PROXY: "1",
      OFFERHUNT_AUTH_SECRET: TEST_AUTH_SECRET,
    });

    const spoofedLeftmostRes = await authGet(
      new Request("http://127.0.0.1:3000/api/auth", {
        headers: {
          "X-Forwarded-Proto": "http, https",
        },
      }),
    );
    assert.ok(hasSecureAttribute(findCookie(spoofedLeftmostRes.headers.getSetCookie(), "oh_wid")));
  });
});
