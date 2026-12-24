import { NextResponse } from "next/server";
import {
  AVATAR_PLACEHOLDER,
  resolveMaterialImageUrl,
  validateRasterAvatarDataUrl,
} from "@/lib/avatar-placeholder";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import { createSampleDatabase } from "@/lib/sample-profile";
import { guardApiRequest } from "@/lib/security/access";
import {
  areMediaValuesEqual,
  buildAvatarMediaUrl,
  deleteStore,
  getStoreMedia,
  getStoreOffer,
  getStoreResume,
  getStoreSnapshot,
  isBlobRef,
  projectClientOffer,
  projectClientProfile,
  projectClientResume,
  readStoreKeys,
  resolveWorkspaceBlob,
  updateStoreScoped,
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

const MAX_STORE_BODY_BYTES = 512 * 1024; // 512 KiB for non-avatar mutations
const MAX_STORE_AVATAR_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB ceiling for set_avatar image data URLs
const MAX_RESUME_MARKDOWN_CHARS = 50_000;
const MAX_OFFER_NOTES_CHARS = 20_000;
const MAX_TARGET_ROLES_COUNT = 20;
const MAX_TARGET_ROLE_CHARS = 80;
const VALID_OFFER_STAGES = new Set<OfferStage>(["saved", "greeted", "applied", "interview", "offer"]);
const VALID_SCOPES = new Set<StoreScope>(["full", "bootstrap", "resumes", "offers"]);

function isValidOfferStage(value: unknown): value is OfferStage {
  return typeof value === "string" && VALID_OFFER_STAGES.has(value as OfferStage);
}

async function readBoundedRequestText(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string; byteLength: number } | { ok: false; status: 413 }> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, status: 413 };
    }
  }

  if (!req.body) {
    const text = await req.text();
    const byteLength = Buffer.byteLength(text, "utf-8");
    if (byteLength > maxBytes) {
      return { ok: false, status: 413 };
    }
    return { ok: true, text, byteLength };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }

  const text = Buffer.concat(chunks, totalBytes).toString("utf-8");
  return { ok: true, text, byteLength: totalBytes };
}

