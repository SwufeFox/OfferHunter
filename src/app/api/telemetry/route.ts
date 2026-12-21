import { NextResponse } from "next/server";
import { guardApiRequest, isAdminAuthorized } from "@/lib/security/access";
import {
  ALLOWED_EVENT_NAMES,
  recordTelemetryEvent,
  sanitizeMeta,
  summarizeTelemetry,
} from "@/lib/telemetry/events";

export const runtime = "nodejs";

export async function GET(req: Request) {
  if (!isAdminAuthorized(req)) {
    return NextResponse.json(
      { error: "未授权访问统计接口（请配置 OFFERHUNT_ADMIN_TOKEN）。" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const url = new URL(req.url);
  const days = Number(url.searchParams.get("days") || 7);
  const summary = await summarizeTelemetry(days);
  return NextResponse.json(summary, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function POST(req: Request) {
  const guard = await guardApiRequest(req, { rateLimit: "telemetry", requireAuth: false });
  if (!guard.ok) return guard.response;

  const body = (await req.json().catch(() => null)) as {
    event?: string;
    meta?: unknown;
    feedback?: {
      rating?: string;
      context?: string;
      comment?: string;
    };
  } | null;

  if (!body?.event || !ALLOWED_EVENT_NAMES.has(body.event)) {
    return NextResponse.json({ error: "无效的事件类型" }, { status: 400 });
  }

  let feedback:
    | { rating: "up" | "down" | "note"; context: string; comment?: string }
    | undefined;
  if (body.event === "feedback_submitted" && body.feedback) {
    const rating =
      body.feedback.rating === "up" || body.feedback.rating === "down"
        ? body.feedback.rating
        : "note";
    const context = String(body.feedback.context ?? "global").trim().slice(0, 32) || "global";
    const comment =
      typeof body.feedback.comment === "string"
        ? body.feedback.comment.trim().slice(0, 500)
        : undefined;
    feedback = { rating, context, ...(comment ? { comment } : {}) };
  }

  await recordTelemetryEvent({
    workspaceId: guard.workspaceId,
    event: body.event,
    meta: sanitizeMeta(body.meta),
    feedback,
  });

  const res = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "private, no-store" } });
  if (guard.workspaceCookie) res.headers.append("Set-Cookie", guard.workspaceCookie);
  return res;
}
