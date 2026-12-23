import { Agent, routeAgentRequest, type Connection } from "agents";

export interface Env {
  OfferHuntAgent: DurableObjectNamespace<OfferHuntAgent>;
  STORE_BUCKET?: R2Bucket;
  OFFERHUNT_AGENT_SECRET?: string;
}

export interface AgentReminder {
  id: string;
  reminderId?: string;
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

export const INTERNAL_AGENT_HEADER = "x-offerhunt-agent-internal";
export const MAX_ACTIVE_SCHEDULES = 20;
export const MAX_COMPANY_LENGTH = 120;
export const MAX_ROLE_LENGTH = 120;
export const MAX_QUERY_LENGTH = 200;
export const MAX_SCHEDULE_ID_LENGTH = 128;
export const MAX_ACTIVE_STAGE_LENGTH = 120;
export const MAX_LAST_ERROR_LENGTH = 500;

const VALID_STATUSES = new Set<OfferHuntAgentState["status"]>([
  "idle",
  "mentoring",
  "hunting",
  "tailoring",
]);

const VALID_COMPANY_SCALES = new Set<"all" | "startup" | "bigtech">([
  "all",
  "startup",
  "bigtech",
]);

function validateBoundedString(
  value: unknown,
  fieldName: string,
  maxLength: number,
  options: { required?: boolean } = {},
): { ok: true; value: string } | { ok: false; error: string } {
  if (value === undefined || value === null) {
    if (options.required) {
      return { ok: false, error: `缺少必填字段 ${fieldName}。` };
    }
    return { ok: true, value: "" };
  }
  if (typeof value !== "string") {
    return { ok: false, error: `字段 ${fieldName} 必须为字符串。` };
  }
  if (value.length > maxLength) {
    return { ok: false, error: `字段 ${fieldName} 长度不能超过 ${maxLength} 个字符。` };
  }
  const trimmed = value.trim();
  if (options.required && !trimmed) {
    return { ok: false, error: `缺少必填字段 ${fieldName}。` };
  }
  return { ok: true, value: trimmed };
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

  private async prepareScheduleSlot(
    now: number,
  ): Promise<
    | { ok: true; keptReminders: AgentReminder[] }
    | { ok: false; response: Response }
  > {
    const keptReminders = this.state.reminders.slice(0, MAX_ACTIVE_SCHEDULES - 1);
    const evictedReminders = this.state.reminders.slice(MAX_ACTIVE_SCHEDULES - 1);

    const activeSchedules = this.getSchedules();
    const activeIds = new Set(activeSchedules.map((s) => s.id));
    const evictableActiveCount = evictedReminders.filter((r) => activeIds.has(r.id)).length;

    // If evicting the overflow reminders still wouldn't bring active schedules below the cap
    // (for example, legacy orphaned schedules already fill or exceed the cap), fail with 429
    // before mutating anything so users can recover via cancel_schedule / clear_alerts.
    if (activeSchedules.length - evictableActiveCount >= MAX_ACTIVE_SCHEDULES) {
      return {
        ok: false,
        response: Response.json(
          { error: `定时任务数量已达上限（最多 ${MAX_ACTIVE_SCHEDULES} 个），请先取消部分提醒后再试。` },
          { status: 429 },
        ),
      };
    }

    const cancelledIds = new Set<string>();
    for (const evicted of evictedReminders) {
      try {
        await this.cancelSchedule(evicted.id);
        cancelledIds.add(evicted.id);
      } catch {
        // Ignore already-fired or missing schedule IDs so cleanup is not blocked.
      }
    }

    if (this.getSchedules().length >= MAX_ACTIVE_SCHEDULES) {
      if (cancelledIds.size > 0) {
        this.setState({
          ...this.state,
          reminders: this.state.reminders.filter((r) => !cancelledIds.has(r.id)),
          updatedAt: now,
        });
      }
      return {
        ok: false,
        response: Response.json(
          { error: `定时任务数量已达上限（最多 ${MAX_ACTIVE_SCHEDULES} 个），请先取消部分提醒后再试。` },
          { status: 429 },
        ),
      };
    }

    return { ok: true, keptReminders };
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
      r.id === payload.reminderId || r.reminderId === payload.reminderId
        ? { ...r, triggeredAt: now }
        : r,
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
      r.id === payload.reminderId || r.reminderId === payload.reminderId
        ? { ...r, triggeredAt: now }
        : r,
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
      const rawBody: unknown = await request.json().catch(() => null);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return Response.json({ error: "Invalid JSON body." }, { status: 400 });
      }
      const body = rawBody as Record<string, unknown>;

      const now = Date.now();
      const wid =
        (typeof body.workspaceId === "string" && body.workspaceId.trim().slice(0, 64)) ||
        this.state.workspaceId ||
        this.name;

      if (body.action === "sync_status") {
        if (request.headers.get(INTERNAL_AGENT_HEADER) !== "1") {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        let nextStatus = this.state.status;
        if (body.status !== undefined) {
          if (
            typeof body.status !== "string" ||
            !VALID_STATUSES.has(body.status as OfferHuntAgentState["status"])
          ) {
            return Response.json({ error: "Invalid status." }, { status: 400 });
          }
          nextStatus = body.status as OfferHuntAgentState["status"];
        }

        let nextActiveStage = this.state.activeStage;
        if (body.activeStage !== undefined) {
          if (
            typeof body.activeStage !== "string" ||
            body.activeStage.length > MAX_ACTIVE_STAGE_LENGTH
          ) {
            return Response.json(
              { error: `activeStage must be a string of at most ${MAX_ACTIVE_STAGE_LENGTH} chars.` },
              { status: 400 },
            );
          }
          nextActiveStage = body.activeStage;
        }

        let nextLastError = this.state.lastError;
        if (body.lastError !== undefined) {
          if (
            body.lastError !== null &&
            (typeof body.lastError !== "string" || body.lastError.length > MAX_LAST_ERROR_LENGTH)
          ) {
            return Response.json(
              { error: `lastError must be null or a string of at most ${MAX_LAST_ERROR_LENGTH} chars.` },
              { status: 400 },
            );
          }
          nextLastError = body.lastError;
        }

        this.setState({
          ...this.state,
          workspaceId: wid,
          status: nextStatus,
          activeStage: nextActiveStage,
          lastError: nextLastError,
          updatedAt: now,
        });
        return Response.json({ ok: true, state: this.state });
      }

      if (body.action === "schedule_followup") {
        const companyResult = validateBoundedString(body.company, "company", MAX_COMPANY_LENGTH, {
          required: true,
        });
        if (!companyResult.ok) {
          return Response.json({ error: companyResult.error }, { status: 400 });
        }

        const roleResult = validateBoundedString(body.role, "role", MAX_ROLE_LENGTH);
        if (!roleResult.ok) {
          return Response.json({ error: roleResult.error }, { status: 400 });
        }

        if (
          body.hoursDelay !== undefined &&
          (typeof body.hoursDelay !== "number" || !Number.isFinite(body.hoursDelay))
        ) {
          return Response.json({ error: "Invalid hoursDelay." }, { status: 400 });
        }

        const slot = await this.prepareScheduleSlot(now);
        if (!slot.ok) return slot.response;

        const company = companyResult.value;
        const role = roleResult.value;
        const hours = Math.min(168, Math.max(1, Number(body.hoursDelay) || 24));
        const reminderId = `rem-${now}-${Math.random().toString(36).slice(2, 6)}`;
        const sched = await this.schedule(hours * 3600, "onFollowUpDue", {
          reminderId,
          company,
          role,
        });
        const reminder: AgentReminder = {
          id: sched.id,
          reminderId,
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
          reminders: [reminder, ...slot.keptReminders],
          updatedAt: now,
        });
        return Response.json({ ok: true, reminder, state: this.state });
      }

      if (body.action === "schedule_daily_hunt") {
        const queryResult = validateBoundedString(body.query, "query", MAX_QUERY_LENGTH);
        if (!queryResult.ok) {
          return Response.json({ error: queryResult.error }, { status: 400 });
        }

        let companyScale: "all" | "startup" | "bigtech" = "all";
        if (body.companyScale !== undefined) {
          if (
            typeof body.companyScale !== "string" ||
            !VALID_COMPANY_SCALES.has(body.companyScale as "all" | "startup" | "bigtech")
          ) {
            return Response.json({ error: "Invalid companyScale." }, { status: 400 });
          }
          companyScale = body.companyScale as "all" | "startup" | "bigtech";
        }

        const slot = await this.prepareScheduleSlot(now);
        if (!slot.ok) return slot.response;

        const query = queryResult.value;
        const reminderId = `hunt-${now}-${Math.random().toString(36).slice(2, 6)}`;
        const sched = await this.schedule("0 9 * * *", "onDailyHuntTick", {
          reminderId,
          query,
          companyScale,
        });
        const reminder: AgentReminder = {
          id: sched.id,
          reminderId,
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
          reminders: [reminder, ...slot.keptReminders],
          updatedAt: now,
        });
        return Response.json({ ok: true, reminder, state: this.state });
      }

      if (body.action === "cancel_schedule") {
        const scheduleIdResult = validateBoundedString(
          body.scheduleId,
          "scheduleId",
          MAX_SCHEDULE_ID_LENGTH,
          { required: true },
        );
        if (!scheduleIdResult.ok) {
          return Response.json({ error: scheduleIdResult.error }, { status: 400 });
        }

        try {
          await this.cancelSchedule(scheduleIdResult.value);
        } catch {
          // Allow removing stale/already-fired reminder entries even if cancelSchedule throws.
        }
        this.setState({
          ...this.state,
          reminders: this.state.reminders.filter((r) => r.id !== scheduleIdResult.value),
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
