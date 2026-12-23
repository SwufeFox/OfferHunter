import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Resolve Next.js `@/*` aliases and extensionless TypeScript imports in Node 22
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(REPO_ROOT, "src", specifier.slice(2));
      for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file://")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const makeMockStore = () => ({
  profile: {
    name: "Test Candidate",
    contact: "test@example.com",
    targetRoles: ["Backend Engineer"],
    avatarUrl: "",
    links: [],
    education: "B.S. Computer Science",
    summary: "",
    skills: [],
    facts: [],
    experiences: [],
    projects: [],
    updatedAt: 1000,
  },
  offers: [],
  generatedResumes: [],
  materials: [],
  chatMessages: [],
  rootMessages: [],
  updatedAt: 1000,
});

const makeLlmResponse = (overrides = {}) =>
  new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              company: "Acme Corp",
              role: "Senior Backend Engineer",
              location: "Remote",
              salary: "40k-60k",
              companyUrl: "",
              matchScore: 90,
              jdHighlights: ["Distributed systems"],
              missingGaps: ["None"],
              tailoringNotes: ["Focus on Go/Node"],
              candidateHighlight: "Systems engineer",
              oneLineIntro: "Built scalable services",
              projects: [],
              bossGreeting: "Hi, excited about this role.",
              greetingSteps: ["Reach out on platform"],
              coldEmailSubject: "Backend Engineer Application",
              coldEmailBody: "Hello team",
              applySteps: ["Apply via careers page"],
              ...overrides,
            }),
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

describe("resolveCompanyWebsiteUrl concurrency and priority", () => {
  let safeFetchMock;
  let resolveCompanyWebsiteUrl;

  it("probes .com, .ai, and .io concurrently and preserves .com > .ai > .io priority", async () => {
    class SafeUrlError extends Error {}
    safeFetchMock = mock.module("@/lib/security/safe-fetch", {
      namedExports: {
        SafeUrlError,
        safeFetch: (url, init) => globalThis.fetch(url, init),
        validateSafeUrl: async (url) => ({ url: new URL(url), addresses: ["93.184.216.34"] }),
      },
    });
    ({ resolveCompanyWebsiteUrl } = await import(
      `${pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/web-tools.ts")).href}?real=1`
    ));

    const originalFetch = globalThis.fetch;
    const probeStarts = new Map();
    const probeEnds = new Map();
    const t0 = performance.now();

    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("autocomplete.clearbit.com")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (init?.method === "HEAD") {
        probeStarts.set(url, performance.now() - t0);
        // Make .io faster than .ai to verify priority is NOT first-to-finish
        const waitMs = url.endsWith(".io/") ? 100 : 250;
        await delay(waitMs);
        probeEnds.set(url, performance.now() - t0);
        if (url.endsWith(".com/")) return new Response(null, { status: 404 });
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const start = performance.now();
      const result = await resolveCompanyWebsiteUrl("FastProbe");
      const elapsed = performance.now() - start;

      // Priority: .ai must win over .io even though .io responded faster
      assert.equal(result, "https://fastprobe.ai/");
      // Concurrency: all 3 probes (250ms, 250ms, 100ms) must overlap and finish well under serial sum (600ms)
      assert.ok(elapsed < 480, `Expected concurrent TLD probing (<480ms), got ${Math.round(elapsed)}ms`);
      assert.equal(probeStarts.size, 3, "Expected all three TLD probes (.com, .ai, .io) to run");

      const comStart = probeStarts.get("https://fastprobe.com/");
      const aiStart = probeStarts.get("https://fastprobe.ai/");
      const ioStart = probeStarts.get("https://fastprobe.io/");
      const comEnd = probeEnds.get("https://fastprobe.com/");
      assert.ok(aiStart < comEnd, "Expected .ai probe to start before .com probe finished");
      assert.ok(ioStart < comEnd, "Expected .io probe to start before .com probe finished");
      assert.ok(Math.abs(aiStart - comStart) < 100, "Expected .com and .ai probes to launch together");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves HTTPS and aggregator domain filtering during concurrent probes", async () => {

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("autocomplete.clearbit.com")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (init?.method === "HEAD") {
        if (url.endsWith(".com/")) {
          // Redirected to an aggregator host -> must be rejected
          const r = new Response(null, { status: 200 });
          Object.defineProperty(r, "url", { value: "https://www.linkedin.com/company/filterbrand" });
          return r;
        }
        if (url.endsWith(".ai/")) {
          // Redirected to non-HTTPS -> must be rejected
          const r = new Response(null, { status: 200 });
          Object.defineProperty(r, "url", { value: "http://filterbrand.ai/" });
          return r;
        }
        if (url.endsWith(".io/")) {
          return new Response(null, { status: 200 });
        }
      }
      return new Response(null, { status: 404 });
    };

    try {
      const result = await resolveCompanyWebsiteUrl("FilterBrand");
      assert.equal(result, "https://filterbrand.io/");
    } finally {
      globalThis.fetch = originalFetch;
      safeFetchMock?.restore();
    }
  });
});

