import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

class FakeBaseAgent {
  constructor() {
    this.name = "ws-test";
    this.state = {
      workspaceId: "",
      status: "idle",
      activeStage: "",
      lastError: null,
      reminders: [],
      unreadAlerts: [],
      updatedAt: 0,
    };
    this._schedules = new Map();
    this._nextScheduleId = 1;
    this._cancelFailures = new Set();
    this._cancelledIds = [];
    this._events = [];
  }

  sql(strings, ...values) {
    this._events.push({ strings, values });
    return [];
  }

  setState(next) {
    this.state = next;
  }

  getSchedules() {
    return Array.from(this._schedules.values());
  }

  async schedule(when, callback, payload) {
    const id = `sched-${this._nextScheduleId++}`;
    const entry = { id, when, callback, payload };
    this._schedules.set(id, entry);
    return entry;
  }

  async cancelSchedule(id) {
    this._cancelledIds.push(id);
    if (this._cancelFailures.has(id)) {
      throw new Error(`Schedule ${id} already fired`);
    }
    return this._schedules.delete(id);
  }
}

mock.module("agents", {
  namedExports: {
    Agent: FakeBaseAgent,
    routeAgentRequest: async () => null,
  },
});

const {
  OfferHuntAgent,
  INTERNAL_AGENT_HEADER,
  MAX_ACTIVE_SCHEDULES,
  MAX_COMPANY_LENGTH,
  MAX_ROLE_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_SCHEDULE_ID_LENGTH,
  MAX_ACTIVE_STAGE_LENGTH,
  MAX_LAST_ERROR_LENGTH,
} = await import("../src/index.ts");

