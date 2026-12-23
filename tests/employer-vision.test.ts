import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_DNA_JSON = {
  usable: true,
  observations: [
    "首屏采用深炭灰背景配高对比白色大标题，适合简历页首使用深底左对齐标题。",
    "内容区使用白底细线分隔和紧凑无衬线正文，简历正文保持白底高对比可读性。",
  ],
  vibe: "极简深色科技感",
  copyTone: "克制直接、强调工程指标与实测结果",
  primaryColor: "#0ea5e9",
  secondaryColor: "#334155",
  backgroundColor: "#0f172a",
  inkColor: "#f8fafc",
  headingColor: "#0f172a",
  fontStyle: "sans",
  alignment: "left",
  density: "regular",
  structure: "stack",
  radius: 6,
  headingWeight: 700,
  titleScale: 2.2,
  divider: "hairline",
};

const SAMPLE_BESPOKE_CSS = `@page { size: A4; margin: 11mm; }
body {
  max-width: 210mm;
  margin: 0 auto;
  padding: 11mm;
  background: #ffffff;
  color: #0f172a;
  font-family: "Inter", "PingFang SC", sans-serif;
  print-color-adjust: exact;
  -webkit-print-color-adjust: exact;
}
header {
  display: flex;
  justify-content: space-between;
  gap: 20px;
  background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
  color: #f8fafc;
  padding: 22px 26px;
  border-radius: 6px;
  border-left: 4px solid #0ea5e9;
}
header .header-main { flex: 1; min-width: 0; }
header h1 { font-size: 22pt; font-weight: 700; margin: 0 0 6px; }
header .highlight { color: #38bdf8; font-weight: 600; margin: 0 0 6px; }
header .contact-line { font-size: 9.2pt; opacity: 0.9; }
header .contact-line span.profile { color: #38bdf8; font-weight: 600; }
header .open-source { display: flex; flex-wrap: wrap; gap: 8px; margin: 6px 0; }
header .open-source a { color: #e2e8f0; text-decoration: none; border-bottom: 1px solid rgba(56, 189, 248, 0.5); }
header .intro { font-size: 9.2pt; opacity: 0.85; }
header .education-line { font-size: 8.8pt; opacity: 0.78; }
header .header-avatar { width: 72px; height: 88px; object-fit: cover; border-radius: 6px; }
main { margin-top: 16px; }
.section-title { font-size: 11.5pt; color: #0f172a; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; margin: 16px 0 10px; }
.resume-project { margin-bottom: 12px; }
.proj-head { display: flex; justify-content: space-between; align-items: baseline; }
.project-title { font-size: 10.5pt; font-weight: 700; color: #0f172a; }
.employer { font-size: 8.8pt; color: #475569; }
.star { list-style: none; margin: 4px 0 0; padding: 0; }
.responsibility { color: #334155; }
.star-action { padding-left: 1.25em; margin: 4px 0; }
.result-row strong { color: #0284c7; }
@media print {
  body { max-width: none; margin: 0; padding: 0; }
  h1, h2, h4, .proj-head { break-after: avoid; }
  .resume-project { break-inside: avoid; }
}`;

function buildUnifiedContent(dna: Record<string, unknown> = SAMPLE_DNA_JSON, css: string = SAMPLE_BESPOKE_CSS) {
  return `\`\`\`json\n${JSON.stringify(dna, null, 2)}\n\`\`\`\n\n\`\`\`css\n${css}\n\`\`\``;
}

