import { NextResponse } from "next/server";
import { createSampleDatabase } from "@/lib/sample-profile";
import { guardApiRequest } from "@/lib/security/access";
import { deleteStore, updateStore, writeStore, type OfferStage } from "@/lib/storage/db";
import { storeResponse } from "@/lib/storage/store-http";
import type { StoreMutationPatch } from "@/lib/store-mutations";
import { recordTelemetryEvent } from "@/lib/telemetry/events";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const guard = guardApiRequest(request, { rateLimit: "store" });
  if (!guard.ok) return guard.response;

  try {
    return await storeResponse({
      workspaceId: guard.workspaceId,
      session: guard.session,
      request,
    });
  } catch {
    return NextResponse.json(
      { error: "档案文件读取失败，原文件已保留。" },
      { status: 500, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}

function patchResponse(
  patch: StoreMutationPatch,
  updatedAt: number,
  workspaceCookie: string | null,
) {
  const res = NextResponse.json(
    { patch, updatedAt },
    { headers: { "Cache-Control": "private, no-store" } },
  );
  if (workspaceCookie) res.headers.append("Set-Cookie", workspaceCookie);
  return res;
}

export async function POST(req: Request) {
  const guard = guardApiRequest(req, { rateLimit: "store" });
  if (!guard.ok) return guard.response;

  const body = (await req.json()) as
    | { action: "update_profile_basic"; targetRoles?: string[] }
    | { action: "set_avatar"; avatarUrl: string | null }
    | { action: "update_offer"; id: string; stage?: OfferStage; notes?: string }
    | { action: "delete_offer"; id: string }
    | { action: "delete_generated_resume"; id: string }
    | { action: "clear_dialog" }
    | { action: "load_sample" }
    | { action: "reset_all" };

  const now = Date.now();
  const wid = guard.workspaceId;

  if (body.action === "load_sample") {
    const sample = createSampleDatabase();
    await writeStore(wid, sample);
    await recordTelemetryEvent({ workspaceId: wid, event: "sample_loaded" });
    return await storeResponse({
      workspaceId: wid,
      session: guard.session,
      request: req,
    });
  }

  if (body.action === "reset_all") {
    const empty = await deleteStore(wid);
    await recordTelemetryEvent({ workspaceId: wid, event: "data_cleared" });
    return await storeResponse({
      workspaceId: wid,
      session: guard.session,
      request: req,
      db: empty,
    });
  }

  if (body.action === "set_avatar") {
    const nextAvatar =
      typeof body.avatarUrl === "string" && body.avatarUrl.startsWith("data:image/")
        ? body.avatarUrl
        : undefined;
    const db = await updateStore(wid, (draft) => {
      draft.profile.avatarUrl = nextAvatar;
    });
    return await storeResponse({
      workspaceId: wid,
      session: guard.session,
      request: req,
      db,
    });
  }

  if (body.action === "update_profile_basic") {
    const db = await updateStore(wid, (draft) => {
      if (body.targetRoles !== undefined) draft.profile.targetRoles = body.targetRoles;
    });
    return patchResponse(
      { action: "profile", profile: db.profile },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "update_offer") {
    const db = await updateStore(wid, (draft) => {
      const target = draft.offers.find((o) => o.id === body.id);
      if (target) {
        if (body.stage) target.stage = body.stage;
        if (body.notes !== undefined) target.notes = body.notes;
        target.updatedAt = now;
      }
    });
    return patchResponse(
      {
        action: "update_offer",
        id: body.id,
        ...(body.stage !== undefined ? { stage: body.stage } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        updatedAt: now,
      },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "delete_offer") {
    const db = await updateStore(wid, (draft) => {
      draft.offers = draft.offers.filter((o) => o.id !== body.id);
    });
    return patchResponse(
      { action: "delete_offer", id: body.id },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "delete_generated_resume") {
    const db = await updateStore(wid, (draft) => {
      draft.generatedResumes = draft.generatedResumes.filter((r) => r.id !== body.id);
    });
    return patchResponse(
      { action: "delete_generated_resume", id: body.id },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "clear_dialog") {
    const db = await updateStore(wid, (draft) => {
      draft.dialog = [];
    });
    return patchResponse(
      { action: "clear_dialog" },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
  }

  return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
}
