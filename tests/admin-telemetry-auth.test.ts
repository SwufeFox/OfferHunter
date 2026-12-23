import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { GET as telemetryGet } from "@/app/api/telemetry/route";
import { isAdminAuthorized } from "@/lib/security/access";

const TEST_ADMIN_TOKEN = "test-admin-marker-cwe598";

describe("isAdminAuthorized and GET /api/telemetry authorization", () => {
  let prevAdminToken: string | undefined;

  beforeEach(() => {
    prevAdminToken = process.env.OFFERHUNT_ADMIN_TOKEN;
    process.env.OFFERHUNT_ADMIN_TOKEN = TEST_ADMIN_TOKEN;
  });

  afterEach(() => {
    if (prevAdminToken === undefined) {
      delete process.env.OFFERHUNT_ADMIN_TOKEN;
    } else {
      process.env.OFFERHUNT_ADMIN_TOKEN = prevAdminToken;
    }
  });

  it("rejects requests when OFFERHUNT_ADMIN_TOKEN is unset or whitespace-only", () => {
    delete process.env.OFFERHUNT_ADMIN_TOKEN;
    const reqUnset = new Request("http://localhost/api/telemetry", {
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(isAdminAuthorized(reqUnset), false);

    process.env.OFFERHUNT_ADMIN_TOKEN = "   \t\n  ";
    const reqBlank = new Request("http://localhost/api/telemetry", {
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(isAdminAuthorized(reqBlank), false);
  });

  it("rejects unauthenticated requests and query-string ?token= credentials", () => {
    assert.equal(isAdminAuthorized(new Request("http://localhost/api/telemetry")), false);
    assert.equal(
      isAdminAuthorized(
        new Request(`http://localhost/api/telemetry?token=${encodeURIComponent(TEST_ADMIN_TOKEN)}`),
      ),
      false,
    );
  });

  it("rejects malformed, empty, non-Bearer, or wrong Authorization headers", () => {
    const invalidHeaders = [
      "",
      "   ",
      "Bearer",
      "Bearer   ",
      `Bearer${TEST_ADMIN_TOKEN}`,
      `Basic ${TEST_ADMIN_TOKEN}`,
      TEST_ADMIN_TOKEN,
      "Bearer wrong-token",
    ];
    for (const auth of invalidHeaders) {
      const req = new Request("http://localhost/api/telemetry", {
        headers: { Authorization: auth },
      });
      assert.equal(isAdminAuthorized(req), false, `Expected rejection for Authorization: ${JSON.stringify(auth)}`);
    }
  });

  it("accepts valid Authorization Bearer headers case-insensitively", () => {
    const validHeaders = [
      `Bearer ${TEST_ADMIN_TOKEN}`,
      `bearer ${TEST_ADMIN_TOKEN}`,
      `BEARER   ${TEST_ADMIN_TOKEN}  `,
    ];
    for (const auth of validHeaders) {
      const req = new Request("http://localhost/api/telemetry", {
        headers: { Authorization: auth },
      });
      assert.equal(isAdminAuthorized(req), true, `Expected acceptance for Authorization: ${JSON.stringify(auth)}`);
    }
  });

  it("GET /api/telemetry returns 401 without credentials", async () => {
    const res = await telemetryGet(new Request("http://localhost/api/telemetry"));
    assert.equal(res.status, 401);
  });

  it("GET /api/telemetry returns 401 when token is passed only in ?token=", async () => {
    const res = await telemetryGet(
      new Request(`http://localhost/api/telemetry?token=${encodeURIComponent(TEST_ADMIN_TOKEN)}`),
    );
    assert.equal(res.status, 401);
  });

  it("GET /api/telemetry returns 200 with Authorization Bearer header and preserves ?days=", async () => {
    const res = await telemetryGet(
      new Request("http://localhost/api/telemetry?days=7", {
        headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { days: number; totalEvents: number };
    assert.equal(body.days, 7);
    assert.equal(typeof body.totalEvents, "number");
  });
});
