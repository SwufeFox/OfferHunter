import { NextResponse } from "next/server";
import mammoth from "mammoth";
import { extractText } from "unpdf";
import { updateStore, type MaterialFormat, type MaterialItem } from "@/lib/storage/db";
import { storeResponse } from "@/lib/storage/store-http";

export const runtime = "nodejs";

function detectFormat(filename: string): MaterialFormat {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  if (ext === "md" || ext === "markdown") return "md";
  if (ext === "tex") return "tex";
  if (ext === "html" || ext === "htm") return "html";
  return "txt";
}

async function parseFileContent(file: File, format: MaterialFormat): Promise<string> {
  const buf = await file.arrayBuffer();

  if (format === "pdf") {
    const result = await extractText(new Uint8Array(buf), { mergePages: true });
    return (Array.isArray(result.text) ? result.text.join("\n") : String(result.text ?? "")).trim();
  }

  if (format === "docx") {
    const result = await mammoth.extractRawText({ buffer: Buffer.from(buf) });
    return (result.value ?? "").trim();
  }

  const text = new TextDecoder("utf-8").decode(buf);
  if (format === "html") {
    return text
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return text.trim();
}

export async function POST(req: Request) {
  const contentType = req.headers.get("content-type") ?? "";
  const now = Date.now();

  // Case 1: Scattered note / JSON payload
  if (contentType.includes("application/json")) {
    const body = (await req.json()) as {
      action?: "add_note" | "toggle" | "delete";
      id?: string;
      name?: string;
      text?: string;
      enabled?: boolean;
    };

    if (body.action === "toggle" && body.id) {
      const db = await updateStore((draft) => {
        const item = draft.materials.find((m) => m.id === body.id);
        if (item) item.enabled = body.enabled ?? !item.enabled;
      });
      return storeResponse({ db });
    }

    if (body.action === "delete" && body.id) {
      const db = await updateStore((draft) => {
        draft.materials = draft.materials.filter((m) => m.id !== body.id);
      });
      return storeResponse({ db });
    }

    const text = (body.text ?? "").trim();
    if (!text) {
      return NextResponse.json({ error: "内容不能为空" }, { status: 400 });
    }
    const name = (body.name ?? "").trim() || `零散素材 ${new Date(now).toLocaleTimeString("zh-CN")}`;
    const item: MaterialItem = {
      id: `mat-${now}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      format: "note",
      sizeBytes: Buffer.byteLength(text, "utf-8"),
      extractedText: text,
      enabled: true,
      addedAt: now,
    };

    const db = await updateStore((draft) => {
      draft.materials.unshift(item);
    });
    return storeResponse({ db });
  }

  // Case 2: Multi-file upload (PDF, DOCX, MD, TXT, TEX, HTML)
  const formData = await req.formData();
  const files = formData.getAll("files").filter((f): f is File => f instanceof File);
  if (files.length === 0) {
    return NextResponse.json({ error: "请选择至少一个文件" }, { status: 400 });
  }

  const parsedItems: MaterialItem[] = [];
  const errors: string[] = [];

  for (const file of files) {
    const format = detectFormat(file.name);
    try {
      const extractedText = await parseFileContent(file, format);
      if (!extractedText) {
        errors.push(`${file.name} 未提取到文字（可能是纯图片扫描件）`);
        continue;
      }
      parsedItems.push({
        id: `mat-${now}-${Math.random().toString(36).slice(2, 6)}`,
        name: file.name,
        format,
        sizeBytes: file.size,
        extractedText: extractedText.slice(0, 30_000),
        enabled: true,
        addedAt: now,
      });
    } catch (err) {
      errors.push(`${file.name}: ${err instanceof Error ? err.message : "解析失败"}`);
    }
  }

  if (parsedItems.length === 0) {
    return NextResponse.json({ error: errors.join("；") || "文件解析失败" }, { status: 400 });
  }

  const db = await updateStore((draft) => {
    draft.materials = [...parsedItems, ...draft.materials];
  });

  return NextResponse.json({ ...db, warnings: errors });
}
