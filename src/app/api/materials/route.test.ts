import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const REPO_ROOT = process.cwd();

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(REPO_ROOT, "src", specifier.slice(2));
      for (const candidate of [target, `${target}.ts`, `${target}.tsx`, path.join(target, "index.ts")]) {
        try {
          return nextResolve(pathToFileURL(candidate).href, context);
        } catch {
          // try next candidate
        }
      }
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        try {
          return nextResolve(`${specifier}${ext}`, context);
        } catch {
          // try next extension
        }
      }
    }
    if (specifier === "next/server") {
      return nextResolve(pathToFileURL(path.join(REPO_ROOT, "node_modules/next/server.js")).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { POST } = (await import("./route.ts")) as typeof import("./route");
const { updateStore } = (await import("@/lib/storage/db")) as typeof import("@/lib/storage/db");

const PNG_HEADER = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function makePngFile(name: string, fillByte: number, extraBytes = 16): File {
  const bytes = new Uint8Array(PNG_HEADER.length + extraBytes);
  bytes.set(PNG_HEADER, 0);
  bytes.fill(fillByte, PNG_HEADER.length);
  return new File([bytes], name, { type: "image/png" });
}

function makeWorkspaceId(tag: string): string {
  return `${tag}${Date.now().toString(36)}0000000000000000`.replace(/[^a-z0-9]/g, "").slice(0, 24);
}

function parsePromptFileName(init?: RequestInit): string {
  if (typeof init?.body !== "string") return "";
  const parsed = JSON.parse(init.body) as {
    messages?: Array<{ content?: Array<{ type?: string; text?: string }> | string }>;
  };
  const userMsg = parsed.messages?.[1];
  if (Array.isArray(userMsg?.content)) {
    const textPart = userMsg.content.find((c) => c.type === "text")?.text ?? "";
    const match = textPart.match(/（([^）]+)）/);
    return match?.[1] ?? "";
  }
  return "";
}

describe("POST /api/materials bounded concurrency", () => {
  const createdWorkspaces: string[] = [];

  after(async () => {
    for (const wid of createdWorkspaces) {
      await rm(path.join(REPO_ROOT, ".offerhunt-data", "workspaces", wid), {
        recursive: true,
        force: true,
      });
    }
  });

  it("parses 5 images concurrently faster than serial time while capping active calls at 4", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevTier = process.env.OFFERHUNT_DEFAULT_TIER;
    const originalFetch = globalThis.fetch;

    process.env.OPENAI_API_KEY = "test-vision-key";
    process.env.OFFERHUNT_DEFAULT_TIER = "pro";

    const perImageDelayMs = 150;
    let activeCalls = 0;
    let maxActiveCalls = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      activeCalls += 1;
      if (activeCalls > maxActiveCalls) maxActiveCalls = activeCalls;
      try {
        const fileName = parsePromptFileName(init);
        await delay(perImageDelayMs);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: `OCR content for ${fileName}` } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      } finally {
        activeCalls -= 1;
      }
    }) as typeof fetch;

    try {
      const formData = new FormData();
      const expectedNames = ["img-1.png", "img-2.png", "img-3.png", "img-4.png", "img-5.png"];
      expectedNames.forEach((name, idx) => {
        formData.append("files", makePngFile(name, idx + 1));
      });

      const wid = makeWorkspaceId("test5img");
      createdWorkspaces.push(wid);

      const req = new Request("http://localhost/api/materials", {
        method: "POST",
        headers: {
          cookie: `oh_wid=${wid}`,
          "x-forwarded-for": "10.10.0.1",
        },
        body: formData,
      });

      const startedAt = performance.now();
      const res = await POST(req);
      const elapsedMs = performance.now() - startedAt;
      const body = (await res.json()) as {
        materials: Array<{ name: string; extractedText: string }>;
        warnings: string[];
      };

      assert.equal(res.status, 200);
      assert.deepEqual(body.warnings, []);
      assert.deepEqual(
        body.materials.map((m) => m.name),
        expectedNames,
      );
      assert.equal(maxActiveCalls, 4, `expected peak concurrency of 4, got ${maxActiveCalls}`);
      assert.ok(
        elapsedMs < perImageDelayMs * expectedNames.length * 0.75,
        `expected concurrent run (${Math.round(elapsedMs)}ms) to be faster than serial (${perImageDelayMs * expectedNames.length}ms)`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
      else process.env.OFFERHUNT_DEFAULT_TIER = prevTier;
    }
  });

  it("caps active calls at 4 across a 10-image Ultra upload", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevTier = process.env.OFFERHUNT_DEFAULT_TIER;
    const originalFetch = globalThis.fetch;

    process.env.OPENAI_API_KEY = "test-vision-key";
    process.env.OFFERHUNT_DEFAULT_TIER = "ultra";

    const perImageDelayMs = 100;
    let activeCalls = 0;
    let maxActiveCalls = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      activeCalls += 1;
      if (activeCalls > maxActiveCalls) maxActiveCalls = activeCalls;
      try {
        const fileName = parsePromptFileName(init);
        await delay(perImageDelayMs);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: `OCR content for ${fileName}` } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      } finally {
        activeCalls -= 1;
      }
    }) as typeof fetch;

    try {
      const formData = new FormData();
      const expectedNames = Array.from({ length: 10 }, (_, i) => `ultra-${i + 1}.png`);
      expectedNames.forEach((name, idx) => {
        formData.append("files", makePngFile(name, idx + 10));
      });

      const wid = makeWorkspaceId("test10img");
      createdWorkspaces.push(wid);

      const req = new Request("http://localhost/api/materials", {
        method: "POST",
        headers: {
          cookie: `oh_wid=${wid}`,
          "x-forwarded-for": "10.10.0.2",
        },
        body: formData,
      });

      const startedAt = performance.now();
      const res = await POST(req);
      const elapsedMs = performance.now() - startedAt;
      const body = (await res.json()) as {
        materials: Array<{ name: string }>;
        warnings: string[];
      };

      assert.equal(res.status, 200);
      assert.deepEqual(body.warnings, []);
      assert.deepEqual(
        body.materials.map((m) => m.name),
        expectedNames,
      );
      assert.equal(maxActiveCalls, 4, `expected peak concurrency of 4, got ${maxActiveCalls}`);
      assert.ok(
        elapsedMs < perImageDelayMs * expectedNames.length * 0.6,
        `expected concurrent run (${Math.round(elapsedMs)}ms) to be significantly faster than serial (${perImageDelayMs * expectedNames.length}ms)`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
      else process.env.OFFERHUNT_DEFAULT_TIER = prevTier;
    }
  });

  it("preserves upload order for parsedItems, warnings, detectedAvatarUrl, and slot truncation on mixed batches", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevTier = process.env.OFFERHUNT_DEFAULT_TIER;
    const originalFetch = globalThis.fetch;

    process.env.OPENAI_API_KEY = "test-vision-key";
    process.env.OFFERHUNT_DEFAULT_TIER = "ultra"; // maxMaterials = 50, maxFilesPerUpload = 10, maxFileBytes = 15 MB

    const wid = makeWorkspaceId("testmixed");
    createdWorkspaces.push(wid);

    // Pre-populate 43 materials so only 7 slots remain out of 50.
    await updateStore(wid, (draft) => {
      draft.materials = Array.from({ length: 43 }, (_, i) => ({
        id: `existing-${i}`,
        name: `existing-${i}.txt`,
        format: "txt" as const,
        sizeBytes: 10,
        extractedText: `existing content ${i}`,
        enabled: true,
        addedAt: 1000 + i,
      }));
    });

    const ocrCalledFor: string[] = [];

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const fileName = parsePromptFileName(init);
      ocrCalledFor.push(fileName);

      if (fileName === "05-failing-large.png") {
        await delay(50);
        return new Response("upstream error", { status: 500 });
      }
      if (fileName === "06-portrait-first.png") {
        // Intentionally slower than 07-portrait-second.png to verify upload-order avatar selection
        await delay(200);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "[PORTRAIT_AVATAR]" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (fileName === "07-portrait-second.png") {
        await delay(20);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "[PORTRAIT_AVATAR]" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `OCR for ${fileName}` } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const firstPortraitFile = makePngFile("06-portrait-first.png", 0xaa, 32);
      const secondPortraitFile = makePngFile("07-portrait-second.png", 0xbb, 32);
      const expectedFirstAvatarDataUrl = `data:image/png;base64,${Buffer.from(
        await firstPortraitFile.arrayBuffer(),
      ).toString("base64")}`;

      const formData = new FormData();
      // 7 files within remainingFileSlots = 7:
      formData.append("files", new File(["# Valid Resume Notes"], "01-notes.md", { type: "text/markdown" }));
      formData.append("files", new File([], "02-empty.txt", { type: "text/plain" }));
      formData.append(
        "files",
        new File([new Uint8Array(16 * 1024 * 1024)], "03-oversized.txt", { type: "text/plain" }),
      );
      formData.append("files", new File(["binary"], "04-unsupported.exe", { type: "application/octet-stream" }));
      // > 450 KB so storedDataUrl is undefined and OCR failure surfaces as a per-file error
      formData.append("files", makePngFile("05-failing-large.png", 0x55, 460 * 1024));
      formData.append("files", firstPortraitFile);
      formData.append("files", secondPortraitFile);
      // 2 files beyond remainingFileSlots = 7 (must be truncated and not parsed):
      formData.append("files", new File(["should be truncated"], "08-truncated.md", { type: "text/markdown" }));
      formData.append("files", makePngFile("09-truncated-image.png", 0x99, 16));

      const req = new Request("http://localhost/api/materials", {
        method: "POST",
        headers: {
          cookie: `oh_wid=${wid}`,
          "x-forwarded-for": "10.10.0.3",
        },
        body: formData,
      });

      const res = await POST(req);
      const body = (await res.json()) as {
        materials: Array<{ name: string; dataUrl?: string }>;
        profile: { avatarUrl?: string };
        warnings: string[];
      };

      assert.equal(res.status, 200);

      // Newly parsed items are prepended in exact upload order before the 43 existing materials.
      const newlyAdded = body.materials.slice(0, 3);
      assert.deepEqual(
        newlyAdded.map((m) => m.name),
        ["01-notes.md", "06-portrait-first.png", "07-portrait-second.png"],
      );
      assert.equal(body.materials.length, 46);

      // Warnings match exact upload order followed by the slot truncation warning.
      assert.deepEqual(body.warnings, [
        "02-empty.txt 为空文件",
        "03-oversized.txt 超过当前 Ultra 档位单文件 15 MB 限制",
        "04-unsupported.exe 格式不支持（支持 PDF / DOCX / PNG / JPG / WebP / MD / TXT / RTF / CSV / JSON / YAML / TEX / HTML）",
        "05-failing-large.png: 图片识别失败（HTTP 500），请确认模型支持图片输入",
        "素材库剩余空间仅可容纳 7 份，其余文件未导入",
      ]);

      // First portrait in upload order wins even though the second portrait completed faster.
      assert.equal(body.profile.avatarUrl, expectedFirstAvatarDataUrl);

      // Truncated trailing image was never sent to Vision LLM OCR.
      assert.ok(!ocrCalledFor.includes("09-truncated-image.png"));
    } finally {
      globalThis.fetch = originalFetch;
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
      else process.env.OFFERHUNT_DEFAULT_TIER = prevTier;
    }
  });
});
