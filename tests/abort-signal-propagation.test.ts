import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, beforeEach, describe, it, mock } from "node:test";
import type { SafeFetchOptions, SafeFetchResponse } from "@/lib/security/safe-fetch";

class MockSafeUrlError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SafeUrlError";
    this.code = code;
  }
}

type SafeFetchHandler = (url: string, options?: SafeFetchOptions) => Promise<SafeFetchResponse>;
let activeSafeFetchHandler: SafeFetchHandler | null = null;

function makeSafeResponse(body: string, init: { url: string; status?: number } ): SafeFetchResponse {
  const status = init.status ?? 200;
  return {
    url: init.url,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "ERR",
    ok: status >= 200 && status < 300,
    headers: new Headers({ "content-type": "application/json" }),
    async text() {
      return body;
    },
    async json<T = unknown>() {
      return JSON.parse(body) as T;
    },
    async arrayBuffer() {
      return new TextEncoder().encode(body).buffer;
    },
    async cancel() {},
  };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

mock.module("@/lib/security/safe-fetch", {
  namedExports: {
    SafeUrlError: MockSafeUrlError,
    safeFetch: async (url: string, options?: SafeFetchOptions) => {
      if (!activeSafeFetchHandler) {
        throw new Error(`Unexpected safeFetch call to ${url}`);
      }
      return activeSafeFetchHandler(url, options);
    },
    validateSafeUrl: async (url: string) => ({
      url: new URL(url),
      hostname: new URL(url).hostname,
      addresses: [{ address: "93.184.216.34", family: 4 }],
    }),
  },
});

const {
  auditUrlsAccessibility,
  clearCompanyWebsiteUrlCache,
  getLiveFeedCache,
  resolveCompanyWebsiteUrl,
  searchInternetOffers,
} = await import("@/lib/tools/web-tools");
const { inspectPublicWork } = await import("@/lib/tools/public-work-inspector");
const { createOfferHuntTools } = await import("@/lib/programs/offer-hunter");
const { createMentorTools } = await import("@/lib/programs/toxic-mentor");
const { POST: materialsPost } = await import("@/app/api/materials/route");
const { POST: importJdPost } = await import("@/app/api/import-jd/route");
const { readStore } = await import("@/lib/storage/db");
const { signWorkspaceToken } = await import("@/lib/security/session");

const REPO_ROOT = process.cwd();
const PNG_HEADER = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function makePngFile(name: string, fillByte: number): File {
  const bytes = new Uint8Array(PNG_HEADER.length + 24);
  bytes.set(PNG_HEADER, 0);
  bytes.fill(fillByte, PNG_HEADER.length);
  return new File([bytes], name, { type: "image/png" });
}

describe("AbortSignal propagation across web helpers and Vision OCR", () => {
  const originalFetch = globalThis.fetch;
  const createdWorkspaces: string[] = [];

  beforeEach(() => {
    activeSafeFetchHandler = null;
    globalThis.fetch = originalFetch;
    getLiveFeedCache().clear();
    clearCompanyWebsiteUrlCache();
  });

  after(async () => {
    activeSafeFetchHandler = null;
    globalThis.fetch = originalFetch;
    for (const wid of createdWorkspaces) {
      await rm(path.join(REPO_ROOT, ".offerhunt-data", "workspaces", wid), {
        recursive: true,
        force: true,
      });
    }
  });

  it("searchInternetOffers aborts in-flight board fetches, skips Remotive/Jina fallbacks, and leaves live feed cache empty (<100ms)", async () => {
    const prevDeepSeek = process.env.DEEPSEEK_API_KEY;
    const prevTavily = process.env.TAVILY_API_KEY;
    const prevSearxng = process.env.SEARXNG_URL;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.SEARXNG_URL;

    const ac = new AbortController();
    const seenUrls: string[] = [];
    let abortedSignals = 0;
    let remotiveCalls = 0;
    let jinaCalls = 0;

    activeSafeFetchHandler = async (url, options) => {
      seenUrls.push(url);
      if (url.includes("r.jina.ai")) {
        jinaCalls += 1;
        return makeSafeResponse("should not run", { url });
      }
      if (url.includes("remotive.com")) {
        remotiveCalls += 1;
      }
      // Make Arbeitnow return 1 short-snippet posting immediately before abort so we also prove
      // partial results do NOT populate getLiveFeedCache() and do NOT trigger Jina enrichment.
      if (url.includes("arbeitnow.com")) {
        return makeSafeResponse(
          JSON.stringify({
            data: [
              {
                company_name: "FastBoardCo",
                title: "Backend Engineer",
                location: "Remote",
                url: "https://arbeitnow.com/jobs/fast-1",
                description: "Short",
                tags: ["backend", "engineer"],
              },
            ],
          }),
          { url },
        );
      }
      try {
        await abortableDelay(8_000, options?.signal);
        return makeSafeResponse("{}", { url });
      } catch (err) {
        if (options?.signal?.aborted) abortedSignals += 1;
        throw err;
      }
    };

    try {
      const start = performance.now();
      setTimeout(() => ac.abort(), 20);
      await searchInternetOffers({
        query: "Backend Engineer",
        companyScale: "all",
        limit: 8,
        signal: ac.signal,
      });
      const elapsed = performance.now() - start;

      assert.ok(elapsed < 100, `Expected aborted searchInternetOffers to settle in <100ms, got ${Math.round(elapsed)}ms`);
      assert.ok(abortedSignals >= 4, `Expected multiple in-flight board fetches to abort, got ${abortedSignals}`);
      assert.equal(remotiveCalls, 1, "Expected only primary Remotive call; fallback Remotive must be skipped on abort");
      assert.equal(jinaCalls, 0, "Expected Jina Reader enrichment stage to be skipped on abort");
      assert.equal(
        getLiveFeedCache().has("backend engineer|all"),
        false,
        "Expected getLiveFeedCache() to remain unpopulated after aborted fan-out",
      );
    } finally {
      if (prevDeepSeek !== undefined) process.env.DEEPSEEK_API_KEY = prevDeepSeek;
      if (prevTavily !== undefined) process.env.TAVILY_API_KEY = prevTavily;
      if (prevSearxng !== undefined) process.env.SEARXNG_URL = prevSearxng;
    }
  });

  it("resolveCompanyWebsiteUrl aborts all concurrent stages (<100ms) and skips all network calls when pre-aborted", async () => {
    const ac = new AbortController();
    let postingAborted = false;
    let clearbitAborted = false;
    let headProbesAborted = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      try {
        await abortableDelay(3_000, init?.signal ?? undefined);
        return new Response("[]", { status: 200 });
      } catch (err) {
        if (init?.signal?.aborted) clearbitAborted = true;
        throw err;
      }
    }) as typeof fetch;

    activeSafeFetchHandler = async (url, options) => {
      try {
        await abortableDelay(5_500, options?.signal);
        return makeSafeResponse("<html></html>", { url });
      } catch (err) {
        if (options?.signal?.aborted) {
          if (options?.method === "HEAD") headProbesAborted += 1;
          else postingAborted = true;
        }
        throw err;
      }
    };

    const start = performance.now();
    setTimeout(() => ac.abort(), 20);
    const result = await resolveCompanyWebsiteUrl(
      "Acme Corp",
      "https://remotive.com/remote-jobs/software-dev/backend-123",
      ac.signal,
    );
    const elapsed = performance.now() - start;

    assert.equal(result, "");
    assert.ok(elapsed < 100, `Expected resolveCompanyWebsiteUrl to settle in <100ms, got ${Math.round(elapsed)}ms`);
    assert.equal(postingAborted, true, "Expected posting fetch to abort");
    assert.equal(clearbitAborted, true, "Expected Clearbit fetch to abort");
    assert.equal(headProbesAborted, 3, "Expected all parallel HEAD probes to abort");

    // Pre-aborted signal must skip all stages completely
    let preAbortedCalls = 0;
    globalThis.fetch = (async () => {
      preAbortedCalls += 1;
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    activeSafeFetchHandler = async (url) => {
      preAbortedCalls += 1;
      return makeSafeResponse("", { url, status: 200 });
    };
    const preAbortedResult = await resolveCompanyWebsiteUrl(
      "PreAbortedCo",
      "https://remotive.com/remote-jobs/software-dev/backend-999",
      ac.signal,
    );
    assert.equal(preAbortedResult, "");
    assert.equal(preAbortedCalls, 0, "Expected zero network calls when signal is already aborted");
  });

  it("resolveCompanyWebsiteUrl aborts Clearbit and parallel HEAD probes together (<100ms)", async () => {
    const ac = new AbortController();
    let clearbitAborted = false;
    let headProbesAborted = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      try {
        await abortableDelay(3_000, init?.signal ?? undefined);
        return new Response("[]", { status: 200 });
      } catch (err) {
        if (init?.signal?.aborted) clearbitAborted = true;
        throw err;
      }
    }) as typeof fetch;

    activeSafeFetchHandler = async (url, options) => {
      try {
        await abortableDelay(2_500, options?.signal);
        return makeSafeResponse("", { url, status: 200 });
      } catch (err) {
        if (options?.method === "HEAD" && options?.signal?.aborted) {
          headProbesAborted += 1;
        }
        throw err;
      }
    };

    const start = performance.now();
    setTimeout(() => ac.abort(), 20);
    const result = await resolveCompanyWebsiteUrl("Qonto", undefined, ac.signal);
    const elapsed = performance.now() - start;

    assert.equal(result, "");
    assert.ok(elapsed < 100, `Expected resolveCompanyWebsiteUrl to settle in <100ms, got ${Math.round(elapsed)}ms`);
    assert.equal(clearbitAborted, true, "Expected Clearbit fetch signal to abort");
    assert.equal(headProbesAborted, 3, "Expected all parallel HEAD probe signals to abort");
  });

  it("auditUrlsAccessibility skips fallback GET when aborted during HEAD", async () => {
    const ac = new AbortController();
    const methods: string[] = [];

    activeSafeFetchHandler = async (url, options) => {
      methods.push(options?.method ?? "GET");
      if (options?.method === "HEAD") {
        // Simulate abort occurring right as HEAD finishes with 405
        ac.abort();
        return makeSafeResponse("", { url, status: 405 });
      }
      return makeSafeResponse("ok", { url, status: 200 });
    };

    const audits = await auditUrlsAccessibility(["https://example.com/portfolio"], ac.signal);
    assert.deepEqual(methods, ["HEAD"], "Expected fallback GET to be skipped once signal is aborted");
    assert.equal(audits[0]?.status, "unreachable");
  });

  it("inspectPublicWork aborts Jina Reader immediately and skips direct HTML fallback (<100ms)", async () => {
    const ac = new AbortController();
    let jinaAborted = false;
    let directHtmlCalls = 0;

    activeSafeFetchHandler = async (url, options) => {
      if (url.startsWith("https://r.jina.ai/")) {
        try {
          await abortableDelay(7_000, options?.signal);
          return makeSafeResponse("long markdown content", { url });
        } catch (err) {
          if (options?.signal?.aborted) jinaAborted = true;
          throw err;
        }
      }
      directHtmlCalls += 1;
      return makeSafeResponse("<html><body>Direct HTML</body></html>", { url });
    };

    const start = performance.now();
    setTimeout(() => ac.abort(), 20);
    await inspectPublicWork({ url: "https://portfolio.example.com/project", signal: ac.signal });
    const elapsed = performance.now() - start;

    assert.ok(elapsed < 100, `Expected inspectPublicWork to settle in <100ms, got ${Math.round(elapsed)}ms`);
    assert.equal(jinaAborted, true, "Expected Jina Reader fetch to abort");
    assert.equal(directHtmlCalls, 0, "Expected direct HTML fallback to be skipped after abort");
  });

  it("inspectPublicWork aborts GitHub PR search and skips file enrichment (<100ms)", async () => {
    const ac = new AbortController();
    let searchAborted = false;
    let fileCalls = 0;

    activeSafeFetchHandler = async (url, options) => {
      if (url.includes("/pulls/") && url.includes("/files")) {
        fileCalls += 1;
        return makeSafeResponse("[]", { url });
      }
      try {
        await abortableDelay(6_500, options?.signal);
        return makeSafeResponse(JSON.stringify({ total_count: 1, items: [] }), { url });
      } catch (err) {
        if (options?.signal?.aborted) searchAborted = true;
        throw err;
      }
    };

    const start = performance.now();
    setTimeout(() => ac.abort(), 20);
    await inspectPublicWork({ githubAuthor: "octocat", signal: ac.signal });
    const elapsed = performance.now() - start;

    assert.ok(elapsed < 100, `Expected GitHub inspectPublicWork to settle in <100ms, got ${Math.round(elapsed)}ms`);
    assert.equal(searchAborted, true, "Expected GitHub PR search fetch to abort");
    assert.equal(fileCalls, 0, "Expected PR file enrichment to be skipped after abort");
  });

  it("POST /api/materials aborts active Vision OCR calls, skips queued images, and settles in <150ms", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevTier = process.env.OFFERHUNT_DEFAULT_TIER;
    const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

    process.env.OPENAI_API_KEY = "test-vision-key";
    process.env.OFFERHUNT_DEFAULT_TIER = "pro";
    process.env.OFFERHUNT_AUTH_SECRET = "test-abort-materials-secret-32chars!!";

    const wid = `matabort${Date.now().toString(36)}0000000000`.slice(0, 24);
    createdWorkspaces.push(wid);
    const token = signWorkspaceToken(wid);

    const ac = new AbortController();
    let startedCalls = 0;
    let abortedCalls = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      startedCalls += 1;
      if (startedCalls === 4) {
        // Once all 4 concurrent Vision OCR calls are in flight, simulate client disconnect
        queueMicrotask(() => ac.abort());
      }
      try {
        await abortableDelay(45_000, init?.signal ?? undefined);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "OCR text" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      } catch (err) {
        if (init?.signal?.aborted) abortedCalls += 1;
        throw err;
      }
    }) as typeof fetch;

    try {
      const form = new FormData();
      for (let i = 1; i <= 5; i += 1) {
        form.append("files", makePngFile(`resume-${i}.png`, i));
      }

      const req = new Request("http://localhost/api/materials", {
        method: "POST",
        headers: {
          cookie: `oh_wid=${token}`,
          "x-forwarded-for": "10.10.0.99",
        },
        body: form,
        signal: ac.signal,
      });

      const start = performance.now();
      const res = await materialsPost(req);
      const elapsed = performance.now() - start;

      assert.equal(res.status, 499, "Expected 499 status when client disconnects during OCR");
      assert.ok(elapsed < 150, `Expected aborted POST /api/materials to settle in <150ms, got ${Math.round(elapsed)}ms`);
      assert.equal(startedCalls, 4, "Expected only the initial 4 concurrent files to start; queued file 5 must be skipped");
      assert.equal(abortedCalls, 4, "Expected all 4 active Vision OCR fetches to abort immediately");

      const store = await readStore(wid);
      assert.equal(store.materials.length, 0, "Expected no partial aborted materials persisted to workspace store");
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
      else process.env.OFFERHUNT_DEFAULT_TIER = prevTier;
      if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
      else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    }
  });

  it("agent tools (offer-hunter & toxic-mentor) forward AbortSignal to web helpers", async () => {
    activeSafeFetchHandler = async (url, options) => {
      await abortableDelay(5_000, options?.signal);
      return makeSafeResponse("{}", { url });
    };

    // 1. offer-hunter search_internet_offers tool
    const huntState = { rawOffers: [], aesthetics: {}, report: null };
    const huntTools = createOfferHuntTools(huntState);
    const searchTool = huntTools.find((t) => t.info.name === "search_internet_offers")!;
    const ac1 = new AbortController();
    setTimeout(() => ac1.abort(), 20);
    const t1 = performance.now();
    await assert.rejects(
      () => searchTool.execute({ query: "Frontend Engineer", limit: 4 }, {} as never, ac1.signal),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.ok(performance.now() - t1 < 100);

    // 2. toxic-mentor inspect_public_work & extract_and_audit_links tools
    const mentorState = {
      linkAudits: [],
      commit: null,
    };
    const mentorTools = createMentorTools(mentorState);
    const inspectTool = mentorTools.find((t) => t.info.name === "inspect_public_work")!;
    const auditTool = mentorTools.find((t) => t.info.name === "extract_and_audit_links")!;

    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 20);
    const t2 = performance.now();
    await assert.rejects(
      () => inspectTool.execute({ url: "https://example.com/demo" }, {} as never, ac2.signal),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.ok(performance.now() - t2 < 100);

    const ac3 = new AbortController();
    setTimeout(() => ac3.abort(), 20);
    const t3 = performance.now();
    await assert.rejects(
      () => auditTool.execute({ urls: ["https://example.com/demo"] }, {} as never, ac3.signal),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.ok(performance.now() - t3 < 100);
  });

  it("POST /api/import-jd aborts speculative resolveCompanyWebsiteUrl on LLM error without unhandled rejections", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
    process.env.OPENAI_API_KEY = "test-import-jd-key";
    process.env.OFFERHUNT_AUTH_SECRET = "test-abort-importjd-secret-32chars!!";

    const wid = `jdabort${Date.now().toString(36)}00000000000`.slice(0, 24);
    createdWorkspaces.push(wid);
    const token = signWorkspaceToken(wid);

    let clearbitAborted = false;
    let headProbesAborted = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("autocomplete.clearbit.com")) {
        try {
          await abortableDelay(3_000, init?.signal ?? undefined);
          return new Response("[]", { status: 200 });
        } catch (err) {
          if (init?.signal?.aborted) clearbitAborted = true;
          throw err;
        }
      }
      if (url.includes("/chat/completions")) {
        await abortableDelay(20, init?.signal ?? undefined);
        return new Response(JSON.stringify({ error: "upstream error" }), { status: 500 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    activeSafeFetchHandler = async (url, options) => {
      try {
        await abortableDelay(2_500, options?.signal);
        return makeSafeResponse("", { url, status: 200 });
      } catch (err) {
        if (options?.method === "HEAD" && options?.signal?.aborted) {
          headProbesAborted += 1;
        }
        throw err;
      }
    };

    try {
      const req = new Request("http://localhost/api/import-jd", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `oh_wid=${token}`,
          "x-forwarded-for": "10.10.0.101",
        },
        body: JSON.stringify({
          companyHint: "SpeculativeCo",
          jdText: "Backend Engineer building distributed systems in Go and TypeScript.",
        }),
      });

      const start = performance.now();
      const res = await importJdPost(req);
      const elapsed = performance.now() - start;
      // Give microtasks a tick to surface any unhandled rejection
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(res.status, 502);
      assert.ok(elapsed < 150, `Expected POST /api/import-jd to settle in <150ms, got ${Math.round(elapsed)}ms`);
      assert.equal(clearbitAborted, true, "Expected speculative Clearbit fetch to abort on LLM error");
      assert.equal(headProbesAborted, 3, "Expected all parallel speculative HEAD probes to abort on LLM error");
      assert.equal(unhandled.length, 0, "Expected zero unhandled rejections from speculative abort");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
      else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    }
  });
});
