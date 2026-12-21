import { Agent, routeAgentRequest, type Connection } from "agents";

export interface Env {
  OfferHuntAgent: DurableObjectNamespace<OfferHuntAgent>;
  STORE_BUCKET?: R2Bucket;
  OFFERHUNT_AGENT_SECRET?: string;
}

export interface AgentReminder {
  id: string;
  kind: "followup" | "daily_hunt";
  label: string;
  company?: string;
  role?: string;
  query?: string;
  companyScale?: "all" | "startup" | "bigtech";
  createdAt: number;
  dueAt?: number;
  triggeredAt?: number;
}

export interface OfferHuntAgentState {
  workspaceId: string;
  status: "idle" | "mentoring" | "hunting" | "tailoring";
  activeStage: string;
  lastError: string | null;
  reminders: AgentReminder[];
  unreadAlerts: Array<{ id: string; text: string; createdAt: number }>;
  updatedAt: number;
}

/**
 * Per-workspace stateful Cloudflare Agent (Durable Object + SQLite + WebSocket sync).
 * Each OfferHunt workspaceId maps 1:1 to a durable OfferHuntAgent instance:
 * - Real-time WebSocket state sync via this.setState() (survives tab refresh / mobile background)
 * - Durable follow-up reminders & daily auto-hunt schedules via this.schedule()
 * - Embedded SQLite audit log via this.sql
 */
export class OfferHuntAgent extends Agent<Env, OfferHuntAgentState> {
  initialState: OfferHuntAgentState = {
    workspaceId: "",
    status: "idle",
    activeStage: "",
    lastError: null,
    reminders: [],
    unreadAlerts: [],
    updatedAt: 0,
  };

  async onStart(): Promise<void> {
    this.sql`
      CREATE TABLE IF NOT EXISTS agent_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `;
  }

  onConnect(connection: Connection): void {
    connection.send(
      JSON.stringify({
        type: "agent_connected",
        state: this.state,
      }),
    );
  }

  private logEvent(kind: string, detail: string): void {
    const now = Date.now();
    this.sql`
      INSERT INTO agent_events (kind, detail, created_at)
      VALUES (${kind}, ${detail.slice(0, 240)}, ${now})
    `;
  }

  async onFollowUpDue(payload: {
    reminderId: string;
    company: string;
    role: string;
  }): Promise<void> {
    const now = Date.now();
    const text = `「${payload.company} · ${payload.role}」已超过跟进窗口，建议换同部门同学或发跟进邮件。`;
    this.logEvent("followup_due", text);

    const nextReminders = this.state.reminders.map((r) =>
      r.id === payload.reminderId ? { ...r, triggeredAt: now } : r,
    );
    this.setState({
      ...this.state,
      reminders: nextReminders,
      unreadAlerts: [
        { id: `alert-${now}`, text, createdAt: now },
        ...this.state.unreadAlerts,
      ].slice(0, 12),
      updatedAt: now,
    });
  }

  async onDailyHuntTick(payload: {
    reminderId: string;
    query: string;
    companyScale: "all" | "startup" | "bigtech";
  }): Promise<void> {
    const now = Date.now();
    const text = `定时雷达已触发：准备按「${payload.query || "你的档案"}」扫描今日新岗。`;
    this.logEvent("daily_hunt_tick", text);

    const nextReminders = this.state.reminders.map((r) =>
      r.id === payload.reminderId ? { ...r, triggeredAt: now } : r,
    );
    this.setState({
      ...this.state,
      reminders: nextReminders,
      unreadAlerts: [
        { id: `alert-${now}`, text, createdAt: now },
        ...this.state.unreadAlerts,
      ].slice(0, 12),
      updatedAt: now,
    });
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET") {
      const schedules = this.getSchedules();
      return Response.json({
        runtime: "cloudflare-agent",
        state: this.state,
        schedulesCount: schedules.length,
      });
    }

    if (request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        action?:
          | "sync_status"
          | "schedule_followup"
          | "schedule_daily_hunt"
          | "cancel_schedule"
          | "clear_alerts";
        workspaceId?: string;
        status?: OfferHuntAgentState["status"];
        activeStage?: string;
        lastError?: string | null;
        company?: string;
        role?: string;
        hoursDelay?: number;
        query?: string;
        companyScale?: "all" | "startup" | "bigtech";
        scheduleId?: string;
      };