describe("employer-vision unified single-call style + CSS inspection", () => {
  let captureWebsiteImpl: (url: string, signal?: AbortSignal) => Promise<unknown>;
  let validateSafeUrlImpl: (url: string, opts?: unknown) => Promise<{ url: URL; addresses: string[] }>;
  let safeFetchImpl: (url: string, opts?: unknown) => Promise<Response>;

  let inspectEmployerWebsiteWithCss: typeof import("@/lib/tools/employer-vision").inspectEmployerWebsiteWithCss;
  let inspectEmployerWebsite: typeof import("@/lib/tools/employer-vision").inspectEmployerWebsite;
  let generateWebsiteMatchedCss: typeof import("@/lib/tools/employer-vision").generateWebsiteMatchedCss;
  let renderOfferHunterHtml: typeof import("@/lib/templates/offerhunter-renderer").renderOfferHunterHtml;
  let applyCustomCssToOfferHtml: typeof import("@/lib/templates/offerhunter-renderer").applyCustomCssToOfferHtml;
  let restyleResumeHtml: typeof import("@/lib/templates/offerhunter-renderer").restyleResumeHtml;

  const originalFetch = globalThis.fetch;
  const prevEnv = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    VISION_MODEL: process.env.VISION_MODEL,
    LLM_MODEL: process.env.LLM_MODEL,
  };

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-vision-key";
    process.env.OPENAI_BASE_URL = "https://mock-llm.example/v1";
    process.env.VISION_MODEL = "mock-vision-model";
    process.env.LLM_MODEL = "mock-llm-model";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("initializes mocked dependencies", async () => {
    const captureUrl = pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/website-capture.ts")).href;
    const safeFetchUrl = pathToFileURL(path.join(REPO_ROOT, "src/lib/security/safe-fetch.ts")).href;
    const realSafeFetch = await import(`${safeFetchUrl}?real=1`);

    mock.module(captureUrl, {
      namedExports: {
        captureWebsite: (url: string, signal?: AbortSignal) => captureWebsiteImpl(url, signal),
      },
    });
    mock.module(safeFetchUrl, {
      namedExports: {
        ...realSafeFetch,
        validateSafeUrl: (url: string, opts?: unknown) => validateSafeUrlImpl(url, opts),
        safeFetch: (url: string, opts?: unknown) => safeFetchImpl(url, opts),
      },
    });

    const visionMod = await import(
      pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/employer-vision.ts")).href
    );
    inspectEmployerWebsiteWithCss = visionMod.inspectEmployerWebsiteWithCss;
    inspectEmployerWebsite = visionMod.inspectEmployerWebsite;
    generateWebsiteMatchedCss = visionMod.generateWebsiteMatchedCss;

    const rendererMod = await import(
      pathToFileURL(path.join(REPO_ROOT, "src/lib/templates/offerhunter-renderer.ts")).href
    );
    renderOfferHunterHtml = rendererMod.renderOfferHunterHtml;
    applyCustomCssToOfferHtml = rendererMod.applyCustomCssToOfferHtml;
    restyleResumeHtml = rendererMod.restyleResumeHtml;

    assert.equal(typeof inspectEmployerWebsiteWithCss, "function");
  });

  it("Node.js screenshot mode makes exactly one chat/completions call and base64-encodes each screenshot buffer once", async () => {
    validateSafeUrlImpl = async (raw) => ({ url: new URL(raw), addresses: ["93.184.216.34"] });

    const encodeCounts = [0, 0];
    const makeTrackedBuffer = (bytes: string, idx: number) => {
      const buf = Buffer.from(bytes);
      const origToString = buf.toString.bind(buf);
      buf.toString = ((encoding?: BufferEncoding, start?: number, end?: number) => {
        if (encoding === "base64") encodeCounts[idx]++;
        return origToString(encoding, start, end);
      }) as typeof buf.toString;
      return buf;
    };

    const img1 = makeTrackedBuffer("fake-jpeg-top-viewport", 0);
    const img2 = makeTrackedBuffer("fake-jpeg-scrolled-viewport", 1);

    captureWebsiteImpl = async (url) => ({
      inspectedUrl: url,
      images: [img1, img2],
      thumbnail: "data:image/jpeg;base64,thumb",
      styles: {
        body: { font: '"Inter", sans-serif', color: "#0f172a", bg: "#0f172a" },
        heading: { font: '"Inter", sans-serif', color: "#f8fafc" },
        height: 1600,
      },
    });

    let chatCompletionCalls = 0;
    let uploadedImageCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/chat/completions")) {
        chatCompletionCalls++;
        if (chatCompletionCalls > 1) {
          throw new Error("Expected exactly 1 chat/completions call, but a second call was attempted!");
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        const userParts = body.messages?.[1]?.content ?? [];
        uploadedImageCount += userParts.filter((p: { type?: string }) => p.type === "image_url").length;

        const cssWithUnsafeDirective = `@import url("https://evil.example/font.css");\n${SAMPLE_BESPOKE_CSS}\n.bg-hack { background-image: url(https://evil.example/tracker.png); }`;
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: buildUnifiedContent(SAMPLE_DNA_JSON, cssWithUnsafeDirective) },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const { dna, customCss } = await inspectEmployerWebsiteWithCss("https://acme.example", {
      generateCss: true,
    });

    assert.equal(chatCompletionCalls, 1, "must make exactly one chat/completions call");
    assert.deepEqual(encodeCounts, [1, 1], "each screenshot Buffer must be base64-encoded exactly once");
    assert.equal(uploadedImageCount, 2, "must upload each screenshot image only once (2 total, not 4)");

    assert.equal(dna.liveInspected, true);
    assert.equal(dna.primaryColor, "#0ea5e9");
    assert.equal(dna.backgroundColor, "#0f172a");
    assert.equal(dna.fontDetected, "Inter");
    assert.equal(dna.website?.headingColor, "#0f172a");
    assert.equal(dna.website?.thumbnail, "data:image/jpeg;base64,thumb");

    assert.ok(customCss, "expected non-null sanitized customCss");
    assert.match(customCss, /@page\s*\{/);
    assert.match(customCss, /@media\s+print/);
    assert.match(customCss, /header\s*\{/);
    assert.match(customCss, /\.resume-project\s*\{/);
    assert.doesNotMatch(customCss, /@import/i, "sanitizeResumeCss must strip @import");
    assert.doesNotMatch(customCss, /https:\/\/evil\.example/i, "sanitizeResumeCss must strip external url()");
  });

  it("Cloudflare Workers / HTML fallback mode makes exactly one chat/completions call", async () => {
    validateSafeUrlImpl = async (raw) => ({ url: new URL(raw), addresses: ["93.184.216.34"] });
    captureWebsiteImpl = async () => {
      throw new Error("Playwright unavailable in Workers/fallback environment");
    };
    safeFetchImpl = async (url) =>
      new Response(
        `<!doctype html><html><head><title>Acme Cloud</title>
        <meta name="theme-color" content="#0ea5e9" />
        <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;700" rel="stylesheet" />
        <style>:root { --brand-primary: #0ea5e9; --bg-surface: #0f172a; } body { background: #0f172a; color: #f8fafc; }</style>
        </head><body><h1>Acme Cloud</h1></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      );

    let chatCompletionCalls = 0;
    const capturedRequestBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/chat/completions")) {
        chatCompletionCalls++;
        if (chatCompletionCalls > 1) {
          throw new Error("Expected exactly 1 chat/completions call in HTML fallback mode!");
        }
        capturedRequestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: buildUnifiedContent() },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const { dna, customCss } = await inspectEmployerWebsiteWithCss("https://acme-workers.example", {
      generateCss: true,
    });

    assert.equal(chatCompletionCalls, 1, "HTML fallback mode must make exactly 1 chat/completions call");
    assert.equal(
      capturedRequestBodies[0]?.response_format,
      undefined,
      "unified HTML mode must not force json_object response_format",
    );
    assert.equal(dna.liveInspected, true);
    assert.equal(dna.fontDetected, "Space Grotesk");
    assert.equal(dna.primaryColor, "#0ea5e9");
    assert.ok(customCss && customCss.includes("@page"));
  });

  it("generateCss: false (inspectEmployerWebsite) omits CSS instructions and returns customCss: null", async () => {
    validateSafeUrlImpl = async (raw) => ({ url: new URL(raw), addresses: ["93.184.216.34"] });
    captureWebsiteImpl = async (url) => ({
      inspectedUrl: url,
      images: [Buffer.from("jpeg-bytes")],
      thumbnail: "data:image/jpeg;base64,thumb",
      styles: {
        body: { font: "Arial", color: "#111111", bg: "#ffffff" },
        heading: { font: "Georgia", color: "#111111" },
        height: 900,
      },
    });

    let chatCompletionCalls = 0;
    let systemPrompt = "";
    let maxTokens = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      chatCompletionCalls++;
      const body = JSON.parse(String(init?.body ?? "{}"));
      systemPrompt = String(body.messages?.[0]?.content ?? "");
      maxTokens = Number(body.max_tokens ?? 0);
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(SAMPLE_DNA_JSON) },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const dna = await inspectEmployerWebsite("https://dna-only.example");

    assert.equal(chatCompletionCalls, 1);
    assert.equal(maxTokens, 5200);
    assert.doesNotMatch(systemPrompt, /```css/, "DNA-only prompt must not include CSS block instructions");
    assert.doesNotMatch(systemPrompt, /\.resume-project/, "DNA-only prompt must not include CSS selector rules");
    assert.equal(dna.primaryColor, "#0ea5e9");
  });

  it("recovers valid dna with customCss: null when CSS is truncated (finish_reason === 'length'), missing, or rejected by sanitization", async () => {
    validateSafeUrlImpl = async (raw) => ({ url: new URL(raw), addresses: ["93.184.216.34"] });
    captureWebsiteImpl = async (url) => ({
      inspectedUrl: url,
      images: [Buffer.from("jpeg-bytes")],
      thumbnail: "data:image/jpeg;base64,thumb",
      styles: {
        body: { font: "Inter", color: "#111111", bg: "#ffffff" },
        heading: { font: "Inter", color: "#111111" },
        height: 900,
      },
    });

    const cases: Array<{ name: string; finishReason: string; content: string }> = [
      {
        name: "truncated CSS with finish_reason === length",
        finishReason: "length",
        content: `\`\`\`json\n${JSON.stringify(SAMPLE_DNA_JSON)}\n\`\`\`\n\n\`\`\`css\nbody { max-width: 210mm; color: #0f172a; `,
      },
      {
        name: "missing CSS section",
        finishReason: "stop",
        content: `\`\`\`json\n${JSON.stringify(SAMPLE_DNA_JSON)}\n\`\`\``,
      },
      {
        name: "CSS rejected by sanitization (only @import and <script>)",
        finishReason: "stop",
        content: `\`\`\`json\n${JSON.stringify(SAMPLE_DNA_JSON)}\n\`\`\`\n\n\`\`\`css\n@import url("https://evil.example/a.css"); <script>alert(1)</script> body { color: red; }\n\`\`\``,
      },
    ];

    for (const tc of cases) {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: tc.finishReason, message: { content: tc.content } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const { dna, customCss } = await inspectEmployerWebsiteWithCss("https://fallback.example", {
        generateCss: true,
      });

      assert.equal(dna.primaryColor, "#0ea5e9", `${tc.name}: expected valid dna`);
      assert.equal(customCss, null, `${tc.name}: expected customCss to be null`);

      // Verify callers can still render valid styled HTML using dna fallback
      const baseHtml = renderOfferHunterHtml({
        header: {
          name: "测试候选人",
          highlight: "前端与系统架构工程师",
          contact: "test@example.com",
          targetRole: "Staff Engineer",
          links: [{ label: "GitHub", url: "https://github.com/example" }],
          oneLineIntro: "专注于高性能 Web 应用。",
          education: "计算机科学本科",
        },
        projects: [
          {
            title: "核心推理平台",
            contextLine: "Acme｜架构师｜2024-2026",
            situation: "延迟高",
            task: "优化吞吐",
            action: ["合并串行调用"],
            result: "P95 延迟降低 50%",
          },
        ],
        aesthetic: dna,
      });
      const restyled = customCss
        ? applyCustomCssToOfferHtml(baseHtml, customCss)
        : restyleResumeHtml(baseHtml, dna);
      assert.match(restyled, /<style>[\s\S]*#0ea5e9[\s\S]*<\/style>/i);
    }
  });

  it("throws length error when finish_reason === 'length' truncates the DNA JSON itself", async () => {
    validateSafeUrlImpl = async (raw) => ({ url: new URL(raw), addresses: ["93.184.216.34"] });
    captureWebsiteImpl = async (url) => ({
      inspectedUrl: url,
      images: [Buffer.from("jpeg-bytes")],
      thumbnail: "data:image/jpeg;base64,thumb",
      styles: {
        body: { font: "Inter", color: "#111111", bg: "#ffffff" },
        heading: { font: "Inter", color: "#111111" },
        height: 900,
      },
    });

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "length",
              message: { content: '```json\n{"usable": true, "vibe": "截断了' },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    await assert.rejects(
      () => inspectEmployerWebsiteWithCss("https://truncated-json.example", { generateCss: true }),
      /视觉分析超出模型输出长度/,
    );
  });

  it("propagates caller AbortSignal to the single upstream fetch", async () => {
    validateSafeUrlImpl = async (raw) => ({ url: new URL(raw), addresses: ["93.184.216.34"] });
    captureWebsiteImpl = async (url) => ({
      inspectedUrl: url,
      images: [Buffer.from("jpeg-bytes")],
      thumbnail: "data:image/jpeg;base64,thumb",
      styles: {
        body: { font: "Inter", color: "#111111", bg: "#ffffff" },
        heading: { font: "Inter", color: "#111111" },
        height: 900,
      },
    });

    const controller = new AbortController();
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? new Error("Aborted"));
          return;
        }
        sig?.addEventListener("abort", () => reject(sig.reason ?? new Error("Aborted")), { once: true });
      })) as typeof fetch;

    setTimeout(() => controller.abort(new Error("Caller 10s cap reached")), 25);

    await assert.rejects(
      () => inspectEmployerWebsiteWithCss("https://slow.example", { generateCss: true, signal: controller.signal }),
      /Caller 10s cap reached/,
    );
  });

  it("keeps generateWebsiteMatchedCss available for thumbnail-only path", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `\`\`\`css\n${SAMPLE_BESPOKE_CSS}\n\`\`\`` } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const css = await generateWebsiteMatchedCss({
      dna: {
        vibe: SAMPLE_DNA_JSON.vibe,
        primaryColor: SAMPLE_DNA_JSON.primaryColor,
        secondaryColor: SAMPLE_DNA_JSON.secondaryColor,
        backgroundColor: SAMPLE_DNA_JSON.backgroundColor,
        inkColor: SAMPLE_DNA_JSON.inkColor,
        fontStyle: "sans",
        fontDetected: "Inter",
        copyTone: SAMPLE_DNA_JSON.copyTone,
        visualSignals: SAMPLE_DNA_JSON.observations,
        inspectedUrl: "https://cached.example",
        liveInspected: true,
      },
      imageDataUrls: ["data:image/jpeg;base64,thumb"],
    });

    assert.equal(calls, 1);
    assert.ok(css && css.includes("@page"));
  });

  it("benchmark: records 2->1 LLM calls, 2->1 image payload uploads, and ~50% latency reduction", async () => {
    const SIMULATED_LLM_RTT_MS = 80;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const sampleImages = [Buffer.from("viewport-1-jpeg"), Buffer.from("viewport-2-jpeg")];

    // Baseline: previous 2-call sequential waterfall (DNA call + generateWebsiteMatchedCss call)
    let beforeLlmCalls = 0;
    let beforeImagePayloadUploads = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      beforeLlmCalls++;
      const body = JSON.parse(String(init?.body ?? "{}"));
      const userParts = body.messages?.[1]?.content ?? [];
      if (Array.isArray(userParts) && userParts.some((p: { type?: string }) => p.type === "image_url")) {
        beforeImagePayloadUploads++;
      }
      await sleep(SIMULATED_LLM_RTT_MS);
      const content =
        beforeLlmCalls === 1
          ? JSON.stringify(SAMPLE_DNA_JSON)
          : `\`\`\`css\n${SAMPLE_BESPOKE_CSS}\n\`\`\``;
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const beforeStart = performance.now();
    // Simulate Call 1 (DNA)
    await fetch("https://mock-llm.example/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { role: "system", content: "dna" },
          {
            role: "user",
            content: sampleImages.map((img) => ({
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${img.toString("base64")}` },
            })),
          },
        ],
      }),
    });
    // Simulate Call 2 (CSS)
    await generateWebsiteMatchedCss({
      dna: {
        vibe: SAMPLE_DNA_JSON.vibe,
        primaryColor: SAMPLE_DNA_JSON.primaryColor,
        secondaryColor: SAMPLE_DNA_JSON.secondaryColor,
        backgroundColor: SAMPLE_DNA_JSON.backgroundColor,
        inkColor: SAMPLE_DNA_JSON.inkColor,
        fontStyle: "sans",
        fontDetected: "Inter",
        copyTone: SAMPLE_DNA_JSON.copyTone,
        visualSignals: SAMPLE_DNA_JSON.observations,
        inspectedUrl: "https://bench.example",
        liveInspected: true,
      },
      imageDataUrls: sampleImages.map((img) => `data:image/jpeg;base64,${img.toString("base64")}`),
    });
    const beforeMs = performance.now() - beforeStart;

    // After: unified single-call inspectEmployerWebsiteWithCss
    validateSafeUrlImpl = async (raw) => ({ url: new URL(raw), addresses: ["93.184.216.34"] });
    captureWebsiteImpl = async (url) => ({
      inspectedUrl: url,
      images: sampleImages,
      thumbnail: "data:image/jpeg;base64,thumb",
      styles: {
        body: { font: "Inter", color: "#0f172a", bg: "#0f172a" },
        heading: { font: "Inter", color: "#f8fafc" },
        height: 1600,
      },
    });

    let afterLlmCalls = 0;
    let afterImagePayloadUploads = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      afterLlmCalls++;
      const body = JSON.parse(String(init?.body ?? "{}"));
      const userParts = body.messages?.[1]?.content ?? [];
      if (Array.isArray(userParts) && userParts.some((p: { type?: string }) => p.type === "image_url")) {
        afterImagePayloadUploads++;
      }
      await sleep(SIMULATED_LLM_RTT_MS);
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: buildUnifiedContent() } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const afterStart = performance.now();
    const result = await inspectEmployerWebsiteWithCss("https://bench.example", { generateCss: true });
    const afterMs = performance.now() - afterStart;

    assert.ok(result.dna.liveInspected && result.customCss);
    assert.equal(beforeLlmCalls, 2);
    assert.equal(afterLlmCalls, 1);
    assert.equal(beforeImagePayloadUploads, 2);
    assert.equal(afterImagePayloadUploads, 1);
    assert.ok(
      afterMs < beforeMs * 0.75,
      `expected unified call (${afterMs.toFixed(1)}ms) to be significantly faster than 2-call waterfall (${beforeMs.toFixed(1)}ms)`,
    );

    console.log(
      `[Benchmark] LLM calls/site: ${beforeLlmCalls} -> ${afterLlmCalls} | Image payload uploads/site: ${beforeImagePayloadUploads} -> ${afterImagePayloadUploads} | Latency: ${beforeMs.toFixed(1)}ms -> ${afterMs.toFixed(1)}ms (-${(((beforeMs - afterMs) / beforeMs) * 100).toFixed(1)}%)`,
    );
  });
});
