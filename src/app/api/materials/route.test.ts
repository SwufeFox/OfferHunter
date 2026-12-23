import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";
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
const { readStore, updateStore } = (await import("@/lib/storage/db")) as typeof import("@/lib/storage/db");
const { signWorkspaceToken } = (await import("@/lib/security/session")) as typeof import("@/lib/security/session");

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

const TEST_AUTH_SECRET = "test-materials-route-signing-secret-32chars!";

describe("POST /api/materials bounded concurrency", () => {
  const createdWorkspaces: string[] = [];
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = TEST_AUTH_SECRET;
  });

  after(async () => {
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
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
          cookie: `oh_wid=${signWorkspaceToken(wid)}`,
          "x-forwarded-for": "10.10.0.1",
        },
        body: formData,
      });

      const startedAt = performance.now();
      const res = await POST(req);
      const elapsedMs = performance.now() - startedAt;
      const body = (await res.json()) as {
        patch: { action: string; items: Array<{ name: string }> };
        warnings: string[];
      };

      assert.equal(res.status, 200);
      assert.equal(body.patch.action, "add_materials");
      assert.deepEqual(body.warnings, []);
      assert.deepEqual(
        body.patch.items.map((m) => m.name),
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
          cookie: `oh_wid=${signWorkspaceToken(wid)}`,
          "x-forwarded-for": "10.10.0.2",
        },
        body: formData,
      });

      const startedAt = performance.now();
      const res = await POST(req);
      const elapsedMs = performance.now() - startedAt;
      const body = (await res.json()) as {
        patch: { action: string; items: Array<{ name: string }> };
        warnings: string[];
      };

      assert.equal(res.status, 200);
      assert.equal(body.patch.action, "add_materials");
      assert.deepEqual(body.warnings, []);
      assert.deepEqual(
        body.patch.items.map((m) => m.name),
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
          cookie: `oh_wid=${signWorkspaceToken(wid)}`,
          "x-forwarded-for": "10.10.0.3",
        },
        body: formData,
      });

      const res = await POST(req);
      const body = (await res.json()) as {
        patch: {
          action: string;
          items: Array<{ name: string; imageUrl?: string }>;
          avatarUrl?: string;
        };
        warnings: string[];
      };

      assert.equal(res.status, 200);
      assert.equal(body.patch.action, "add_materials");

      // Newly parsed items are prepended in exact upload order before the 43 existing materials.
      assert.deepEqual(
        body.patch.items.map((m) => m.name),
        ["01-notes.md", "06-portrait-first.png", "07-portrait-second.png"],
      );
      const persisted = await readStore(wid);
      assert.equal(persisted.materials.length, 46);
      assert.deepEqual(
        persisted.materials.slice(0, 3).map((m) => m.name),
        ["01-notes.md", "06-portrait-first.png", "07-portrait-second.png"],
      );

      // Warnings match exact upload order followed by the slot truncation warning.
      assert.deepEqual(body.warnings, [
        "02-empty.txt 为空文件",
        "03-oversized.txt 超过当前 Ultra 档位单文件 15 MB 限制",
        "04-unsupported.exe 格式不支持（支持 PDF / DOCX / PNG / JPG / WebP / MD / TXT / RTF / CSV / JSON / YAML / TEX / HTML）",
        "05-failing-large.png: 图片识别失败（HTTP 500），请确认模型支持图片输入",
        "素材库剩余空间仅可容纳 7 份，其余文件未导入",
      ]);

      // First portrait in upload order wins even though the second portrait completed faster.
      assert.ok(body.patch.avatarUrl?.startsWith("/api/store?media=avatar&v="));
      assert.equal(persisted.profile.avatarUrl, expectedFirstAvatarDataUrl);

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

const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF87A_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00]);
const GIF89A_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_HEADER = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x10, 0x00, 0x00, 0x00, // chunk size
  0x57, 0x45, 0x42, 0x50, // WEBP
  0x56, 0x50, 0x38, 0x20, // VP8
]);

function makeRasterFile(name: string, header: Uint8Array, type: string, extraBytes = 16): File {
  const bytes = new Uint8Array(header.length + extraBytes);
  bytes.set(header, 0);
  bytes.fill(0x2a, header.length);
  return new File([bytes], name, { type });
}

