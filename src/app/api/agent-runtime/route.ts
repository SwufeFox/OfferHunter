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

export async function POST(req: Request) {
  const access = await guardApiRequest(req, { rateLimit: "store" });
  if (!access.ok) return access.response;

  const body = (await req.json().catch(() => ({}))) as {
    action?: "schedule_followup" | "schedule_daily_hunt" | "cancel_schedule" | "clear_alerts";
    company?: string;
    role?: string;
    hoursDelay?: number;
    query?: string;
    companyScale?: "all" | "startup" | "bigtech";
    scheduleId?: string;
  };

  if (body.action === "schedule_daily_hunt" && access.tier !== "ultra") {
    return NextResponse.json(
      { error: "每日自动定时猎岗为 Ultra 专属权益，升级 Ultra 即可开启。" },
      { status: 403 },
    );
  }

  const upstream = await callCloudflareAgent(access.workspaceId, {
    method: "POST",
    body,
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