      const now = Date.now();
      const wid = body.workspaceId || this.state.workspaceId || this.name;

      if (body.action === "sync_status") {
        this.setState({
          ...this.state,
          workspaceId: wid,
          status: body.status ?? this.state.status,
          activeStage: body.activeStage ?? this.state.activeStage,
          lastError: body.lastError === undefined ? this.state.lastError : body.lastError,
          updatedAt: now,
        });
        return Response.json({ ok: true, state: this.state });
      }

      if (body.action === "schedule_followup") {
        const company = (body.company ?? "").trim();
        const role = (body.role ?? "").trim();
        if (!company) {
          return Response.json({ error: "缺少公司名称。" }, { status: 400 });
        }
        const hours = Math.min(168, Math.max(1, Number(body.hoursDelay) || 24));
        const reminderId = `rem-${now}-${Math.random().toString(36).slice(2, 6)}`;
        const sched = await this.schedule(hours * 3600, "onFollowUpDue", {
          reminderId,
          company,
          role,
        });
        const reminder: AgentReminder = {
          id: sched.id,
          kind: "followup",
          label: `${hours}h 后提醒跟进 ${company}`,
          company,
          role,
          createdAt: now,
          dueAt: now + hours * 3600 * 1000,
        };
        this.logEvent("schedule_followup", reminder.label);
        this.setState({
          ...this.state,
          workspaceId: wid,
          reminders: [reminder, ...this.state.reminders].slice(0, 20),
          updatedAt: now,
        });
        return Response.json({ ok: true, reminder, state: this.state });
      }

      if (body.action === "schedule_daily_hunt") {
        const query = (body.query ?? "").trim();
        const companyScale = body.companyScale ?? "all";
        const reminderId = `hunt-${now}-${Math.random().toString(36).slice(2, 6)}`;
        const sched = await this.schedule("0 9 * * *", "onDailyHuntTick", {
          reminderId,
          query,
          companyScale,
        });
        const reminder: AgentReminder = {
          id: sched.id,
          kind: "daily_hunt",
          label: `每日 09:00 自动猎岗（${query || "按档案自动探索"}）`,
          query,
          companyScale,
          createdAt: now,
        };
        this.logEvent("schedule_daily_hunt", reminder.label);
        this.setState({
          ...this.state,
          workspaceId: wid,
          reminders: [reminder, ...this.state.reminders].slice(0, 20),
          updatedAt: now,
        });
        return Response.json({ ok: true, reminder, state: this.state });
      }

      if (body.action === "cancel_schedule" && body.scheduleId) {
        await this.cancelSchedule(body.scheduleId);
        this.setState({
          ...this.state,
          reminders: this.state.reminders.filter((r) => r.id !== body.scheduleId),
          updatedAt: now,
        });
        return Response.json({ ok: true, state: this.state });
      }

      if (body.action === "clear_alerts") {
        this.setState({
          ...this.state,
          unreadAlerts: [],
          updatedAt: now,
        });
        return Response.json({ ok: true, state: this.state });
      }

      return Response.json({ error: `Unsupported action at ${url.pathname}` }, { status: 400 });
    }

    return new Response("Method Not Allowed", { status: 405 });
  }
}

const textEncoder = new TextEncoder();

export async function timingSafeSecretEqual(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);

  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(digestA, digestB);
  }

  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Enforce shared-secret authentication on every request (including WebSocket upgrades)
    // and fail closed when OFFERHUNT_AGENT_SECRET is not configured.
    // If browser WebSocket connections are added later, do NOT exempt `Upgrade: websocket`;
    // instead authenticate them with a short-lived HMAC-signed token minted by the Next.js
    // server and bound to a single `workspaceId`.
    const secret = env.OFFERHUNT_AGENT_SECRET?.trim();
    if (!secret) {
      return new Response("Service Unavailable", { status: 503 });
    }

    const provided = request.headers.get("x-offerhunt-agent-secret")?.trim();
    if (!provided || !(await timingSafeSecretEqual(provided, secret))) {
      return new Response("Unauthorized", { status: 401 });
    }

    return (
      (await routeAgentRequest(request, env)) ||
      Response.json({ service: "offerhunt-agent", status: "ok" })
    );
  },
} satisfies ExportedHandler<Env>;
