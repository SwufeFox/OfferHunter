"use client";

export interface PreExtractedMaterialPayload {
  name: string;
  format: "pdf" | "docx";
  sizeBytes: number;
  text: string;
}

export interface PreparedMaterialsUpload {
  formData: FormData;
  hasItems: boolean;
  clientErrors: string[];
}

function getFileExtension(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? "";
}

async function extractPdfTextInBrowser(file: File): Promise<string> {
  if (typeof window === "undefined") {
    throw new Error("PDF 解析仅在浏览器端执行");
  }
  const buf = await file.arrayBuffer();
  const { extractText } = await import("unpdf");
  const result = await extractText(new Uint8Array(buf), { mergePages: true });
  return (Array.isArray(result.text) ? result.text.join("\n") : String(result.text ?? "")).trim();
}

async function extractDocxTextInBrowser(file: File): Promise<string> {
  if (typeof window === "undefined") {
    throw new Error("DOCX 解析仅在浏览器端执行");
  }
  const buf = await file.arrayBuffer();
  const mammothModule = await import("mammoth");
  const mammoth = mammothModule.default ?? mammothModule;
  const result = await mammoth.extractRawText({ arrayBuffer: buf });
  return String(result.value ?? "").trim();
}

/**
 * Extracts PDF and DOCX text locally in the browser (lazy-loaded chunks) so
 * Cloudflare Workers never need to bundle pdfjs/mammoth or burn edge CPU time.
 * Images and plain-text formats are still uploaded directly in `files`.
 */
export async function buildMaterialsFormData(
  fileList: FileList | File[],
): Promise<PreparedMaterialsUpload> {
  const formData = new FormData();
  const clientErrors: string[] = [];
  let itemCount = 0;

  for (const file of Array.from(fileList)) {
    const ext = getFileExtension(file.name);

    if (ext === "pdf" || file.type === "application/pdf") {
      try {
        const text = await extractPdfTextInBrowser(file);
        if (!text) {
          clientErrors.push(
            `${file.name} 未提取到文字（若是扫描件 PDF，可直接截图后上传图片识别）`,
          );
          continue;
        }
        const payload: PreExtractedMaterialPayload = {
          name: file.name.slice(0, 120),
          format: "pdf",
          sizeBytes: file.size,
          text: text.slice(0, 30_000),
        };
        formData.append("preExtracted", JSON.stringify(payload));
        itemCount += 1;
      } catch (err) {
        clientErrors.push(
          `${file.name}: ${err instanceof Error ? err.message : "浏览器端 PDF 解析失败"}`,
        );
      }
      continue;
    }

    if (
      ext === "docx" ||
      file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    ) {
      try {
        const text = await extractDocxTextInBrowser(file);
        if (!text) {
          clientErrors.push(`${file.name} 未提取到可读文字`);
          continue;
        }
        const payload: PreExtractedMaterialPayload = {
          name: file.name.slice(0, 120),
          format: "docx",
          sizeBytes: file.size,
          text: text.slice(0, 30_000),
        };
        formData.append("preExtracted", JSON.stringify(payload));
        itemCount += 1;
      } catch (err) {
        clientErrors.push(
          `${file.name}: ${err instanceof Error ? err.message : "浏览器端 DOCX 解析失败"}`,
        );
      }
      continue;
    }

    formData.append("files", file);
    itemCount += 1;
  }

  return {
    formData,
    hasItems: itemCount > 0,
    clientErrors,
  };
}
