import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { GET, POST } from "@/app/api/agent-runtime/route";
import {
  AGENT_INTERNAL_HEADER,
  callCloudflareAgent,
  syncAgentStatus,
} from "@/lib/cloudflare-agent-bridge";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";

describe("POST/GET /api/agent-runtime allowlist, input bounds, and bridge separation", () => {
  const originalFetch = globalThis.fetch;
  const originalAgentUrl = process.env.OFFERHUNT_AGENT_URL;
  const originalAgentSecret = process.env.OFFERHUNT_AGENT_SECRET;
  const originalDefaultTier = process.env.OFFERHUNT_DEFAULT_TIER;
  const originalAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

  let capturedUpstreamRequests: Array<{
    method: string;
    url: string;
    headers: Headers;
    body: Record<string, unknown> | undefined;
  }>;

  beforeEach(() => {
    capturedUpstreamRequests = [];
    process.env.OFFERHUNT_AGENT_URL = "http://agent.local.test";
    process.env.OFFERHUNT_AGENT_SECRET = "test-shared-secret";
    process.env.OFFERHUNT_DEFAULT_TIER = "free";
    process.env.OFFERHUNT_AUTH_SECRET = "test-agent-runtime-signing-secret-32chars!";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (!url.startsWith("http://agent.local.test/agents/offer-hunt-agent/")) {
        return originalFetch(input, init);
      }

      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;

      capturedUpstreamRequests.push({ method, url, headers, body: parsedBody });

      if (method === "GET") {
        return Response.json({
          runtime: "cloudflare-agent",
          state: {
            workspaceId: url.split("/").pop() || "default",
            status: "idle",
            activeStage: "",
            lastError: null,
            reminders: [],
            unreadAlerts: [],
            updatedAt: 0,
          },
          schedulesCount: 0,
        });
      }

      if (parsedBody?.action === "sync_status" && headers.get(AGENT_INTERNAL_HEADER) !== "1") {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }

      return Response.json({ ok: true, echoed: parsedBody });
    }) as typeof fetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    if (originalAgentUrl === undefined) delete process.env.OFFERHUNT_AGENT_URL;
    else process.env.OFFERHUNT_AGENT_URL = originalAgentUrl;
    if (originalAgentSecret === undefined) delete process.env.OFFERHUNT_AGENT_SECRET;
    else process.env.OFFERHUNT_AGENT_SECRET = originalAgentSecret;
    if (originalDefaultTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
    else process.env.OFFERHUNT_DEFAULT_TIER = originalDefaultTier;
    if (originalAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = originalAuthSecret;
  });

  it("rejects internal sync_status action on public POST /api/agent-runtime with 400 and never forwards upstream", async () => {
    const wid = "agentsecwid00000000000001";
    const cookieHeader = buildWorkspaceCookieHeader({ workspaceId: wid, isNew: true })!.split(";")[0]!;

    const syncRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({
          action: "sync_status",
          status: "hunting",
          activeStage: "INERT_STATUS_MARKER",
          lastError: "INERT_ERROR_MARKER",
        }),
      }),
    );

    assert.equal(syncRes.status, 400);
    assert.equal(capturedUpstreamRequests.length, 0);

    const snapRes = await GET(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        headers: { Cookie: cookieHeader },
      }),
    );
    assert.equal(snapRes.status, 200);
    const snap = (await snapRes.json()) as {
      state: { status: string; activeStage: string; lastError: string | null };
    };
    assert.equal(snap.state.status, "idle");
    assert.equal(snap.state.activeStage, "");
    assert.equal(snap.state.lastError, null);
  });

  it("rejects unknown actions, malformed bodies, oversized fields, and strips unexpected payload properties", async () => {
    const wid = "agentsecwid00000000000002";
    const cookieHeader = buildWorkspaceCookieHeader({ workspaceId: wid, isNew: true })!.split(";")[0]!;

    const badPayloads: unknown[] = [
      null,
      [],
      { action: "unknown_action" },
      {},
      { action: "schedule_followup", company: "" },
      { action: "schedule_followup", company: "   " },
      { action: "schedule_followup", company: "A".repeat(121), role: "SWE" },
      { action: "schedule_followup", company: "Acme", role: "R".repeat(121) },
      { action: "schedule_followup", company: "Acme", hoursDelay: "24" },
      { action: "schedule_followup", company: "Acme", hoursDelay: Number.NaN },
      { action: "cancel_schedule", scheduleId: "" },
      { action: "cancel_schedule", scheduleId: "S".repeat(129) },
    ];

    for (const payload of badPayloads) {
      const res = await POST(
        new Request("http://127.0.0.1:3000/api/agent-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookieHeader },
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res.status, 400, `Expected 400 for payload: ${JSON.stringify(payload)}`);
    }
    assert.equal(capturedUpstreamRequests.length, 0);

    // Valid request with extra injected fields must strip unexpected fields before forwarding
    const validRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({
          action: "schedule_followup",
          company: "  Acme Corp  ",
          role: "  Staff Engineer ",
          hoursDelay: 48,
          status: "hunting",
          activeStage: "INJECTED",
          lastError: "INJECTED",
        }),
      }),
    );
    assert.equal(validRes.status, 200);
    assert.equal(capturedUpstreamRequests.length, 1);
    const forwarded = capturedUpstreamRequests[0]!;
    assert.equal(forwarded.headers.get(AGENT_INTERNAL_HEADER), null);
    assert.deepEqual(forwarded.body, {
      action: "schedule_followup",
      company: "Acme Corp",
      role: "Staff Engineer",
      hoursDelay: 48,
      workspaceId: wid,
    });
  });

  it("sets internal header only via syncAgentStatus and not via public callCloudflareAgent", async () => {
    const wid = "agentsecwid00000000000004";

    const directPublicSync = await callCloudflareAgent(wid, {
      method: "POST",
      body: { action: "sync_status", status: "hunting" },
    });
    assert.ok(directPublicSync);
    assert.equal(directPublicSync.status, 403);
    assert.equal(capturedUpstreamRequests[0]!.headers.get(AGENT_INTERNAL_HEADER), null);

    await syncAgentStatus(wid, {
      status: "tailoring",
      activeStage: "resume-tailor",
      lastError: null,
    });
    assert.equal(capturedUpstreamRequests[1]!.headers.get(AGENT_INTERNAL_HEADER), "1");
    assert.deepEqual(capturedUpstreamRequests[1]!.body, {
      action: "sync_status",
      status: "tailoring",
      activeStage: "resume-tailor",
      lastError: null,
      workspaceId: wid,
    });
  });

  it("enforces Ultra tier and query/companyScale bounds for schedule_daily_hunt", async () => {
    const wid = "agentsecwid00000000000005";
    const cookieHeader = buildWorkspaceCookieHeader({ workspaceId: wid, isNew: true })!.split(";")[0]!;

    // Free tier gets 403
    const freeRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({ action: "schedule_daily_hunt", query: "frontend" }),
      }),
    );
    assert.equal(freeRes.status, 403);

    // Ultra tier validates query length & companyScale
    process.env.OFFERHUNT_DEFAULT_TIER = "ultra";
    const oversizedQueryRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({ action: "schedule_daily_hunt", query: "q".repeat(201) }),
      }),
    );
    assert.equal(oversizedQueryRes.status, 400);

    const invalidScaleRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({
          action: "schedule_daily_hunt",
          query: "frontend",
          companyScale: "enterprise",
        }),
      }),
    );
    assert.equal(invalidScaleRes.status, 400);

    const okRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({
          action: "schedule_daily_hunt",
          query: "  frontend  ",
          companyScale: "startup",
          extraField: "should-be-stripped",
        }),
      }),
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(capturedUpstreamRequests[0]!.body, {
      action: "schedule_daily_hunt",
      query: "frontend",
      companyScale: "startup",
      workspaceId: wid,
    });
  });

  it("allows cancel_schedule and clear_alerts with sanitized payloads", async () => {
    const wid = "agentsecwid00000000000006";
    const cookieHeader = buildWorkspaceCookieHeader({ workspaceId: wid, isNew: true })!.split(";")[0]!;

    const cancelRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({
          action: "cancel_schedule",
          scheduleId: " sched-42 ",
          extra: true,
        }),
      }),
    );
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(capturedUpstreamRequests[0]!.body, {
      action: "cancel_schedule",
      scheduleId: "sched-42",
      workspaceId: wid,
    });

    const clearRes = await POST(
      new Request("http://127.0.0.1:3000/api/agent-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({
          action: "clear_alerts",
          status: "hunting",
        }),
      }),
    );
    assert.equal(clearRes.status, 200);
    assert.deepEqual(capturedUpstreamRequests[1]!.body, {
      action: "clear_alerts",
      workspaceId: wid,
    });
  });
});
