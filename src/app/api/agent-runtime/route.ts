import { NextResponse } from "next/server";
import {
  callCloudflareAgent,
  getAgentRuntimeSnapshot,
} from "@/lib/cloudflare-agent-bridge";
import { guardApiRequest } from "@/lib/security/access";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const access = await guardApiRequest(req, { rateLimit: "store" });
  if (!access.ok) return access.response;

  const snapshot = await getAgentRuntimeSnapshot(access.workspaceId);
  const res = NextResponse.json(snapshot, {
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
  if (access.workspaceCookie) res.headers.append("Set-Cookie", access.workspaceCookie);
  return res;
}

const PUBLIC_AGENT_ACTIONS = new Set([
  "schedule_followup",
  "schedule_daily_hunt",
  "cancel_schedule",
  "clear_alerts",
] as const);

const VALID_COMPANY_SCALES = new Set(["all", "startup", "bigtech"] as const);

const MAX_COMPANY_LENGTH = 120;
const MAX_ROLE_LENGTH = 120;
const MAX_QUERY_LENGTH = 200;
const MAX_SCHEDULE_ID_LENGTH = 128;

type PublicAgentAction =
  | "schedule_followup"
  | "schedule_daily_hunt"
  | "cancel_schedule"
  | "clear_alerts";

type CompanyScale = "all" | "startup" | "bigtech";

function badRequest(error: string, workspaceCookie: string | null): NextResponse {
  const res = NextResponse.json(
    { error },
    { status: 400, headers: { "Cache-Control": "private, no-store" } },
  );
  if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
  return res;
}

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

export async function POST(req: Request) {
  const access = await guardApiRequest(req, { rateLimit: "store" });
  if (!access.ok) return access.response;

  const rawBody: unknown = await req.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return badRequest("请求体必须为 JSON 对象。", access.workspaceCookie);
  }

  const body = rawBody as Record<string, unknown>;
  if (
    typeof body.action !== "string" ||
    !PUBLIC_AGENT_ACTIONS.has(body.action as PublicAgentAction)
  ) {
    return badRequest("不支持的 Agent 操作。", access.workspaceCookie);
  }

  const action = body.action as PublicAgentAction;

  if (action === "schedule_daily_hunt" && access.tier !== "ultra") {
    const res = NextResponse.json(
      { error: "每日自动定时猎岗为 Ultra 专属权益，升级 Ultra 即可开启。" },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
    if (access.workspaceCookie) res.headers.append("Set-Cookie", access.workspaceCookie);
    return res;
  }

  let sanitizedPayload: Record<string, unknown>;

  if (action === "schedule_followup") {
    const company = validateBoundedString(body.company, "company", MAX_COMPANY_LENGTH, {
      required: true,
    });
    if (!company.ok) return badRequest(company.error, access.workspaceCookie);

    const role = validateBoundedString(body.role, "role", MAX_ROLE_LENGTH);
    if (!role.ok) return badRequest(role.error, access.workspaceCookie);

    let hoursDelay: number | undefined;
    if (body.hoursDelay !== undefined) {
      if (typeof body.hoursDelay !== "number" || !Number.isFinite(body.hoursDelay)) {
        return badRequest("字段 hoursDelay 必须为有效数字。", access.workspaceCookie);
      }
      hoursDelay = Math.min(168, Math.max(1, body.hoursDelay));
    }

    sanitizedPayload = {
      action,
      company: company.value,
      role: role.value,
      ...(hoursDelay !== undefined ? { hoursDelay } : {}),
    };
  } else if (action === "schedule_daily_hunt") {
    const query = validateBoundedString(body.query, "query", MAX_QUERY_LENGTH);
    if (!query.ok) return badRequest(query.error, access.workspaceCookie);

    let companyScale: CompanyScale = "all";
    if (body.companyScale !== undefined) {
      if (
        typeof body.companyScale !== "string" ||
        !VALID_COMPANY_SCALES.has(body.companyScale as CompanyScale)
      ) {
        return badRequest("字段 companyScale 无效。", access.workspaceCookie);
      }
      companyScale = body.companyScale as CompanyScale;
    }

    sanitizedPayload = {
      action,
      query: query.value,
      companyScale,
    };
  } else if (action === "cancel_schedule") {
    const scheduleId = validateBoundedString(
      body.scheduleId,
      "scheduleId",
      MAX_SCHEDULE_ID_LENGTH,
      { required: true },
    );
    if (!scheduleId.ok) return badRequest(scheduleId.error, access.workspaceCookie);

    sanitizedPayload = {
      action,
      scheduleId: scheduleId.value,
    };
  } else {
    sanitizedPayload = { action: "clear_alerts" };
  }

  const upstream = await callCloudflareAgent(access.workspaceId, {
    method: "POST",
    body: sanitizedPayload,
  });

  if (!upstream) {
    return NextResponse.json(
      {
        error:
          "当前处于本地无状态模式，部署 Cloudflare Agent Worker 并配置 OFFERHUNT_AGENT_URL 后即可启用定时调度与持久化提醒。",
        runtime: "local-stateless",
      },
      { status: 501 },
    );
  }

  const data = await upstream.json().catch(() => ({}));
  const res = NextResponse.json(data, {
    status: upstream.status,
    headers: { "Cache-Control": "private, no-store" },
  });
  if (access.workspaceCookie) res.headers.append("Set-Cookie", access.workspaceCookie);
  return res;
}
