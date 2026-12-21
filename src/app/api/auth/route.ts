import { NextResponse } from "next/server";
import {
  buildAuthCookieHeader,
  buildClearAuthCookieHeader,
  isInviteGateEnabled,
  isRequestAuthenticated,
  isWebsiteCaptureSupported,
  verifyInviteCode,
} from "@/lib/security/access";
import { checkRateLimit } from "@/lib/security/rate-limit";
import {
  buildWorkspaceCookieHeader,
  getClientIp,
  resolveWorkspaceSession,
} from "@/lib/security/session";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const session = resolveWorkspaceSession(req.headers);
  const workspaceCookie = buildWorkspaceCookieHeader(session, req.headers);
  const res = NextResponse.json(
    {
      gateEnabled: isInviteGateEnabled(),
      authenticated: isRequestAuthenticated(req.headers),
      features: {
        websiteCapture: isWebsiteCaptureSupported(),
      },
    },
    { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } },
  );
  if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
  return res;
}

export async function POST(req: Request) {
  const ip = getClientIp(req.headers);
  const limit = await checkRateLimit(`auth:${ip}`, 60, 10 * 60 * 1000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: `尝试次数过多，请 ${limit.retryAfterSec} 秒后再试。` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  const body = (await req.json().catch(() => ({}))) as {
    action?: "login" | "logout";
    code?: string;
  };

  if (body.action === "logout") {
    const res = NextResponse.json(
      { authenticated: false },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    res.headers.append("Set-Cookie", buildClearAuthCookieHeader(req.headers));
    return res;
  }

  if (!isInviteGateEnabled()) {
    return NextResponse.json(
      { authenticated: true, gateEnabled: false },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const matched = verifyInviteCode(body.code ?? "");
  if (!matched) {
    return NextResponse.json(
      { error: "邀请码无效，请检查后重试。" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const session = resolveWorkspaceSession(req.headers);
  const workspaceCookie = buildWorkspaceCookieHeader(session, req.headers);
  const res = NextResponse.json(
    { authenticated: true, gateEnabled: true },
    { headers: { "Cache-Control": "private, no-store" } },
  );
  res.headers.append("Set-Cookie", buildAuthCookieHeader(matched, req.headers));
  if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
  return res;
}
