import { NextResponse } from "next/server";
import { AVATAR_PLACEHOLDER, resolveMaterialImageUrl } from "@/lib/avatar-placeholder";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import { createSampleDatabase } from "@/lib/sample-profile";
import { guardApiRequest } from "@/lib/security/access";
import {
  buildAvatarMediaUrl,
  deleteStore,
  getStoreSnapshot,
  projectClientOffer,
  projectClientProfile,
  projectClientResume,
  updateStore,
  writeStore,
  type GeneratedResumeRecord,
  type OfferStage,
  type StoreScope,
} from "@/lib/storage/db";
import {
  jsonEtagResponse,
  mediaResponse,
  patchResponse,
  storeResponse,
} from "@/lib/storage/store-http";
import { recordTelemetryEvent } from "@/lib/telemetry/events";

export const runtime = "nodejs";

const VALID_SCOPES = new Set<StoreScope>(["full", "bootstrap", "resumes", "offers"]);

export async function GET(request: Request) {
  const guard = await guardApiRequest(request, { rateLimit: "store" });
  if (!guard.ok) return guard.response;

  try {
    const url = new URL(request.url);
    const media = url.searchParams.get("media")?.trim();
    const id = url.searchParams.get("id")?.trim();

    if (media) {
      const snapshot = await getStoreSnapshot(guard.workspaceId);
      if (media === "avatar") {
        return mediaResponse(snapshot.db.profile.avatarUrl, {
          request,
          workspaceCookie: guard.workspaceCookie,
        });
      }
      if (media === "material" && id) {
        const material = snapshot.db.materials.find((m) => m.id === id);
        const resolved = resolveMaterialImageUrl(material?.dataUrl, snapshot.db.profile.avatarUrl);
        return mediaResponse(resolved, {
          request,
          workspaceCookie: guard.workspaceCookie,
        });
      }
      if (media === "offer-thumbnail" && id) {
        const offer = snapshot.db.offers.find((o) => o.id === id);
        return mediaResponse(offer?.aestheticDna.website?.thumbnail, {
          request,
          workspaceCookie: guard.workspaceCookie,
        });
      }
      return NextResponse.json(
        { error: "未找到对应的媒体资源。" },
        { status: 404, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } },
      );
    }

    const resumeId = url.searchParams.get("resumeId")?.trim();
    const field = url.searchParams.get("field")?.trim();

    if (resumeId) {
      const snapshot = await getStoreSnapshot(guard.workspaceId);
      const resume = snapshot.db.generatedResumes.find((r) => r.id === resumeId);
      if (!resume) {
        return NextResponse.json(
          { error: "未找到对应的简历版本。" },
          { status: 404, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } },
        );
      }
      if (field === "latex") {
        return jsonEtagResponse(
          { id: resume.id, latex: resume.latex ?? "" },
          { request, workspaceCookie: guard.workspaceCookie },
        );
      }
      return jsonEtagResponse(
        { resume: projectClientResume(resume, { includeBody: true }) },
        { request, workspaceCookie: guard.workspaceCookie },
      );
    }

    const offerId = url.searchParams.get("offerId")?.trim();
    if (offerId) {
      const snapshot = await getStoreSnapshot(guard.workspaceId);
      const offer = snapshot.db.offers.find((o) => o.id === offerId);
      if (!offer) {
        return NextResponse.json(
          { error: "未找到对应的岗位记录。" },
          { status: 404, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } },
        );
      }
      return jsonEtagResponse(
        { offer: projectClientOffer(offer, { includeBody: true }) },
        { request, workspaceCookie: guard.workspaceCookie },
      );
    }

    const rawScope = url.searchParams.get("scope")?.trim();
    if (rawScope && !VALID_SCOPES.has(rawScope as StoreScope)) {
      return NextResponse.json(
        { error: "不支持的数据视图范围。" },
        { status: 400, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } },
      );
    }
    const scope = (rawScope as StoreScope | undefined) ?? "full";
    const selectedId = url.searchParams.get("selectedId")?.trim() || undefined;

    return await storeResponse({
      workspaceId: guard.workspaceId,
      session: guard.session,
      request,
      scope,
      selectedId,
    });
  } catch {
    return NextResponse.json(
      { error: "档案文件读取失败，原文件已保留。" },
      { status: 500, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } },
    );
  }
}

