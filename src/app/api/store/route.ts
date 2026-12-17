import { NextResponse } from "next/server";
import { updateStore, type OfferStage } from "@/lib/storage/db";
import { storeResponse } from "@/lib/storage/store-http";
import type { StoreMutationPatch } from "@/lib/store-mutations";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    return await storeResponse({ request, edgeCache: true });
  } catch {
    return NextResponse.json(
      { error: "档案文件读取失败，原文件已保留。" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

function patchResponse(patch: StoreMutationPatch, updatedAt: number) {
  return NextResponse.json({ patch, updatedAt }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(req: Request) {
  const body = (await req.json()) as
    | { action: "update_profile_basic"; githubHandle?: string; targetRoles?: string[] }
    | { action: "update_offer"; id: string; stage?: OfferStage; notes?: string }
    | { action: "delete_offer"; id: string }
    | { action: "delete_generated_resume"; id: string }
    | { action: "clear_dialog" };

  const now = Date.now();

  if (body.action === "update_profile_basic") {
    const db = await updateStore((draft) => {
      if (body.githubHandle !== undefined) draft.profile.githubHandle = body.githubHandle.trim();
      if (body.targetRoles !== undefined) draft.profile.targetRoles = body.targetRoles;
    });
    return patchResponse({ action: "profile", profile: db.profile }, db.profile.updatedAt);
  }

  if (body.action === "update_offer") {
    const db = await updateStore((draft) => {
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
    );
  }

  if (body.action === "delete_offer") {
    const db = await updateStore((draft) => {
      draft.offers = draft.offers.filter((o) => o.id !== body.id);
    });
    return patchResponse({ action: "delete_offer", id: body.id }, db.profile.updatedAt);
  }

  if (body.action === "delete_generated_resume") {
    const db = await updateStore((draft) => {
      draft.generatedResumes = draft.generatedResumes.filter((r) => r.id !== body.id);
    });
    return patchResponse({ action: "delete_generated_resume", id: body.id }, db.profile.updatedAt);
  }

  if (body.action === "clear_dialog") {
    const db = await updateStore((draft) => {
      draft.dialog = [];
    });
    return patchResponse({ action: "clear_dialog" }, db.profile.updatedAt);
  }

  return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
}
