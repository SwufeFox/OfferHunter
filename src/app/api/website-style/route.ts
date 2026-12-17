import { readStore, updateStore } from "@/lib/storage/db";
import { storeResponse } from "@/lib/storage/store-http";
import { inspectEmployerWebsite } from "@/lib/tools/employer-vision";
import { restyleResumeHtml } from "@/lib/templates/offerhunter-renderer";

export const runtime = "nodejs";
export const maxDuration = 90;

export async function POST(req: Request) {
  const { id, url } = await req.json();
  if (
    typeof id !== "string" ||
    typeof url !== "string" ||
    !URL.canParse(url) ||
    new URL(url).protocol !== "https:"
  ) {
    return Response.json({ error: "请输入公开的 HTTPS 官网地址。" }, { status: 400 });
  }
  const store = await readStore();
  if (!store.offers.some((item) => item.id === id)) {
    return Response.json({ error: "该投递记录已移除。" }, { status: 404 });
  }
  let dna;
  try {
    dna = await inspectEmployerWebsite(url);
  } catch (error) {
    const reason =
      error instanceof Error && /^[\u4e00-\u9fa5]/.test(error.message)
        ? error.message
        : "未能读取官网截图，请检查网址或更换公开页面。";
    return Response.json({ error: reason }, { status: 422 });
  }
  const updated = await updateStore((draft) => {
    const record = draft.offers.find((item) => item.id === id);
    if (!record) return;
    record.aestheticDna = dna;
    record.tailoredResume.html = restyleResumeHtml(record.tailoredResume.html, dna);
    record.updatedAt = Date.now();
  });
  return storeResponse({ db: updated });
}