export async function GET(request: Request) {
  const guard = await guardApiRequest(request, { rateLimit: "store" });
  if (!guard.ok) return guard.response;

  try {
    const url = new URL(request.url);
    const media = url.searchParams.get("media")?.trim();
    const id = url.searchParams.get("id")?.trim();

    if (media) {
      if (media === "avatar") {
        const avatarDataUrl = await getStoreMedia(guard.workspaceId, { kind: "avatar" });
        return mediaResponse(avatarDataUrl, {
          request,
          workspaceCookie: guard.workspaceCookie,
        });
      }
      if (media === "material" && id) {
        const materialDataUrl = await getStoreMedia(guard.workspaceId, { kind: "material", id });
        return mediaResponse(materialDataUrl, {
          request,
          workspaceCookie: guard.workspaceCookie,
        });
      }
      if (media === "offer-thumbnail" && id) {
        const thumbnailDataUrl = await getStoreMedia(guard.workspaceId, {
          kind: "offer-thumbnail",
          id,
        });
        return mediaResponse(thumbnailDataUrl, {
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
      const resume = await getStoreResume(guard.workspaceId, resumeId);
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
      const offer = await getStoreOffer(guard.workspaceId, offerId);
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

  const bodyRead = await readBoundedRequestText(req, MAX_STORE_AVATAR_BODY_BYTES);
  if (!bodyRead.ok) {
    return NextResponse.json(
      { error: "请求体过大，请精简内容后重试。" },
      { status: 413 },
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyRead.text);
  } catch {
    return NextResponse.json({ error: "请求体必须为有效的 JSON 格式。" }, { status: 400 });
  }

  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return NextResponse.json({ error: "请求体必须为有效的 JSON 对象。" }, { status: 400 });
  }

  const body = parsedBody as
    | { action: "update_profile_basic"; targetRoles?: unknown }
    | { action: "set_avatar"; avatarUrl?: unknown; materialId?: unknown }
    | { action: "update_offer"; id: string; stage?: unknown; notes?: unknown }
    | {
        action: "reorder_offers";
        stage: unknown;
        orderedIds: unknown;
        movedOfferId?: string;
      }
    | { action: "delete_offer"; id: string }
    | { action: "delete_generated_resume"; id: string }
    | { action: "import_offer_to_resume"; offerId: string }
    | { action: "save_resume_markdown"; id: string; markdown: unknown }
    | { action: "save_preference"; preference: string }
    | { action: "remove_preference"; preference: string }
    | { action: "clear_dialog" }
    | { action: "load_sample" }
    | { action: "reset_all" };

  if (body.action !== "set_avatar" && bodyRead.byteLength > MAX_STORE_BODY_BYTES) {
    return NextResponse.json(
      { error: "请求体过大，单次请求不能超过 512 KB。" },
      { status: 413 },
    );
  }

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
    if (
      body.avatarUrl !== undefined &&
      body.avatarUrl !== null &&
      typeof body.avatarUrl !== "string"
    ) {
      return NextResponse.json({ error: "头像地址格式无效。" }, { status: 400 });
    }
    if (body.materialId !== undefined && typeof body.materialId !== "string") {
      return NextResponse.json({ error: "素材标识格式无效。" }, { status: 400 });
    }
    const hasMaterialId = typeof body.materialId === "string" && body.materialId.trim().length > 0;
    const isClearingAvatar =
      !hasMaterialId &&
      (body.avatarUrl === null || body.avatarUrl === undefined || body.avatarUrl === "");

    if (!hasMaterialId && !isClearingAvatar) {
      const validation = validateRasterAvatarDataUrl(body.avatarUrl as string);
      if (!validation.ok) {
        return NextResponse.json(
          {
            error:
              validation.reason === "too_large"
                ? "头像图片过大，请使用不超过 5 MB 的 PNG、JPEG、WebP 或 GIF 图片。"
                : "头像仅支持 PNG、JPEG、WebP 或 GIF 格式的 Base64 图片。",
          },
          { status: validation.reason === "too_large" ? 413 : 400 },
        );
      }
    }
    class AvatarValidationError extends Error {
      readonly status: 400 | 413;
      constructor(status: 400 | 413, message: string) {
        super(message);
        this.status = status;
      }
    }
    class AvatarRefNeedsValidationError extends Error {
      readonly ref: string;
      constructor(ref: string) {
        super("avatar_ref_needs_validation");
        this.ref = ref;
      }
    }

    const validateMaterialAvatarRef = async (rawRef: string): Promise<void> => {
      const resolvedDataUrl = await resolveWorkspaceBlob(wid, rawRef);
      const validation = validateRasterAvatarDataUrl(resolvedDataUrl);
      if (!validation.ok) {
        throw new AvatarValidationError(
          validation.reason === "too_large" ? 413 : 400,
          validation.reason === "too_large"
            ? "头像图片过大，请使用不超过 5 MB 的 PNG、JPEG、WebP 或 GIF 图片。"
            : "头像仅支持 PNG、JPEG、WebP 或 GIF 格式的 Base64 图片。",
        );
      }
    };

    const validatedMaterialRefs = new Set<string>();
    try {
      const targetMaterialId = typeof body.materialId === "string" ? body.materialId : "";
      if (hasMaterialId) {
        const loaded = await readStoreKeys(wid, {
          branches: ["profile"],
          materialIds: [targetMaterialId],
        });
        const mat = loaded.materials.get(targetMaterialId);
        const rawRef = resolveMaterialImageUrl(mat?.dataUrl, loaded.profile?.avatarUrl);
        if (rawRef) {
          await validateMaterialAvatarRef(rawRef);
          validatedMaterialRefs.add(rawRef);
        }
      }

      let matchedMaterialId: string | undefined;
      let cleared = true;
      let res: Awaited<ReturnType<typeof updateStoreScoped>> | undefined;

      for (let resolveAttempt = 0; resolveAttempt < 3; resolveAttempt++) {
        try {
          res = await updateStoreScoped(
            wid,
            { branches: ["profile"], allMaterials: true },
            (draft) => {
              matchedMaterialId = undefined;
              cleared = true;
              const profile = draft.profile!;
              const prevAvatar = profile.avatarUrl;
              let nextAvatar: string | undefined;

              if (hasMaterialId) {
                const mat = draft.materials.get(targetMaterialId);
                const resolved = resolveMaterialImageUrl(mat?.dataUrl, prevAvatar);
                if (resolved) {
                  if (!validatedMaterialRefs.has(resolved)) {
                    if (isBlobRef(resolved)) {
                      throw new AvatarRefNeedsValidationError(resolved);
                    }
                    const validation = validateRasterAvatarDataUrl(resolved);
                    if (!validation.ok) {
                      throw new AvatarValidationError(
                        validation.reason === "too_large" ? 413 : 400,
                        validation.reason === "too_large"
                          ? "头像图片过大，请使用不超过 5 MB 的 PNG、JPEG、WebP 或 GIF 图片。"
                          : "头像仅支持 PNG、JPEG、WebP 或 GIF 格式的 Base64 图片。",
                      );
                    }
                  }
                  nextAvatar = resolved;
                  matchedMaterialId = mat?.id;
                }
              } else if (typeof body.avatarUrl === "string" && body.avatarUrl.length > 0) {
                nextAvatar = body.avatarUrl;
                for (const m of draft.materials.values()) {
                  if (areMediaValuesEqual(resolveMaterialImageUrl(m.dataUrl, prevAvatar), nextAvatar)) {
                    matchedMaterialId = m.id;
                    break;
                  }
                }
              }

              // Restore any material previously deduplicated against the old profile avatar
              // before switching or clearing profile.avatarUrl.
              if (prevAvatar) {
                for (const m of draft.materials.values()) {
                  if (m.dataUrl === AVATAR_PLACEHOLDER) {
                    m.dataUrl = prevAvatar;
                  }
                }
              }

              profile.avatarUrl = nextAvatar;
              cleared = !nextAvatar;
            },
          );
          break;
        } catch (err) {
          if (err instanceof AvatarRefNeedsValidationError && resolveAttempt < 2) {
            await validateMaterialAvatarRef(err.ref);
            validatedMaterialRefs.add(err.ref);
            continue;
          }
          throw err;
        }
      }

      if (!res) {
        return NextResponse.json({ error: "头像更新冲突，请重试。" }, { status: 409 });
      }
      const clientAvatarUrl = buildAvatarMediaUrl(res.profile?.avatarUrl);
      return patchResponse(
        {
          action: "set_avatar",
          cleared,
          ...(matchedMaterialId ? { materialId: matchedMaterialId } : {}),
          ...(clientAvatarUrl ? { avatarUrl: clientAvatarUrl } : {}),
        },
        res.profileUpdatedAt,
        guard.workspaceCookie,
      );
    } catch (err) {
      if (err instanceof AvatarValidationError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }

  if (body.action === "update_profile_basic") {
    let validatedTargetRoles: string[] | undefined;
    if (body.targetRoles !== undefined) {
      if (!Array.isArray(body.targetRoles)) {
        return NextResponse.json({ error: "目标岗位格式无效，必须为字符串数组。" }, { status: 400 });
      }
      if (body.targetRoles.length > MAX_TARGET_ROLES_COUNT) {
        return NextResponse.json(
          { error: `目标岗位数量不能超过 ${MAX_TARGET_ROLES_COUNT} 个。` },
          { status: 400 },
        );
      }
      const roles: string[] = [];
      for (const role of body.targetRoles) {
        if (typeof role !== "string") {
          return NextResponse.json({ error: "目标岗位条目必须为字符串。" }, { status: 400 });
        }
        if (role.length > MAX_TARGET_ROLE_CHARS) {
          return NextResponse.json(
            { error: `单个目标岗位名称不能超过 ${MAX_TARGET_ROLE_CHARS} 个字符。` },
            { status: 400 },
          );
        }
        roles.push(role);
      }
      validatedTargetRoles = roles;
    }

    const res = await updateStoreScoped(wid, { branches: ["profile"] }, (draft) => {
      if (validatedTargetRoles !== undefined && draft.profile) {
        draft.profile.targetRoles = validatedTargetRoles;
      }
    });
    return patchResponse(
      { action: "profile", profile: projectClientProfile(res.profile!) },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "update_offer") {
    let validatedStage: OfferStage | undefined;
    if (body.stage !== undefined) {
      if (!isValidOfferStage(body.stage)) {
        return NextResponse.json({ error: "无效的投递阶段。" }, { status: 400 });
      }
      validatedStage = body.stage;
    }

    let validatedNotes: string | undefined;
    if (body.notes !== undefined) {
      if (typeof body.notes !== "string") {
        return NextResponse.json({ error: "备注格式无效，必须为字符串。" }, { status: 400 });
      }
      if (body.notes.length > MAX_OFFER_NOTES_CHARS) {
        return NextResponse.json(
          { error: `备注长度不能超过 ${MAX_OFFER_NOTES_CHARS} 个字符。` },
          { status: 400 },
        );
      }
      validatedNotes = body.notes;
    }

    const offerId = typeof body.id === "string" ? body.id : "";
    const res = await updateStoreScoped(
      wid,
      offerId ? { offerIds: [offerId] } : {},
      (draft) => {
        const target = draft.offers.get(offerId);
        if (target) {
          if (validatedStage !== undefined) target.stage = validatedStage;
          if (validatedNotes !== undefined) target.notes = validatedNotes;
          target.updatedAt = now;
        }
      },
    );
    return patchResponse(
      {
        action: "update_offer",
        id: body.id,
        ...(validatedStage !== undefined ? { stage: validatedStage } : {}),
        ...(validatedNotes !== undefined ? { notes: validatedNotes } : {}),
        updatedAt: now,
      },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "reorder_offers") {
    if (!isValidOfferStage(body.stage)) {
      return NextResponse.json({ error: "无效的投递阶段。" }, { status: 400 });
    }
    const validatedStage = body.stage;
    if (
      body.orderedIds !== undefined &&
      (!Array.isArray(body.orderedIds) || body.orderedIds.some((id) => typeof id !== "string"))
    ) {
      return NextResponse.json({ error: "排序列表格式无效，必须为字符串数组。" }, { status: 400 });
    }
    const orderedIds = Array.isArray(body.orderedIds) ? (body.orderedIds as string[]) : [];
    const targetOfferIds = body.movedOfferId ? [...orderedIds, body.movedOfferId] : orderedIds;
    const res = await updateStoreScoped(wid, { offerIds: targetOfferIds }, (draft) => {
      if (body.movedOfferId) {
        const moved = draft.offers.get(body.movedOfferId);
        if (moved) {
          moved.stage = validatedStage;
          moved.updatedAt = now;
        }
      }
      const rankMap = new Map(orderedIds.map((id, idx) => [id, idx]));
      for (const [id, offer] of draft.offers) {
        const rank = rankMap.get(id);
        if (rank !== undefined) {
          offer.sortOrder = rank;
        }
      }
    });
    return patchResponse(
      {
        action: "reorder_offers",
        stage: validatedStage,
        orderedIds,
        ...(body.movedOfferId ? { movedOfferId: body.movedOfferId, movedUpdatedAt: now } : {}),
      },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "delete_offer") {
    const res = await updateStoreScoped(wid, {}, (draft) => {
      draft.offerOrder = draft.offerOrder.filter((id) => id !== body.id);
      if (body.id) draft.offers.delete(body.id);
    });
    return patchResponse(
      { action: "delete_offer", id: body.id },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "delete_generated_resume") {
    const res = await updateStoreScoped(wid, {}, (draft) => {
      draft.resumeOrder = draft.resumeOrder.filter((id) => id !== body.id);
      if (body.id) draft.generatedResumes.delete(body.id);
    });
    return patchResponse(
      { action: "delete_generated_resume", id: body.id },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "import_offer_to_resume") {
    const targetOfferId = typeof body.offerId === "string" ? body.offerId : "";
    let importedId = "";
    const res = await updateStoreScoped(
      wid,
      {
        branches: ["profile"],
        ...(targetOfferId ? { offerIds: [targetOfferId] } : {}),
      },
      (draft) => {
        const offer = draft.offers.get(targetOfferId);
        if (!offer || !offer.tailoredResume.markdown) return;
        const targetRole = `${offer.company} · ${offer.role}`;
        const resumeId = `from-offer-${offer.id}`;
        const existingIdx = draft.resumeOrder.indexOf(resumeId);
        importedId = resumeId;
        const record: GeneratedResumeRecord = {
          id: resumeId,
          sourceOfferId: offer.id,
          syncedProfileAt: offer.syncedProfileAt ?? draft.profile!.updatedAt,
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
              avatarUrl: draft.profile?.avatarUrl,
            }),
          markdown: offer.tailoredResume.markdown,
          latex: "",
          evidence: offer.evidence,
          createdAt: now,
        };
        draft.generatedResumes.set(resumeId, record);
        if (existingIdx < 0) {
          draft.resumeOrder.unshift(resumeId);
        }
        draft.resumeOrder = draft.resumeOrder.slice(0, 12);
      },
    );
    const importedRecord = importedId ? res.generatedResumes.get(importedId) : undefined;
    if (!importedId || !importedRecord) {
      return NextResponse.json({ error: "该岗位尚未生成定制简历。" }, { status: 400 });
    }
    return patchResponse(
      {
        action: "upsert_generated_resume",
        resume: projectClientResume(importedRecord),
        maxResumes: 12,
      },
      res.profileUpdatedAt,
      guard.workspaceCookie,
      { resumeId: importedId },
    );
  }

  if (body.action === "save_resume_markdown") {
    if (typeof body.markdown !== "string") {
      return NextResponse.json({ error: "简历正文格式无效，必须为字符串。" }, { status: 400 });
    }
    const nextMd = body.markdown.trim();
    if (!nextMd) {
      return NextResponse.json({ error: "简历正文不能为空。" }, { status: 400 });
    }
    if (nextMd.length > MAX_RESUME_MARKDOWN_CHARS) {
      return NextResponse.json(
        { error: `简历正文长度不能超过 ${MAX_RESUME_MARKDOWN_CHARS} 个字符。` },
        { status: 400 },
      );
    }
    const resumeId = typeof body.id === "string" ? body.id : "";
    const res = await updateStoreScoped(
      wid,
      {
        branches: ["profile"],
        ...(resumeId ? { resumeIds: [resumeId] } : {}),
      },
      (draft) => {
        const rec = draft.generatedResumes.get(resumeId);
        if (!rec) return;
        rec.markdown = nextMd;
        rec.html = buildResumeDocumentHtml(nextMd, {
          title: `${rec.targetRole} - 定制简历`,
          avatarUrl: draft.profile?.avatarUrl,
          customCss: rec.customCss,
        });
        // Bidirectional live sync back to linked offer in 投递
        if (rec.sourceOfferId) {
          const linkedOffer = draft.offers.get(rec.sourceOfferId);
          if (linkedOffer) {
            linkedOffer.tailoredResume.markdown = nextMd;
            linkedOffer.tailoredResume.html = rec.html;
            linkedOffer.updatedAt = now;
          }
        }
      },
      {
        resolveExtraScope: (loaded) => {
          const sourceOfferId = loaded.generatedResumes.get(resumeId)?.sourceOfferId;
          return sourceOfferId ? { offerIds: [sourceOfferId] } : null;
        },
      },
    );
    const saved = res.generatedResumes.get(resumeId);
    return patchResponse(
      {
        action: "save_resume_markdown",
        id: body.id,
        markdown: saved?.markdown ?? nextMd,
        html: saved?.html ?? "",
        ...(saved?.sourceOfferId ? { sourceOfferId: saved.sourceOfferId, offerUpdatedAt: now } : {}),
      },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "save_preference") {
    const pref = String(body.preference ?? "").trim().slice(0, 120);
    if (!pref) {
      return NextResponse.json({ error: "偏好内容不能为空。" }, { status: 400 });
    }
    const res = await updateStoreScoped(wid, { branches: ["profile"] }, (draft) => {
      const prev = (draft.profile!.preferences ?? []).filter((p) => p !== pref);
      draft.profile!.preferences = [...prev, pref].slice(-12);
    });
    return patchResponse(
      { action: "set_preferences", preferences: res.profile?.preferences ?? [] },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "remove_preference") {
    const pref = String(body.preference ?? "").trim();
    const res = await updateStoreScoped(wid, { branches: ["profile"] }, (draft) => {
      draft.profile!.preferences = (draft.profile!.preferences ?? []).filter((p) => p !== pref);
    });
    return patchResponse(
      { action: "set_preferences", preferences: res.profile?.preferences ?? [] },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  if (body.action === "clear_dialog") {
    const res = await updateStoreScoped(wid, { branches: ["dialog"] }, (draft) => {
      draft.dialog = [];
    });
    return patchResponse(
      { action: "clear_dialog" },
      res.profileUpdatedAt,
      guard.workspaceCookie,
    );
  }

  return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
}