function makeRequest(body, headers = {}) {
  return new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("OfferHuntAgent.onRequest security & schedule bounds", () => {
  let agent;

  beforeEach(() => {
    agent = new OfferHuntAgent();
  });

  it("rejects sync_status without internal header with 403 and leaves state unchanged", async () => {
    const res = await agent.onRequest(
      makeRequest({
        action: "sync_status",
        status: "hunting",
        activeStage: "INERT_STATUS_MARKER",
        lastError: "INERT_ERROR_MARKER",
      }),
    );

    assert.equal(res.status, 403);
    assert.equal(agent.state.status, "idle");
    assert.equal(agent.state.activeStage, "");
    assert.equal(agent.state.lastError, null);
  });

  it("accepts sync_status with internal header and validates status, activeStage, and lastError", async () => {
    const okRes = await agent.onRequest(
      makeRequest(
        {
          action: "sync_status",
          status: "hunting",
          activeStage: "scanning-jobs",
          lastError: null,
        },
        { [INTERNAL_AGENT_HEADER]: "1" },
      ),
    );
    assert.equal(okRes.status, 200);
    assert.equal(agent.state.status, "hunting");
    assert.equal(agent.state.activeStage, "scanning-jobs");
    assert.equal(agent.state.lastError, null);

    const badStatusRes = await agent.onRequest(
      makeRequest(
        { action: "sync_status", status: "admin_override" },
        { [INTERNAL_AGENT_HEADER]: "1" },
      ),
    );
    assert.equal(badStatusRes.status, 400);

    const oversizedStageRes = await agent.onRequest(
      makeRequest(
        { action: "sync_status", activeStage: "x".repeat(MAX_ACTIVE_STAGE_LENGTH + 1) },
        { [INTERNAL_AGENT_HEADER]: "1" },
      ),
    );
    assert.equal(oversizedStageRes.status, 400);

    const oversizedErrorRes = await agent.onRequest(
      makeRequest(
        { action: "sync_status", lastError: "e".repeat(MAX_LAST_ERROR_LENGTH + 1) },
        { [INTERNAL_AGENT_HEADER]: "1" },
      ),
    );
    assert.equal(oversizedErrorRes.status, 400);

    // State must remain unchanged after invalid sync_status requests
    assert.equal(agent.state.status, "hunting");
    assert.equal(agent.state.activeStage, "scanning-jobs");
    assert.equal(agent.state.lastError, null);
  });

  it("enforces defense-in-depth length bounds on company, role, query, and scheduleId", async () => {
    const longCompany = await agent.onRequest(
      makeRequest({
        action: "schedule_followup",
        company: "A".repeat(MAX_COMPANY_LENGTH + 1),
        role: "Engineer",
      }),
    );
    assert.equal(longCompany.status, 400);

    const longRole = await agent.onRequest(
      makeRequest({
        action: "schedule_followup",
        company: "Acme",
        role: "R".repeat(MAX_ROLE_LENGTH + 1),
      }),
    );
    assert.equal(longRole.status, 400);

    const longQuery = await agent.onRequest(
      makeRequest({
        action: "schedule_daily_hunt",
        query: "Q".repeat(MAX_QUERY_LENGTH + 1),
      }),
    );
    assert.equal(longQuery.status, 400);

    const longScheduleId = await agent.onRequest(
      makeRequest({
        action: "cancel_schedule",
        scheduleId: "S".repeat(MAX_SCHEDULE_ID_LENGTH + 1),
      }),
    );
    assert.equal(longScheduleId.status, 400);

    assert.equal(agent.getSchedules().length, 0);
  });

  it("evicts and cancels oldest schedules when creating more than 20 reminders", async () => {
    for (let i = 1; i <= 25; i += 1) {
      const res = await agent.onRequest(
        makeRequest({
          action: "schedule_followup",
          company: `INERT_CO_${i}`,
          role: "INERT_ROLE",
          hoursDelay: 24,
        }),
      );
      assert.equal(res.status, 200);
    }

    assert.equal(agent.getSchedules().length, MAX_ACTIVE_SCHEDULES);
    assert.equal(agent.state.reminders.length, MAX_ACTIVE_SCHEDULES);
    assert.deepEqual(agent._cancelledIds, ["sched-1", "sched-2", "sched-3", "sched-4", "sched-5"]);

    const snapshotRes = await agent.onRequest(
      new Request("https://offerhunt-agent.internal/agents/offer-hunt-agent/ws-test", {
        method: "GET",
      }),
    );
    assert.equal(snapshotRes.status, 200);
    const snapshot = await snapshotRes.json();
    assert.equal(snapshot.schedulesCount, MAX_ACTIVE_SCHEDULES);
    assert.equal(snapshot.state.reminders.length, MAX_ACTIVE_SCHEDULES);
  });

  it("handles cancelSchedule throwing for an already-fired evicted reminder without blocking cleanup", async () => {
    for (let i = 1; i <= MAX_ACTIVE_SCHEDULES; i += 1) {
      const res = await agent.onRequest(
        makeRequest({
          action: "schedule_followup",
          company: `CO_${i}`,
          role: "SWE",
        }),
      );
      assert.equal(res.status, 200);
    }

    // Simulate sched-1 having already fired (removed from active schedules & cancelSchedule throws)
    agent._schedules.delete("sched-1");
    agent._cancelFailures.add("sched-1");

    const nextRes = await agent.onRequest(
      makeRequest({
        action: "schedule_daily_hunt",
        query: "staff engineer",
        companyScale: "bigtech",
      }),
    );
    assert.equal(nextRes.status, 200);
    assert.equal(agent.getSchedules().length, MAX_ACTIVE_SCHEDULES);
    assert.equal(agent.state.reminders.length, MAX_ACTIVE_SCHEDULES);
    assert.equal(agent.state.reminders.some((r) => r.id === "sched-1"), false);
  });

  it("returns 429 when legacy orphaned schedules exceed cap, while still allowing cancel_schedule and clear_alerts", async () => {
    // Seed 25 active schedules directly (simulating legacy orphaned schedules)
    for (let i = 1; i <= 25; i += 1) {
      await agent.schedule(3600, "onFollowUpDue", {
        reminderId: `legacy-${i}`,
        company: `LEGACY_${i}`,
        role: "SWE",
      });
    }
    agent.setState({
      ...agent.state,
      reminders: [
        {
          id: "sched-1",
          kind: "followup",
          label: "legacy",
          createdAt: Date.now(),
        },
      ],
      unreadAlerts: [{ id: "alert-1", text: "alert", createdAt: Date.now() }],
    });

    const cappedRes = await agent.onRequest(
      makeRequest({
        action: "schedule_followup",
        company: "NewCo",
        role: "SWE",
      }),
    );
    assert.equal(cappedRes.status, 429);
    assert.equal(agent.getSchedules().length, 25);

    // Recovery actions must still succeed
    const cancelRes = await agent.onRequest(
      makeRequest({
        action: "cancel_schedule",
        scheduleId: "sched-1",
      }),
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(agent.getSchedules().length, 24);
    assert.equal(agent.state.reminders.length, 0);

    const clearRes = await agent.onRequest(makeRequest({ action: "clear_alerts" }));
    assert.equal(clearRes.status, 200);
    assert.equal(agent.state.unreadAlerts.length, 0);
  });

  it("sets triggeredAt when onFollowUpDue and onDailyHuntTick fire with scheduled payloads", async () => {
    const followUpRes = await agent.onRequest(
      makeRequest({
        action: "schedule_followup",
        company: "Acme",
        role: "Backend Engineer",
        hoursDelay: 12,
      }),
    );
    assert.equal(followUpRes.status, 200);
    const followUpBody = await followUpRes.json();
    const followUpSched = agent.getSchedules().find((s) => s.id === followUpBody.reminder.id);
    assert.ok(followUpSched);

    await agent.onFollowUpDue(followUpSched.payload);
    const updatedFollowUp = agent.state.reminders.find((r) => r.id === followUpBody.reminder.id);
    assert.equal(typeof updatedFollowUp?.triggeredAt, "number");

    const huntRes = await agent.onRequest(
      makeRequest({
        action: "schedule_daily_hunt",
        query: "Frontend",
        companyScale: "startup",
      }),
    );
    assert.equal(huntRes.status, 200);
    const huntBody = await huntRes.json();
    const huntSched = agent.getSchedules().find((s) => s.id === huntBody.reminder.id);
    assert.ok(huntSched);

    await agent.onDailyHuntTick(huntSched.payload);
    const updatedHunt = agent.state.reminders.find((r) => r.id === huntBody.reminder.id);
    assert.equal(typeof updatedHunt?.triggeredAt, "number");
  });
});