export async function POST(req: Request) {
  const guard = await guardApiRequest(req, { rateLimit: "store" });
  if (!guard.ok) return guard.response;

  const body = (await req.json()) as
    | { action: "update_profile_basic"; targetRoles?: string[] }
    | { action: "set_avatar"; avatarUrl?: string | null; materialId?: string }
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
    let matchedMaterialId: string | undefined;
    let cleared = true;
    const db = await updateStore(wid, (draft) => {
      const prevAvatar = draft.profile.avatarUrl;
      let nextAvatar: string | undefined;

      if (typeof body.materialId === "string" && body.materialId.trim()) {
        const mat = draft.materials.find((m) => m.id === body.materialId);
        const resolved = resolveMaterialImageUrl(mat?.dataUrl, prevAvatar);
        if (resolved && resolved.startsWith("data:image/")) {
          nextAvatar = resolved;
          matchedMaterialId = mat?.id;
        }
      } else if (typeof body.avatarUrl === "string" && body.avatarUrl.startsWith("data:image/")) {
        nextAvatar = body.avatarUrl;
        const matched = draft.materials.find(
          (m) => resolveMaterialImageUrl(m.dataUrl, prevAvatar) === nextAvatar,
        );
        if (matched) matchedMaterialId = matched.id;
      }

      // Restore any material previously deduplicated against the old profile avatar
      // before switching or clearing profile.avatarUrl.
      if (prevAvatar) {
        for (const m of draft.materials) {
          if (m.dataUrl === AVATAR_PLACEHOLDER) {
            m.dataUrl = prevAvatar;
          }
        }
      }

      draft.profile.avatarUrl = nextAvatar;
      cleared = !nextAvatar;
    });
    const clientAvatarUrl = buildAvatarMediaUrl(db.profile.avatarUrl);
    return patchResponse(
      {
        action: "set_avatar",
        cleared,
        ...(matchedMaterialId ? { materialId: matchedMaterialId } : {}),
        ...(clientAvatarUrl ? { avatarUrl: clientAvatarUrl } : {}),
      },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "update_profile_basic") {
    const db = await updateStore(wid, (draft) => {
      if (body.targetRoles !== undefined) draft.profile.targetRoles = body.targetRoles;
    });
    return patchResponse(
      { action: "profile", profile: projectClientProfile(db.profile) },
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
    return patchResponse(
      {
        action: "reorder_offers",
        stage: body.stage,
        orderedIds,
        ...(body.movedOfferId ? { movedOfferId: body.movedOfferId, movedUpdatedAt: now } : {}),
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

  if (body.action === "import_offer_to_resume") {
    let importedId = "";
    const db = await updateStore(wid, (draft) => {
      const offer = draft.offers.find((o) => o.id === body.offerId);
      if (!offer || !offer.tailoredResume.markdown) return;
      const targetRole = `${offer.company} · ${offer.role}`;
      const existingIdx = draft.generatedResumes.findIndex((r) => r.id === `from-offer-${offer.id}`);
      const resumeId = `from-offer-${offer.id}`;
      importedId = resumeId;
      const record: GeneratedResumeRecord = {
        id: resumeId,
        sourceOfferId: offer.id,
        syncedProfileAt: offer.syncedProfileAt ?? draft.profile.updatedAt,
        targetRole,
        targetJd: offer.jdHighlights.join("\n"),
        style: "offerhunter",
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
    const importedRecord = db.generatedResumes.find((r) => r.id === importedId);
    if (!importedId || !importedRecord) {
      return NextResponse.json({ error: "该岗位尚未生成定制简历。" }, { status: 400 });
    }
    return patchResponse(
      {
        action: "upsert_generated_resume",
        resume: projectClientResume(importedRecord),
        maxResumes: 12,
      },
      db.profile.updatedAt,
      guard.workspaceCookie,
      { resumeId: importedId },
    );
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
    const saved = db.generatedResumes.find((r) => r.id === body.id);
    return patchResponse(
      {
        action: "save_resume_markdown",
        id: body.id,
        markdown: saved?.markdown ?? nextMd,
        html: saved?.html ?? "",
        ...(saved?.sourceOfferId ? { sourceOfferId: saved.sourceOfferId, offerUpdatedAt: now } : {}),
      },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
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
    return patchResponse(
      { action: "set_preferences", preferences: db.profile.preferences ?? [] },
      db.profile.updatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "remove_preference") {
    const pref = String(body.preference ?? "").trim();
    const db = await updateStore(wid, (draft) => {
      draft.profile.preferences = (draft.profile.preferences ?? []).filter((p) => p !== pref);
    });
    return patchResponse(
      { action: "set_preferences", preferences: db.profile.preferences ?? [] },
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
