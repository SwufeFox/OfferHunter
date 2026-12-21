import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

let routeCalls = 0;
let routeResponse = null;

mock.module("agents", {
  namedExports: {
    Agent: class MockAgent {},
    routeAgentRequest: async () => {
      routeCalls += 1;
      return routeResponse;
    },
  },
});

const { default: worker, timingSafeSecretEqual } = await import("../src/index.ts");

const VALID_SECRET = "super-secret-agent-token-123";

function makeEnv(secret) {
  return {
    OfferHuntAgent: {},
    ...(secret !== undefined ? { OFFERHUNT_AGENT_SECRET: secret } : {}),
  };
}

describe("workers/agent authentication", () => {
  beforeEach(() => {
    routeCalls = 0;
    routeResponse = new Response(JSON.stringify({ runtime: "cloudflare-agent" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  it("rejects WebSocket upgrade requests missing x-offerhunt-agent-secret with 401", async () => {
    const req = new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1", {
      headers: { Upgrade: "websocket" },
    });

    const res = await worker.fetch(req, makeEnv(VALID_SECRET));
    assert.equal(res.status, 401);
    assert.equal(routeCalls, 0);
  });

  it("rejects WebSocket upgrade requests with wrong x-offerhunt-agent-secret with 401", async () => {
    for (const wrongSecret of [
      "wrong",
      "super-secret-agent-token-124",
      "much-longer-wrong-secret-value-for-length-check",
      "   ",
    ]) {
      const req = new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1", {
        headers: {
          Upgrade: "WebSocket",
          "x-offerhunt-agent-secret": wrongSecret,
        },
      });

      const res = await worker.fetch(req, makeEnv(VALID_SECRET));
      assert.equal(res.status, 401);
    }
    assert.equal(routeCalls, 0);
  });

  it("fails closed with 503 when OFFERHUNT_AGENT_SECRET is unset or blank", async () => {
    for (const configuredSecret of [undefined, "", "   "]) {
      const httpReq = new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1", {
        headers: { "x-offerhunt-agent-secret": VALID_SECRET },
      });
      const wsReq = new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1", {
        headers: {
          Upgrade: "websocket",
          "x-offerhunt-agent-secret": VALID_SECRET,
        },
      });

      const httpRes = await worker.fetch(httpReq, makeEnv(configuredSecret));
      const wsRes = await worker.fetch(wsReq, makeEnv(configuredSecret));
      assert.equal(httpRes.status, 503);
      assert.equal(wsRes.status, 503);
    }
    assert.equal(routeCalls, 0);
  });

  it("rejects standard HTTP requests with missing or wrong x-offerhunt-agent-secret with 401", async () => {
    const missingRes = await worker.fetch(
      new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1"),
      makeEnv(VALID_SECRET),
    );
    assert.equal(missingRes.status, 401);

    const wrongRes = await worker.fetch(
      new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1", {
        method: "POST",
        headers: { "x-offerhunt-agent-secret": "incorrect" },
      }),
      makeEnv(VALID_SECRET),
    );
    assert.equal(wrongRes.status, 401);
    assert.equal(routeCalls, 0);
  });

  it("allows valid x-offerhunt-agent-secret on both HTTP and WebSocket upgrade requests", async () => {
    const httpReq = new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1", {
      method: "POST",
      headers: { "x-offerhunt-agent-secret": `  ${VALID_SECRET}  ` },
    });
    const httpRes = await worker.fetch(httpReq, makeEnv(` ${VALID_SECRET} `));
    assert.equal(httpRes.status, 200);
    assert.equal(routeCalls, 1);

    const wsReq = new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-1", {
      headers: {
        Upgrade: "websocket",
        "x-offerhunt-agent-secret": VALID_SECRET,
      },
    });
    const wsRes = await worker.fetch(wsReq, makeEnv(VALID_SECRET));
    assert.equal(wsRes.status, 200);
    assert.equal(routeCalls, 2);
  });

  it("returns fallback health JSON when authenticated request is not routed to an agent", async () => {
    routeResponse = null;
    const req = new Request("https://offerhunt-agent.internal/", {
      headers: { "x-offerhunt-agent-secret": VALID_SECRET },
    });
    const res = await worker.fetch(req, makeEnv(VALID_SECRET));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { service: "offerhunt-agent", status: "ok" });
    assert.equal(routeCalls, 1);
  });

  it("timingSafeSecretEqual handles equal, unequal, empty, and differing-length secrets", async () => {
    assert.equal(await timingSafeSecretEqual("abc", "abc"), true);
    assert.equal(await timingSafeSecretEqual("abc", "abd"), false);
    assert.equal(await timingSafeSecretEqual("short", "much-longer-secret"), false);
    assert.equal(await timingSafeSecretEqual("", ""), true);
    assert.equal(await timingSafeSecretEqual("", "non-empty"), false);
    assert.equal(await timingSafeSecretEqual("密钥-α", "密钥-α"), true);
    assert.equal(await timingSafeSecretEqual("密钥-α", "密钥-β"), false);
  });
});
