import { NextResponse } from "next/server";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import { createSampleDatabase } from "@/lib/sample-profile";
import { guardApiRequest } from "@/lib/security/access";
import { deleteStore, updateStore, writeStore, type OfferStage } from "@/lib/storage/db";
import { storeResponse } from "@/lib/storage/store-http";
import type { StoreMutationPatch } from "@/lib/store-mutations";
import { recordTelemetryEvent } from "@/lib/telemetry/events";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const guard = await guardApiRequest(request, { rateLimit: "store" });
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
  const guard = await guardApiRequest(req, { rateLimit: "store" });
  if (!guard.ok) return guard.response;

  const body = (await req.json()) as
    | { action: "update_profile_basic"; targetRoles?: string[] }
    | { action: "set_avatar"; avatarUrl: string | null }
    | { action: "update_offer"; id: string; stage?: OfferStage; notes?: string }
    | {
        action: "reorder_offers";
        stage: OfferStage;
        orderedIds: string[];
        movedOfferId?: string;
      }
    | { action: "delete_offer"; id: string }
    | { action: "delete_generated_resume"; id: string }
    | { action: "import_offer_to_resume"; offerId: string }
    | { action: "save_resume_markdown"; id: string; markdown: string }
    | { action: "save_preference"; preference: string }
    | { action: "remove_preference"; preference: string }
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

  if (body.action === "reorder_offers") {
    const orderedIds = Array.isArray(body.orderedIds) ? body.orderedIds : [];
    const db = await updateStore(wid, (draft) => {
      if (body.movedOfferId) {
        const moved = draft.offers.find((o) => o.id === body.movedOfferId);
        if (moved) {
          moved.stage = body.stage;
          moved.updatedAt = now;
        }
      }
      const rankMap = new Map(orderedIds.map((id, idx) => [id, idx]));
      for (const offer of draft.offers) {
        const rank = rankMap.get(offer.id);
        if (rank !== undefined) {
          offer.sortOrder = rank;
        }
      }
    });
    return await storeResponse({
      workspaceId: wid,
      session: guard.session,
      request: req,
      db,
    });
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

  if (body.action === "import_offer_to_resume") {
    let importedId = "";
    const db = await updateStore(wid, (draft) => {
      const offer = draft.offers.find((o) => o.id === body.offerId);
      if (!offer || !offer.tailoredResume.markdown) return;
      const targetRole = `${offer.company} · ${offer.role}`;
      const existingIdx = draft.generatedResumes.findIndex((r) => r.id === `from-offer-${offer.id}`);
      const resumeId = `from-offer-${offer.id}`;
      importedId = resumeId;
      const record = {
        id: resumeId,
        sourceOfferId: offer.id,
        syncedProfileAt: offer.syncedProfileAt ?? draft.profile.updatedAt,
        targetRole,
        targetJd: offer.jdHighlights.join("\n"),
        style: "offerhunter" as const,
        visualBrief: offer.aestheticDna.liveInspected
          ? `${offer.company} 官网风格（${offer.aestheticDna.vibe}）`
          : undefined,
        designNote: offer.aestheticDna.liveInspected
          ? `与「${offer.company}」双向同步：此处修改将自动回写到投递页`
          : `已与「${offer.company}」双向关联：修改将自动同步到投递页`,
        highlight: offer.tailoredResume.highlight || offer.role,
        html:
          offer.tailoredResume.html ||
          buildResumeDocumentHtml(offer.tailoredResume.markdown, {
            title: `${targetRole} - 定制简历`,
            avatarUrl: draft.profile.avatarUrl,
          }),
        markdown: offer.tailoredResume.markdown,
        latex: "",
        evidence: offer.evidence,
        createdAt: now,
      };
      if (existingIdx >= 0) {
        draft.generatedResumes[existingIdx] = record;
      } else {
        draft.generatedResumes.unshift(record);
      }
      draft.generatedResumes = draft.generatedResumes.slice(0, 12);
    });
    if (!importedId) {
      return NextResponse.json({ error: "该岗位尚未生成定制简历。" }, { status: 400 });
    }
    const res = NextResponse.json(
      { store: db, resumeId: importedId },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    if (guard.workspaceCookie) res.headers.append("Set-Cookie", guard.workspaceCookie);
    return res;
  }

  if (body.action === "save_resume_markdown") {
    const nextMd = String(body.markdown ?? "").trim();
    if (!nextMd) {
      return NextResponse.json({ error: "简历正文不能为空。" }, { status: 400 });
    }
    const db = await updateStore(wid, (draft) => {
      const rec = draft.generatedResumes.find((r) => r.id === body.id);
      if (!rec) return;
      rec.markdown = nextMd;
      rec.html = buildResumeDocumentHtml(nextMd, {
        title: `${rec.targetRole} - 定制简历`,
        avatarUrl: draft.profile.avatarUrl,
        customCss: rec.customCss,
      });
      // Bidirectional live sync back to linked offer in 投递
      if (rec.sourceOfferId) {
        const linkedOffer = draft.offers.find((o) => o.id === rec.sourceOfferId);
        if (linkedOffer) {
          linkedOffer.tailoredResume.markdown = nextMd;
          linkedOffer.tailoredResume.html = rec.html;
          linkedOffer.updatedAt = now;
        }
      }
    });
    return await storeResponse({
      workspaceId: wid,
      session: guard.session,
      request: req,
      db,
    });
  }

  if (body.action === "save_preference") {
    const pref = String(body.preference ?? "").trim().slice(0, 120);
    if (!pref) {
      return NextResponse.json({ error: "偏好内容不能为空。" }, { status: 400 });
    }
    const db = await updateStore(wid, (draft) => {
      const prev = (draft.profile.preferences ?? []).filter((p) => p !== pref);
      draft.profile.preferences = [...prev, pref].slice(-12);
    });
    return await storeResponse({
      workspaceId: wid,
      session: guard.session,
      request: req,
      db,
    });
  }

  if (body.action === "remove_preference") {
    const pref = String(body.preference ?? "").trim();
    const db = await updateStore(wid, (draft) => {
      draft.profile.preferences = (draft.profile.preferences ?? []).filter((p) => p !== pref);
    });
    return await storeResponse({
      workspaceId: wid,
      session: guard.session,
      request: req,
      db,
    });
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
