import { guardApiRequest, isWebsiteCaptureSupported } from "@/lib/security/access";
import { projectClientOffer, readStore, updateStore } from "@/lib/storage/db";
import { patchResponse } from "@/lib/storage/store-http";
import { recordTelemetryEvent } from "@/lib/telemetry/events";
import { inspectEmployerWebsiteWithCss } from "@/lib/tools/employer-vision";
import { applyCustomCssToOfferHtml, restyleResumeHtml } from "@/lib/templates/offerhunter-renderer";

export const runtime = "nodejs";
export const maxDuration = 90;

export async function POST(req: Request) {
  const guard = await guardApiRequest(req, { rateLimit: "ai" });
  if (!guard.ok) return guard.response;

  const wid = guard.workspaceId;

  if (!isWebsiteCaptureSupported()) {
    return Response.json(
      { error: "当前云端部署暂不支持自动网页截图，简历已保持标准排版。" },
      { status: 501, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const { id, url } = await req.json();
  if (
    typeof id !== "string" ||
    typeof url !== "string" ||
    !URL.canParse(url) ||
    new URL(url).protocol !== "https:"
  ) {
    return Response.json({ error: "请输入公开的 HTTPS 官网地址。" }, { status: 400 });
  }
  const store = await readStore(wid);
  if (!store.offers.some((item) => item.id === id)) {
    return Response.json({ error: "该投递记录已移除。" }, { status: 404 });
  }
  await recordTelemetryEvent({ workspaceId: wid, event: "website_style_attempted" });
  let dna;
  let customCss: string | null = null;
  try {
    const inspected = await inspectEmployerWebsiteWithCss(url, { generateCss: true, signal: req.signal });
    dna = inspected.dna;
    customCss = inspected.customCss;
  } catch (error) {
    const reason =
      error instanceof Error && /^[\u4e00-\u9fa5]/.test(error.message)
        ? error.message
        : "未能读取官网页面，请检查网址或更换公开页面。";
    await recordTelemetryEvent({
      workspaceId: wid,
      event: "website_style_failed",
      meta: { reason },
    });
    return Response.json({ error: reason }, { status: 422 });
  }
  const updated = await updateStore(wid, (draft) => {
    const record = draft.offers.find((item) => item.id === id);
    if (!record) return;
    record.aestheticDna = dna;
    record.tailoredResume.html = customCss
      ? applyCustomCssToOfferHtml(record.tailoredResume.html, customCss)
      : restyleResumeHtml(record.tailoredResume.html, dna);
    record.updatedAt = Date.now();
  });
  await recordTelemetryEvent({
    workspaceId: wid,
    event: "website_style_succeeded",
    meta: { customCss: Boolean(customCss) },
  });
  const updatedOffer = updated.offers.find((item) => item.id === id);
  if (!updatedOffer) {
    return Response.json({ error: "该投递记录已移除。" }, { status: 404 });
  }
  return patchResponse(
    { action: "upsert_offer", offer: projectClientOffer(updatedOffer, { includeBody: true }) },
    updated.profile.updatedAt,
    guard.workspaceCookie,
  );
}