describe("POST /api/materials raster MIME and magic-byte validation", () => {
  const createdWorkspaces: string[] = [];
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = TEST_AUTH_SECRET;
  });

  after(async () => {
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    for (const wid of createdWorkspaces) {
      await rm(path.join(REPO_ROOT, ".offerhunt-data", "workspaces", wid), {
        recursive: true,
        force: true,
      });
    }
  });

  it("rejects marker.png with Content-Type image/svg+xml and SVG bytes and persists no material", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const wid = makeWorkspaceId("testsvgmime");
      createdWorkspaces.push(wid);

      const inertSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>INERT_SVG_MARKER</text></svg>';
      const formData = new FormData();
      formData.append("files", new File([inertSvg], "marker.png", { type: "image/svg+xml" }));

      const res = await POST(
        new Request("http://127.0.0.1/api/materials", {
          method: "POST",
          headers: {
            cookie: `oh_wid=${signWorkspaceToken(wid)}`,
            "x-forwarded-for": "10.10.1.1",
          },
          body: formData,
        }),
      );

      assert.equal(res.status, 400);
      const store = await readStore(wid);
      assert.equal(store.materials.length, 0);
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
    }
  });

  it("rejects SVG or non-raster bytes even with allowed/empty/octet-stream MIME types", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const inertSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>INERT_SVG_MARKER</text></svg>';
      const cases = [
        { name: "spoofed-png.png", type: "image/png", data: inertSvg },
        { name: "spoofed-empty.png", type: "", data: inertSvg },
        { name: "spoofed-octet.jpg", type: "application/octet-stream", data: inertSvg },
        { name: "truncated-jpeg.jpg", type: "image/jpeg", data: new Uint8Array([0xff, 0xd8]) },
        {
          name: "non-webp-riff.webp",
          type: "image/webp",
          data: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]),
        },
      ];

      for (const [idx, tc] of cases.entries()) {
        const wid = makeWorkspaceId(`testspoof${idx}`);
        createdWorkspaces.push(wid);

        const formData = new FormData();
        formData.append("files", new File([tc.data], tc.name, { type: tc.type }));

        const res = await POST(
          new Request("http://127.0.0.1/api/materials", {
            method: "POST",
            headers: {
              cookie: `oh_wid=${signWorkspaceToken(wid)}`,
              "x-forwarded-for": `10.10.1.${idx + 2}`,
            },
            body: formData,
          }),
        );

        assert.equal(res.status, 400, `expected 400 for ${tc.name} (${tc.type})`);
        const store = await readStore(wid);
        assert.equal(store.materials.length, 0, `expected no persisted materials for ${tc.name}`);
      }
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
    }
  });

  it("accepts valid PNG, JPEG, WebP, and GIF bytes and persists sniffed MIME types", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevTier = process.env.OFFERHUNT_DEFAULT_TIER;
    delete process.env.OPENAI_API_KEY;
    process.env.OFFERHUNT_DEFAULT_TIER = "pro";

    try {
      const wid = makeWorkspaceId("testvalidimg");
      createdWorkspaces.push(wid);

      const formData = new FormData();
      formData.append("files", makeRasterFile("sample.png", PNG_HEADER, "image/png"));
      formData.append("files", makeRasterFile("sample.jpg", JPEG_HEADER, "image/jpeg"));
      formData.append("files", makeRasterFile("sample.webp", WEBP_HEADER, "image/webp"));
      formData.append("files", makeRasterFile("sample-87a.gif", GIF87A_HEADER, "image/gif"));
      formData.append("files", makeRasterFile("sample-89a.gif", GIF89A_HEADER, "image/gif"));

      const res = await POST(
        new Request("http://127.0.0.1/api/materials", {
          method: "POST",
          headers: {
            cookie: `oh_wid=${signWorkspaceToken(wid)}`,
            "x-forwarded-for": "10.10.1.20",
          },
          body: formData,
        }),
      );

      assert.equal(res.status, 200);
      const store = await readStore(wid);
      assert.equal(store.materials.length, 5);

      const byName = new Map(store.materials.map((m) => [m.name, m.dataUrl ?? ""]));
      assert.ok(byName.get("sample.png")?.startsWith("data:image/png;base64,"));
      assert.ok(byName.get("sample.jpg")?.startsWith("data:image/jpeg;base64,"));
      assert.ok(byName.get("sample.webp")?.startsWith("data:image/webp;base64,"));
      assert.ok(byName.get("sample-87a.gif")?.startsWith("data:image/gif;base64,"));
      assert.ok(byName.get("sample-89a.gif")?.startsWith("data:image/gif;base64,"));
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
      else process.env.OFFERHUNT_DEFAULT_TIER = prevTier;
    }
  });

  it("derives stored data URL MIME from magic bytes for empty, octet-stream, or mismatched allowed MIME types", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevTier = process.env.OFFERHUNT_DEFAULT_TIER;
    delete process.env.OPENAI_API_KEY;
    process.env.OFFERHUNT_DEFAULT_TIER = "pro";

    try {
      const wid = makeWorkspaceId("testsniffmime");
      createdWorkspaces.push(wid);

      const formData = new FormData();
      formData.append("files", makeRasterFile("empty-type.png", PNG_HEADER, ""));
      formData.append("files", makeRasterFile("octet-jpeg.jpg", JPEG_HEADER, "application/octet-stream"));
      formData.append("files", makeRasterFile("actually-jpeg.png", JPEG_HEADER, "image/png"));

      const res = await POST(
        new Request("http://127.0.0.1/api/materials", {
          method: "POST",
          headers: {
            cookie: `oh_wid=${signWorkspaceToken(wid)}`,
            "x-forwarded-for": "10.10.1.21",
          },
          body: formData,
        }),
      );

      assert.equal(res.status, 200);
      const store = await readStore(wid);
      assert.equal(store.materials.length, 3);

      const byName = new Map(store.materials.map((m) => [m.name, m.dataUrl ?? ""]));
      assert.ok(byName.get("empty-type.png")?.startsWith("data:image/png;base64,"));
      assert.ok(byName.get("octet-jpeg.jpg")?.startsWith("data:image/jpeg;base64,"));
      assert.ok(byName.get("actually-jpeg.png")?.startsWith("data:image/jpeg;base64,"));
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
      else process.env.OFFERHUNT_DEFAULT_TIER = prevTier;
    }
  });
});