describe("POST /api/import-jd concurrency and 10s styling cap", () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;
  // Mutable hooks controlled per test
  let readStoreImpl;
  let updateStoreImpl;
  let inspectPublicWorkImpl;
  let resolveCompanyWebsiteUrlImpl;
  let inspectEmployerWebsiteWithCssImpl;
  let POST;

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = "test-import-jd-signing-secret-32chars!";
  });

  after(() => {
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
  });

  it("sets up mocked route dependencies", async () => {
    const dbUrl = pathToFileURL(path.join(REPO_ROOT, "src/lib/storage/db.ts")).href;
    const publicWorkUrl = pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/public-work-inspector.ts")).href;
    const webToolsUrl = pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/web-tools.ts")).href;
    const visionUrl = pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/employer-vision.ts")).href;
    const [realDb, realVision] = await Promise.all([
      import(`${dbUrl}?real=1`),
      import(`${visionUrl}?real=1`),
    ]);

    mock.module(dbUrl, {
      namedExports: {
        ...realDb,
        readStore: (...args) => readStoreImpl(...args),
        updateStore: (...args) => updateStoreImpl(...args),
      },
    });
    mock.module(publicWorkUrl, {
      namedExports: {
        inspectPublicWork: (...args) => inspectPublicWorkImpl(...args),
      },
    });
    mock.module(webToolsUrl, {
      namedExports: {
        resolveCompanyWebsiteUrl: (...args) => resolveCompanyWebsiteUrlImpl(...args),
      },
    });
    mock.module(visionUrl, {
      namedExports: {
        ...realVision,
        inspectEmployerWebsiteWithCss: (...args) => inspectEmployerWebsiteWithCssImpl(...args),
      },
    });

    const routeMod = await import(
      pathToFileURL(path.join(REPO_ROOT, "src/app/api/import-jd/route.ts")).href
    );
    POST = routeMod.POST;
    assert.equal(typeof POST, "function");
  });

  it("runs readStore and inspectPublicWork concurrently and speculatively resolves company URL with LLM", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "http://mock-llm.local/v1";

    const t0 = performance.now();
    const events = {};
    const resolveCalls = [];
    let inspectCssOptions = null;

    readStoreImpl = async () => {
      events.readStoreStart = performance.now() - t0;
      await delay(250);
      events.readStoreEnd = performance.now() - t0;
      return makeMockStore();
    };

    inspectPublicWorkImpl = async () => {
      events.inspectPublicWorkStart = performance.now() - t0;
      await delay(250);
      events.inspectPublicWorkEnd = performance.now() - t0;
      return "Public JD excerpt for Acme Corp";
    };

    resolveCompanyWebsiteUrlImpl = async (companyName, postingUrl) => {
      resolveCalls.push({ companyName, postingUrl });
      events.resolveStart = performance.now() - t0;
      await delay(150);
      events.resolveEnd = performance.now() - t0;
      return "https://acme.com/";
    };

    inspectEmployerWebsiteWithCssImpl = async (url, opts) => {
      inspectCssOptions = opts;
      events.inspectStart = performance.now() - t0;
      await delay(30);
      events.inspectEnd = performance.now() - t0;
      return {
        dna: {
          vibe: "极简科技",
          primaryColor: "#112233",
          secondaryColor: "#445566",
          backgroundColor: "#ffffff",
          inkColor: "#111111",
          fontStyle: "sans",
          fontDetected: "Inter",
          copyTone: "克制专业",
          visualSignals: ["官网实测"],
          inspectedUrl: url,
          liveInspected: true,
        },
        customCss: "body { color: #111; }",
      };
    };

    updateStoreImpl = async (_wid, mutator) => {
      const store = makeMockStore();
      mutator(store);
      return store;
    };

    // Verify no uncancelled 10,000ms setTimeout timers are created (combineAbortSignal uses AbortSignal.timeout)
    const origSetTimeout = globalThis.setTimeout;
    const tenSecondTimers = new Set();
    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = origSetTimeout(fn, ms, ...args);
      if (ms === 10_000) tenSecondTimers.add(id);
      return id;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://mock-llm.local/v1/chat/completions") {
        events.llmStart = performance.now() - t0;
        await delay(250);
        events.llmEnd = performance.now() - t0;
        return makeLlmResponse({ company: "Acme Corp" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const req = new Request("http://localhost:3000/api/import-jd", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({
          platform: "公司官网",
          companyHint: "Acme Corp",
          jdUrl: "https://jobs.example.com/acme-swe",
          jdText: "Hiring Senior Backend Engineer",
        }),
      });

      const res = await POST(req);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.patch?.action, "upsert_offer", "Response must include upsert_offer patch");
      assert.ok(json.patch?.offer, "Response patch must include offer");
      assert.ok(typeof json.offerId === "string" && json.offerId.startsWith("off-jd-"), "Response must include offerId");
      assert.equal(json.patch.offer.companyUrl, "https://acme.com/");
      assert.equal(json.patch.offer.aestheticDna.liveInspected, true);
      assert.equal(inspectCssOptions?.generateCss, true);
      assert.ok(inspectCssOptions?.signal instanceof AbortSignal);
      assert.equal(inspectCssOptions.signal.aborted, false, "Matched speculative signal should not be aborted");

      // Assert readStore and inspectPublicWork overlapped (fails if serial >= 500ms)
      const overlapStart = Math.max(events.readStoreStart, events.inspectPublicWorkStart);
      const overlapEnd = Math.min(events.readStoreEnd, events.inspectPublicWorkEnd);
      assert.ok(overlapStart < overlapEnd, "Expected readStore and inspectPublicWork to overlap concurrently");
      assert.ok(events.llmStart < 450, `Expected pre-LLM parallel stage <450ms, got ${Math.round(events.llmStart)}ms`);

      // Assert speculative resolveCompanyWebsiteUrl + inspectEmployerWebsiteWithCss overlapped with /chat/completions
      assert.equal(resolveCalls.length, 1, "Expected speculative resolveCompanyWebsiteUrl result to be reused");
      assert.ok(
        events.resolveStart < events.llmEnd,
        "Expected resolveCompanyWebsiteUrl to start concurrently with /chat/completions",
      );
      assert.ok(
        events.inspectStart < events.llmEnd,
        `Expected inspectEmployerWebsiteWithCss to start before /chat/completions finished (inspectStart=${Math.round(events.inspectStart)}ms, llmEnd=${Math.round(events.llmEnd)}ms)`,
      );

      // Assert a timeout-combined AbortSignal was passed and remained active on early settle
      assert.notStrictEqual(
        inspectCssOptions?.signal,
        req.signal,
        "Expected a timeout-combined AbortSignal distinct from req.signal",
      );
      assert.equal(
        inspectCssOptions?.signal?.aborted,
        false,
        "Expected combined signal to remain non-aborted on early settle",
      );
      // Assert no legacy 10,000ms setTimeout timer was used
      assert.equal(tenSecondTimers.size, 0, "Expected combineAbortSignal instead of manual 10,000ms setTimeout");
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it("overlaps speculative website inspection with /chat/completions and removes serial latency", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "http://mock-llm.local/v1";

    const resolveDelayMs = 40;
    const inspectDelayMs = 420;
    const llmDelayMs = 460;
    const serialBaselineMs = llmDelayMs + inspectDelayMs; // Old waterfall waited for LLM before starting inspection

    const t0 = performance.now();
    const events = {};
    const inspectCalls = [];

    readStoreImpl = async () => makeMockStore();
    inspectPublicWorkImpl = async () => "";
    resolveCompanyWebsiteUrlImpl = async () => {
      events.resolveStart = performance.now() - t0;
      await delay(resolveDelayMs);
      events.resolveEnd = performance.now() - t0;
      return "https://acme.com/";
    };
    inspectEmployerWebsiteWithCssImpl = async (url, opts) => {
      inspectCalls.push({ url, signal: opts?.signal });
      events.inspectStart = performance.now() - t0;
      await delay(inspectDelayMs);
      events.inspectEnd = performance.now() - t0;
      return {
        dna: {
          vibe: "极简科技",
          primaryColor: "#112233",
          secondaryColor: "#445566",
          backgroundColor: "#ffffff",
          inkColor: "#111111",
          fontStyle: "sans",
          fontDetected: "Inter",
          copyTone: "克制专业",
          visualSignals: ["官网实测"],
          inspectedUrl: url,
          liveInspected: true,
        },
        customCss: "body { color: #111; }",
      };
    };
    updateStoreImpl = async (_wid, mutator) => {
      const store = makeMockStore();
      mutator(store);
      return store;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://mock-llm.local/v1/chat/completions") {
        events.llmStart = performance.now() - t0;
        await delay(llmDelayMs);
        events.llmEnd = performance.now() - t0;
        // Return normalized-equivalent parsed.companyUrl (no trailing slash, with www.)
        return makeLlmResponse({ company: "Acme Corp", companyUrl: "https://www.acme.com" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const start = performance.now();
      const req = new Request("http://localhost:3000/api/import-jd", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({
          platform: "公司官网",
          jdUrl: "https://jobs.example.com/acme-swe",
          jdText: "Acme Corp is hiring.",
        }),
      });

      const res = await POST(req);
      const parallelElapsedMs = performance.now() - start;

      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.patch?.offer?.aestheticDna?.liveInspected, true);
      assert.equal(inspectCalls.length, 1, "Expected matched speculative inspection to be reused once");
      assert.equal(inspectCalls[0].signal?.aborted, false, "Reused speculative signal must remain active");

      // Prove inspectEmployerWebsiteWithCss started before /chat/completions finished
      assert.ok(
        events.inspectStart < events.llmEnd,
        `Expected inspectStart (${Math.round(events.inspectStart)}ms) < llmEnd (${Math.round(events.llmEnd)}ms)`,
      );
      // Prove total elapsed time reflects parallel overlap rather than serial sum
      assert.ok(
        parallelElapsedMs < serialBaselineMs - 150,
        `Expected parallel overlap (<${serialBaselineMs - 150}ms vs serial baseline ${serialBaselineMs}ms), got ${Math.round(parallelElapsedMs)}ms`,
      );
      console.log(
        `[benchmark] import-jd matched speculative path: serial_baseline=${serialBaselineMs}ms parallel_actual=${Math.round(parallelElapsedMs)}ms saved=${Math.round(serialBaselineMs - parallelElapsedMs)}ms`,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("caps inspectEmployerWebsiteWithCss at 10,000ms, aborts its signal, and falls back to neutralAesthetic", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "http://mock-llm.local/v1";

    readStoreImpl = async () => makeMockStore();
    inspectPublicWorkImpl = async () => "";
    resolveCompanyWebsiteUrlImpl = async () => "https://slow-employer.com/";

    // Simulate a 20,000ms styling call (ref'd like an active socket) that respects opts.signal
    let slowTimer;
    let observedSignal = null;
    inspectEmployerWebsiteWithCssImpl = async (url, opts) =>
      new Promise((resolve, reject) => {
        observedSignal = opts?.signal ?? null;
        if (observedSignal?.aborted) {
          reject(observedSignal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => {
          if (slowTimer) clearTimeout(slowTimer);
          reject(observedSignal.reason ?? new DOMException("Aborted", "AbortError"));
        };
        observedSignal?.addEventListener("abort", onAbort, { once: true });
        slowTimer = setTimeout(() => {
          observedSignal?.removeEventListener("abort", onAbort);
          resolve({
            dna: {
              vibe: "should-not-win",
              primaryColor: "#000000",
              secondaryColor: "#000000",
              backgroundColor: "#000000",
              inkColor: "#ffffff",
              fontStyle: "sans",
              fontDetected: "",
              copyTone: "",
              visualSignals: [],
              inspectedUrl: url,
              liveInspected: true,
            },
            customCss: "body { background: red; }",
          });
        }, 20_000);
      });

    updateStoreImpl = async (_wid, mutator) => {
      const store = makeMockStore();
      mutator(store);
      return store;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://mock-llm.local/v1/chat/completions") {
        return makeLlmResponse({ company: "Slow Employer" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const req = new Request("http://localhost:3000/api/import-jd", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({
          platform: "BOSS直聘",
          jdText: "Slow Employer is hiring an engineer.",
        }),
      });

      const start = performance.now();
      const res = await POST(req);
      const elapsed = performance.now() - start;

      assert.equal(res.status, 200);
      // Must settle around 10,000ms, never waiting for the 20,000ms styling promise
      assert.ok(elapsed >= 9_800 && elapsed < 12_000, `Expected ~10s styling cap, got ${Math.round(elapsed)}ms`);
      assert.ok(observedSignal instanceof AbortSignal, "Expected AbortSignal passed to inspectEmployerWebsiteWithCss");
      assert.equal(observedSignal.aborted, true, "Expected downstream inspection signal to abort at 10s cap");
      assert.equal(observedSignal.reason?.name, "TimeoutError", "Expected downstream abort reason to be TimeoutError");

      const json = await res.json();
      assert.equal(json.patch?.action, "upsert_offer");
      assert.ok(json.patch?.offer && json.offerId);
      const offer = json.patch.offer;
      assert.equal(offer.companyUrl, "https://slow-employer.com/");
      assert.equal(offer.aestheticDna.liveInspected, false);
      assert.deepEqual(offer.aestheticDna.visualSignals, ["使用标准清爽排版"]);
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
      globalThis.fetch = originalFetch;
    }
  });

  it("re-resolves company URL, aborts stale speculative inspection, and inspects discovered URL once when parsed company differs from companyHint", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "http://mock-llm.local/v1";

    const resolveCalls = [];
    const inspectCalls = [];
    let staleTimer;
    readStoreImpl = async () => makeMockStore();
    inspectPublicWorkImpl = async () => "";
    resolveCompanyWebsiteUrlImpl = async (companyName, postingUrl) => {
      resolveCalls.push({ companyName, postingUrl });
      return companyName === "RealParsedCo" ? "https://realparsedco.com/" : "https://wronghint.com/";
    };
    inspectEmployerWebsiteWithCssImpl = async (url, opts) => {
      inspectCalls.push({ url, signal: opts?.signal });
      if (url === "https://wronghint.com/") {
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            if (staleTimer) clearTimeout(staleTimer);
            reject(opts?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          };
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          staleTimer = setTimeout(() => resolve({ dna: { liveInspected: true }, customCss: null }), 5_000);
          staleTimer.unref?.();
        });
      }
      return {
        dna: {
          vibe: "ok",
          primaryColor: "#112233",
          secondaryColor: "#445566",
          backgroundColor: "#ffffff",
          inkColor: "#111111",
          fontStyle: "sans",
          fontDetected: "",
          copyTone: "",
          visualSignals: [],
          inspectedUrl: url,
          liveInspected: true,
        },
        customCss: null,
      };
    };
    updateStoreImpl = async (_wid, mutator) => {
      const store = makeMockStore();
      mutator(store);
      return store;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://mock-llm.local/v1/chat/completions") {
        await delay(80);
        return makeLlmResponse({ company: "RealParsedCo" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const start = performance.now();
      const req = new Request("http://localhost:3000/api/import-jd", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({
          platform: "BOSS直聘",
          companyHint: "WrongHint",
          jdText: "RealParsedCo is hiring.",
        }),
      });

      const res = await POST(req);
      const elapsed = performance.now() - start;
      assert.equal(res.status, 200);
      assert.ok(elapsed < 2_000, `Expected aborted speculative mismatch to settle quickly, got ${Math.round(elapsed)}ms`);
      const json = await res.json();
      assert.equal(json.patch?.action, "upsert_offer");
      assert.equal(json.patch.offer.companyUrl, "https://realparsedco.com/");
      assert.deepEqual(
        resolveCalls.map((c) => c.companyName),
        ["WrongHint", "RealParsedCo"],
      );
      const speculativeCall = inspectCalls.find((c) => c.url === "https://wronghint.com/");
      const fallbackCalls = inspectCalls.filter((c) => c.url === "https://realparsedco.com/");
      assert.ok(speculativeCall, "Expected speculative inspection to have started for hint URL");
      assert.equal(speculativeCall.signal?.aborted, true, "Expected stale speculative AbortSignal to be aborted");
      assert.equal(fallbackCalls.length, 1, "Expected inspectEmployerWebsiteWithCss to run once for discovered URL");
      assert.equal(fallbackCalls[0].signal?.aborted, false);
    } finally {
      if (staleTimer) clearTimeout(staleTimer);
      globalThis.fetch = originalFetch;
    }
  });

  it("aborts speculative inspection and runs fallback once when parsed.companyUrl points to a different domain", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "http://mock-llm.local/v1";

    const inspectCalls = [];
    let staleTimer;
    readStoreImpl = async () => makeMockStore();
    inspectPublicWorkImpl = async () => "";
    resolveCompanyWebsiteUrlImpl = async () => "https://board-hint.com/";
    inspectEmployerWebsiteWithCssImpl = async (url, opts) => {
      inspectCalls.push({ url, signal: opts?.signal });
      if (url === "https://board-hint.com/") {
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            if (staleTimer) clearTimeout(staleTimer);
            reject(opts?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          };
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          staleTimer = setTimeout(() => resolve({ dna: { liveInspected: true }, customCss: null }), 5_000);
          staleTimer.unref?.();
        });
      }
      return {
        dna: {
          vibe: "discovered",
          primaryColor: "#223344",
          secondaryColor: "#556677",
          backgroundColor: "#ffffff",
          inkColor: "#111111",
          fontStyle: "sans",
          fontDetected: "Inter",
          copyTone: "专业",
          visualSignals: ["官网实测"],
          inspectedUrl: url,
          liveInspected: true,
        },
        customCss: "body { color: #223344; }",
      };
    };
    updateStoreImpl = async (_wid, mutator) => {
      const store = makeMockStore();
      mutator(store);
      return store;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://mock-llm.local/v1/chat/completions") {
        await delay(80);
        return makeLlmResponse({ company: "DiscoveredCo", companyUrl: "https://discoveredco.ai/" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const start = performance.now();
      const req = new Request("http://localhost:3000/api/import-jd", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({
          platform: "公司官网",
          jdUrl: "https://jobs.example.com/posting-123",
          jdText: "DiscoveredCo is hiring.",
        }),
      });

      const res = await POST(req);
      const elapsed = performance.now() - start;
      assert.equal(res.status, 200);
      assert.ok(elapsed < 2_000, `Expected domain mismatch fallback to settle quickly, got ${Math.round(elapsed)}ms`);
      const json = await res.json();
      assert.equal(json.patch?.offer?.companyUrl, "https://discoveredco.ai/");
      assert.equal(json.patch?.offer?.aestheticDna?.inspectedUrl, "https://discoveredco.ai/");

      const speculativeCall = inspectCalls.find((c) => c.url === "https://board-hint.com/");
      const fallbackCalls = inspectCalls.filter((c) => c.url === "https://discoveredco.ai/");
      assert.ok(speculativeCall, "Expected speculative inspection to start for initial resolved URL");
      assert.equal(speculativeCall.signal?.aborted, true, "Expected speculative AbortSignal to be aborted on domain mismatch");
      assert.equal(fallbackCalls.length, 1, "Expected fallback inspection to run once for discovered URL");
    } finally {
      if (staleTimer) clearTimeout(staleTimer);
      globalThis.fetch = originalFetch;
    }
  });

  it("aborts in-flight speculative inspection immediately on non-2xx or invalid-JSON LLM responses", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "http://mock-llm.local/v1";

    for (const scenario of [
      {
        name: "non-2xx LLM response",
        expectedStatus: 502,
        makeResponse: () => new Response("upstream error", { status: 503 }),
      },
      {
        name: "invalid-JSON LLM response",
        expectedStatus: 422,
        makeResponse: () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: "{not valid json" } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
    ]) {
      let staleTimer;
      let observedSignal = null;
      readStoreImpl = async () => makeMockStore();
      inspectPublicWorkImpl = async () => "";
      resolveCompanyWebsiteUrlImpl = async () => "https://inflight-speculative.com/";
      inspectEmployerWebsiteWithCssImpl = async (_url, opts) => {
        observedSignal = opts?.signal ?? null;
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            if (staleTimer) clearTimeout(staleTimer);
            reject(opts?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          };
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          staleTimer = setTimeout(() => resolve({ dna: { liveInspected: true }, customCss: null }), 5_000);
          staleTimer.unref?.();
        });
      };

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "http://mock-llm.local/v1/chat/completions") {
          await delay(80);
          return scenario.makeResponse();
        }
        throw new Error(`Unexpected fetch: ${url}`);
      };

      try {
        const start = performance.now();
        const req = new Request("http://localhost:3000/api/import-jd", {
          method: "POST",
          headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
          body: JSON.stringify({
            platform: "公司官网",
            companyHint: "InflightCo",
            jdText: "InflightCo is hiring.",
          }),
        });

        const res = await POST(req);
        const elapsed = performance.now() - start;
        assert.equal(res.status, scenario.expectedStatus, `Expected HTTP ${scenario.expectedStatus} for ${scenario.name}`);
        assert.ok(
          elapsed < 2_000,
          `Expected ${scenario.name} to return immediately without waiting for speculative inspection, got ${Math.round(elapsed)}ms`,
        );
        assert.ok(observedSignal instanceof AbortSignal, `Expected speculative inspection signal for ${scenario.name}`);
        assert.equal(
          observedSignal.aborted,
          true,
          `Expected in-flight speculative AbortSignal to be aborted before returning on ${scenario.name}`,
        );
      } finally {
        if (staleTimer) clearTimeout(staleTimer);
        globalThis.fetch = originalFetch;
      }
    }
  });
});
