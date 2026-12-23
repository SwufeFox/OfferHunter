import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { POST as buildResumePost } from "@/app/api/build-resume/route";
import { POST as designResumePost } from "@/app/api/design-resume/route";
import { POST as editResumePost } from "@/app/api/edit-resume/route";
import { POST as huntPost } from "@/app/api/hunt/route";
import { POST as importJdPost } from "@/app/api/import-jd/route";
import { POST as mentorPost } from "@/app/api/mentor/route";
import { POST as tailorOfferPost } from "@/app/api/tailor-offer/route";
import {
  combineAbortSignal,
  createRouteAbortController,
  isTimeoutError,
} from "@/lib/abort-signal";
import { guard } from "@/lib/agent-loop-dsl/dsl";
import {
  createOfferHuntTools,
  offerHunterProgram,
  type OfferHuntState,
} from "@/lib/programs/offer-hunter";
import {
  createMentorTools,
  toxicMentorProgram,
  type MentorRunState,
} from "@/lib/programs/toxic-mentor";
import { resetLocalRateLimitStore } from "@/lib/security/rate-limit";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import {
  deleteStore,
  readStore,
  writeStore,
  type OfferHuntDatabase,
} from "@/lib/storage/db";
import { runChatGptStyleJobSearch } from "@/lib/tools/chatgpt-job-search";
import {
  closeWebsiteCapturePool,
  getWebsiteCapturePoolStats,
} from "@/lib/tools/website-capture";
import { createOpenAIWorld } from "@/lib/world/openai-world";

const CREATED_WORKSPACES: string[] = [];

function makeWid(suffix: string): string {
  const wid = `aborttest${suffix.padStart(16, "0").slice(0, 16)}`;
  if (!CREATED_WORKSPACES.includes(wid)) CREATED_WORKSPACES.push(wid);
  return wid;
}

function cookieFor(wid: string): string {
  return buildWorkspaceCookieHeader({ workspaceId: wid, isNew: true })!.split(";")[0]!;
}

function seedDb(): OfferHuntDatabase {
  return {
    profile: {
      name: "Alex Chen",
      contact: "alex@example.com",
      education: "B.S. Computer Science",
      avatarUrl: "",
      targetRoles: ["Backend Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/alex" }],
      skills: ["TypeScript", "Node.js", "PostgreSQL"],
      experiences: [
        {
          id: "exp-1",
          company: "Starter Labs",
          role: "Backend Intern",
          period: "2025.06-2025.09",
          projectName: "Realtime Queue",
          situation: "High latency jobs",
          task: "Reduce tail latency",
          action: ["Built worker pool", "Added backpressure"],
          result: "Cut p99 by 40%",
          gaps: [],
        },
      ],
      facts: [],
      preferences: [],
      completeness: 75,
      missingSlots: [],
      updatedAt: 1000,
    },
    materials: [],
    dialog: [],
    generatedResumes: [
      {
        id: "res-test-1",
        targetRole: "Backend Engineer",
        style: "offerhunter",
        highlight: "Systems Engineer",
        html: "<!doctype html><html><body><h1>Alex Chen</h1></body></html>",
        markdown:
          "# Alex Chen\n- 亮点：Backend Engineer\n## 核心经历\n### Starter Labs｜Backend Intern｜2025\n#### Realtime Queue\n- **背景**：High latency\n- **行动**：Built worker pool\n- **结果**：Cut p99 by 40%",
        latex: "",
        createdAt: 1000,
      },
    ],
    offers: [
      {
        id: "offer-test-1",
        company: "Acme AI",
        role: "Backend Engineer",
        location: "Shanghai",
        source: "Web",
        sourceKind: "posting",
        tier: "A",
        matchScore: 88,
        missingGaps: [],
        jdHighlights: ["TypeScript", "Distributed Systems"],
        sourceUrl: "https://zhipin.com/job_detail/123",
        companyUrl: "",
        aestheticDna: {
          vibe: "Clean",
          primaryColor: "#234061",
          secondaryColor: "#495d71",
          backgroundColor: "#ffffff",
          inkColor: "#192431",
          fontStyle: "sans",
          fontDetected: "Inter",
          copyTone: "direct",
          visualSignals: [],
          inspectedUrl: "",
          liveInspected: false,
        },
        tailoredResume: {
          adaptationNotes: [],
          highlight: "",
          oneLineIntro: "",
          projects: [],
          markdown: "",
          html: "",
        },
        outreach: {
          bossGreeting: "",
          coldEmailSubject: "",
          coldEmailBody: "",
          applyChannel: "Web",
        },
        packageReady: false,
        stage: "saved",
        notes: "",
        savedAt: 1000,
        updatedAt: 1000,
        huntQuery: "Backend Engineer",
      },
    ],
    latestPlaybook: null,
  };
}

function createAbortableHangingFetch(onStart?: (signal: AbortSignal | null | undefined) => void) {
  return async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal;
    onStart?.(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      // Simulate an active socket keeping the event loop alive until aborted
      const keepAlive = setTimeout(() => {
        reject(new Error("Mock fetch safety timeout exceeded"));
      }, 30_000);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(keepAlive);
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        },
        { once: true },
      );
    });
  };
}

async function readAllSseText(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

describe("Abort signal propagation, server timeouts, and run-slot locks", () => {
  const savedEnv = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    LLM_TURN_TIMEOUT_MS: process.env.LLM_TURN_TIMEOUT_MS,
    LLM_STREAM_TIMEOUT_MS: process.env.LLM_STREAM_TIMEOUT_MS,
    WEBSITE_STYLING_TIMEOUT_MS: process.env.WEBSITE_STYLING_TIMEOUT_MS,
    CAPTURE_MAX_CONCURRENCY: process.env.CAPTURE_MAX_CONCURRENCY,
    CAPTURE_IDLE_TIMEOUT_MS: process.env.CAPTURE_IDLE_TIMEOUT_MS,
    OFFERHUNT_DEFAULT_TIER: process.env.OFFERHUNT_DEFAULT_TIER,
    OFFERHUNT_INVITE_CODES: process.env.OFFERHUNT_INVITE_CODES,
    OFFERHUNT_AUTH_SECRET: process.env.OFFERHUNT_AUTH_SECRET,
  };

  beforeEach(() => {
    resetLocalRateLimitStore();
    process.env.OPENAI_API_KEY = "test-api-key";
    process.env.OPENAI_BASE_URL = "http://mock-llm.local/v1";
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.LLM_TURN_TIMEOUT_MS;
    delete process.env.LLM_STREAM_TIMEOUT_MS;
    delete process.env.WEBSITE_STYLING_TIMEOUT_MS;
    delete process.env.CAPTURE_MAX_CONCURRENCY;
    delete process.env.CAPTURE_IDLE_TIMEOUT_MS;
    delete process.env.OFFERHUNT_INVITE_CODES;
    process.env.OFFERHUNT_DEFAULT_TIER = "ultra";
    process.env.OFFERHUNT_AUTH_SECRET = "test-abort-timeout-signing-secret-32chars!";
  });

  after(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLocalRateLimitStore();
    await closeWebsiteCapturePool();
    for (const wid of CREATED_WORKSPACES) {
      await deleteStore(wid).catch(() => undefined);
      await rm(path.join(process.cwd(), ".offerhunt-data", "workspaces", wid), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }
  });

  it("combineAbortSignal and createRouteAbortController fire on timeout and caller abort", async () => {
    const timeoutOnly = combineAbortSignal(35);
    assert.equal(timeoutOnly.aborted, false);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(timeoutOnly.aborted, true);
    assert.equal(isTimeoutError(timeoutOnly.reason), true);

    const caller = new AbortController();
    const combined = combineAbortSignal(5000, caller.signal);
    assert.equal(combined.aborted, false);
    caller.abort(new DOMException("cancelled", "AbortError"));
    assert.equal(combined.aborted, true);
    assert.equal(isTimeoutError(combined.reason), false);

    const reqCtrl = new AbortController();
    const routeAbort = createRouteAbortController(reqCtrl.signal);
    assert.equal(routeAbort.signal.aborted, false);
    reqCtrl.abort();
    assert.equal(routeAbort.signal.aborted, true);
    routeAbort.cleanup();
  });

  it("createOpenAIWorld.llm aborts stalled upstream fetch at server timeout even without caller signal", async () => {
    process.env.LLM_TURN_TIMEOUT_MS = "55";
    const originalFetch = globalThis.fetch;
    let receivedSignal: AbortSignal | null | undefined;
    globalThis.fetch = createAbortableHangingFetch((sig) => {
      receivedSignal = sig;
    }) as typeof fetch;

    try {
      const world = createOpenAIWorld({
        apiKey: "test-key",
        baseUrl: "http://mock-llm.local/v1",
        modelId: "test-model",
        tools: [],
      });

      const started = Date.now();
      await assert.rejects(
        () =>
          world.llm({
            system: "sys",
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }],
          }),
        (err: unknown) => isTimeoutError(err),
      );
      const elapsed = Date.now() - started;
      assert.ok(receivedSignal instanceof AbortSignal, "Expected composite AbortSignal on fetch");
      assert.equal(receivedSignal.aborted, true);
      assert.ok(elapsed < 1000, `Expected fast server timeout, got ${elapsed}ms`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("aborting signal stops offerHunterProgram, toxicMentorProgram, and forwards signal in createOfferHuntTools", async () => {
    const originalFetch = globalThis.fetch;
    let huntLlmCalls = 0;
    let mentorLlmCalls = 0;
    const huntAbort = new AbortController();

    try {
      // 1. offerHunterProgram stops before turn 2 when signal aborts during turn 1
      const huntState: OfferHuntState = {
        rawOffers: [
          {
            company: "SlowSite",
            role: "SWE",
            location: "Remote",
            source: "Web",
            sourceKind: "posting",
            sourceUrl: "https://example.com/job",
            companyUrl: "https://example.com",
            snippet: "desc",
            tags: [],
          },
        ],
        aesthetics: {},
        report: null,
      };
      const huntTools = createOfferHuntTools(huntState);

      // Verify inspect_employer_aesthetic forwards AbortSignal and does not swallow aborts
      const inspectTool = huntTools.find((t) => t.info.name === "inspect_employer_aesthetic")!;
      const preAborted = new AbortController();
      preAborted.abort(new DOMException("User aborted", "AbortError"));
      await assert.rejects(
        () => inspectTool.execute({ offerIndex: 0 }, { assistant: {} as never, messages: [] }, preAborted.signal),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(
        Object.keys(huntState.aesthetics).length,
        0,
        "Aborted inspect must not fall back to neutralAesthetic",
      );

      globalThis.fetch = (async () => {
        huntLlmCalls++;
        if (huntLlmCalls === 1) {
          huntAbort.abort(new DOMException("Client gone", "AbortError"));
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc-1",
                        type: "function",
                        function: { name: "inspect_employer_aesthetic", arguments: JSON.stringify({ offerIndex: 0 }) },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error("Should not reach turn 2");
      }) as typeof fetch;

      const huntWorld = createOpenAIWorld({
        apiKey: "test-key",
        baseUrl: "http://mock-llm.local/v1",
        modelId: "test-model",
        tools: huntTools,
      });
      await assert.rejects(
        () => offerHunterProgram("hunt task", { io: guard(huntWorld, { fuel: 10 }), signal: huntAbort.signal }),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(huntLlmCalls, 1, "offerHunterProgram must stop before turn 2 after abort");

      // 2. toxicMentorProgram stops before turn 2 when signal aborts during turn 1
      const mentorAbort = new AbortController();
      globalThis.fetch = (async () => {
        mentorLlmCalls++;
        if (mentorLlmCalls === 1) {
          mentorAbort.abort(new DOMException("Client gone", "AbortError"));
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc-m1",
                        type: "function",
                        function: { name: "save_agent_markdown", arguments: JSON.stringify({ markdown: "notes" }) },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error("Should not reach mentor turn 2");
      }) as typeof fetch;

      const mentorState: MentorRunState = { linkAudits: [], commit: null };
      const mentorWorld = createOpenAIWorld({
        apiKey: "test-key",
        baseUrl: "http://mock-llm.local/v1",
        modelId: "test-model",
        tools: createMentorTools(mentorState),
      });
      await assert.rejects(
        () => toxicMentorProgram("mentor task", { io: guard(mentorWorld, { fuel: 10 }), signal: mentorAbort.signal }),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(mentorLlmCalls, 1, "toxicMentorProgram must stop before turn 2 after abort");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("runChatGptStyleJobSearch forwards AbortSignal and stops before DeepSeek search on abort", async () => {
    process.env.DEEPSEEK_API_KEY = "ds-test-key";
    const originalFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    const controller = new AbortController();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calledUrls.push(url);
      // Abort during the query-planning LLM call
      if (url.includes("/chat/completions")) {
        setTimeout(() => controller.abort(new DOMException("Aborted", "AbortError")), 15);
        return createAbortableHangingFetch()(input, init);
      }
      throw new Error(`Unexpected subsequent fetch after abort: ${url}`);
    }) as typeof fetch;

    try {
      await assert.rejects(
        () =>
          runChatGptStyleJobSearch({
            searchQuery: "Backend Engineer",
            companyScale: "all",
            db: seedDb(),
            targetCompanies: [],
            excludeCompanies: [],
            apiKey: "test-key",
            baseUrl: "http://mock-llm.local/v1",
            model: "test-model",
            signal: controller.signal,
          }),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(calledUrls.length, 1, "Only the initial query-planning fetch should have been started");
      assert.ok(calledUrls[0]!.includes("/chat/completions"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("POST /api/hunt and POST /api/mentor enforce run-slot 429, cancel on abort/stream-cancel, and skip updateStore", async () => {
    const widHunt = makeWid("hunt1");
    const widMentor = makeWid("mentor1");
    await writeStore(widHunt, seedDb());
    await writeStore(widMentor, seedDb());

    const originalFetch = globalThis.fetch;
    let huntFetchSignal: AbortSignal | null | undefined;
    let mentorFetchSignal: AbortSignal | null | undefined;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("多角度猎寻")) {
        return createAbortableHangingFetch((sig) => {
          huntFetchSignal = sig;
        })(input, init);
      }
      return createAbortableHangingFetch((sig) => {
        mentorFetchSignal = sig;
      })(input, init);
    }) as typeof fetch;

    try {
      // 1. Hunt: start first request, verify second overlapping request gets 429, then abort first
      const huntAbort1 = new AbortController();
      const huntRes1 = await huntPost(
        new Request("http://localhost:3000/api/hunt", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie: cookieFor(widHunt) },
          body: JSON.stringify({ searchQuery: "Backend Engineer" }),
          signal: huntAbort1.signal,
        }),
      );
      assert.equal(huntRes1.status, 200);

      // Overlapping second request for the same workspace -> HTTP 429
      const huntRes2 = await huntPost(
        new Request("http://localhost:3000/api/hunt", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie: cookieFor(widHunt) },
          body: JSON.stringify({ searchQuery: "Backend Engineer" }),
        }),
      );
      assert.equal(huntRes2.status, 429);
      const busyBody = (await huntRes2.json()) as { code?: string };
      assert.equal(busyBody.code, "RUN_IN_PROGRESS");

      // Wait briefly for start() to reach fetch, then abort req.signal
      await new Promise((r) => setTimeout(r, 30));
      huntAbort1.abort(new DOMException("Client disconnected", "AbortError"));
      await readAllSseText(huntRes1);
      assert.equal(huntFetchSignal?.aborted, true, "Hunt upstream fetch must be aborted on req.signal abort");

      // Store should remain untouched (still 1 seeded offer)
      const afterHuntStore = await readStore(widHunt);
      assert.equal(afterHuntStore.offers.length, 1);

      // Subsequent request succeeds immediately (slot released)
      const huntAbort3 = new AbortController();
      const huntRes3 = await huntPost(
        new Request("http://localhost:3000/api/hunt", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie: cookieFor(widHunt) },
          body: JSON.stringify({ searchQuery: "Backend Engineer" }),
          signal: huntAbort3.signal,
        }),
      );
      assert.equal(huntRes3.status, 200, "Slot must be free immediately after previous request aborted");
      await huntRes3.body?.cancel();

      // 2. Mentor: verify SSE ReadableStream.cancel() aborts LLM fetch, skips updateStore, and frees slot
      const mentorRes1 = await mentorPost(
        new Request("http://localhost:3000/api/mentor", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie: cookieFor(widMentor) },
          body: JSON.stringify({ userMessage: "Review my resume" }),
        }),
      );
      assert.equal(mentorRes1.status, 200);

      // Overlapping request gets 429
      const mentorBusy = await mentorPost(
        new Request("http://localhost:3000/api/mentor", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie: cookieFor(widMentor) },
          body: JSON.stringify({ userMessage: "Review again" }),
        }),
      );
      assert.equal(mentorBusy.status, 429);

      await new Promise((r) => setTimeout(r, 30));
      await mentorRes1.body?.cancel();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mentorFetchSignal?.aborted, true, "Mentor upstream fetch must abort on stream cancel()");

      const afterMentorStore = await readStore(widMentor);
      assert.equal(afterMentorStore.dialog.length, 0, "Aborted mentor run must not write to store");

      // Slot is immediately reusable
      const mentorRes2 = await mentorPost(
        new Request("http://localhost:3000/api/mentor", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie: cookieFor(widMentor) },
          body: JSON.stringify({ userMessage: "Retry after cancel" }),
        }),
      );
      assert.equal(mentorRes2.status, 200);
      await mentorRes2.body?.cancel();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("all five direct LLM routes abort stalled upstream fetches on server timeout and release run slots", async () => {
    process.env.LLM_TURN_TIMEOUT_MS = "60";
    process.env.LLM_STREAM_TIMEOUT_MS = "60";

    const wid = makeWid("direct1");
    await writeStore(wid, seedDb());
    const cookie = cookieFor(wid);
    const originalFetch = globalThis.fetch;

    const observedSignals: AbortSignal[] = [];
    globalThis.fetch = createAbortableHangingFetch((sig) => {
      if (sig) observedSignals.push(sig);
    }) as typeof fetch;

    try {
      // 1. POST /api/build-resume (SSE)
      const buildRes = await buildResumePost(
        new Request("http://localhost:3000/api/build-resume", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ targetRole: "Backend Engineer" }),
        }),
      );
      assert.equal(buildRes.status, 200);
      const buildSse = await readAllSseText(buildRes);
      assert.ok(buildSse.includes("event: error") && buildSse.includes("超时"), `Unexpected build-resume SSE: ${buildSse}`);

      // 2. POST /api/edit-resume (SSE)
      const editRes = await editResumePost(
        new Request("http://localhost:3000/api/edit-resume", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ resumeId: "res-test-1", instruction: "Make it shorter" }),
        }),
      );
      assert.equal(editRes.status, 200);
      const editSse = await readAllSseText(editRes);
      assert.ok(editSse.includes("event: error") && editSse.includes("超时"), `Unexpected edit-resume SSE: ${editSse}`);

      // 3. POST /api/tailor-offer (JSON)
      const tailorRes = await tailorOfferPost(
        new Request("http://localhost:3000/api/tailor-offer", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ offerId: "offer-test-1" }),
        }),
      );
      assert.equal(tailorRes.status, 504);
      const tailorJson = (await tailorRes.json()) as { error?: string };
      assert.ok(tailorJson.error?.includes("超时"));

      // 4. POST /api/import-jd (JSON)
      const importRes = await importJdPost(
        new Request("http://localhost:3000/api/import-jd", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ jdText: "Acme hiring Backend Engineer" }),
        }),
      );
      assert.equal(importRes.status, 504);
      const importJson = (await importRes.json()) as { error?: string };
      assert.ok(importJson.error?.includes("超时"));

      // 5. POST /api/design-resume (SSE, primary CSS stream fetch)
      const designRes = await designResumePost(
        new Request("http://localhost:3000/api/design-resume", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ resumeId: "res-test-1", prompt: "minimal editorial monochrome" }),
        }),
      );
      assert.equal(designRes.status, 200);
      const designSse = await readAllSseText(designRes);
      assert.ok(designSse.includes("event: error") && designSse.includes("超时"), `Unexpected design-resume SSE: ${designSse}`);

      assert.equal(observedSignals.length, 5, "All five routes must have issued an LLM fetch with composite signal");
      for (const sig of observedSignals) {
        assert.equal(sig.aborted, true, "Every stalled upstream fetch signal must be aborted on timeout");
        assert.equal(isTimeoutError(sig.reason), true, "Abort reason must be TimeoutError");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("harness: zero leaked post-abort turns and single-slot concurrency under rapid workspace retries", async () => {
    const wid = makeWid("harness1");
    await writeStore(wid, seedDb());
    const cookie = cookieFor(wid);
    const originalFetch = globalThis.fetch;

    let activeLlmFetches = 0;
    let maxConcurrentLlmFetches = 0;
    let postAbortFetches = 0;
    let abortedFirstRun = false;

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      activeLlmFetches++;
      maxConcurrentLlmFetches = Math.max(maxConcurrentLlmFetches, activeLlmFetches);
      const signal = init?.signal;

      try {
        if (!abortedFirstRun) {
          // Hang until aborted by client disconnect
          return await createAbortableHangingFetch()(
            _input,
            init,
          );
        }
        // Final retry succeeds cleanly
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "tc-commit",
                      type: "function",
                      function: {
                        name: "commit_mentor_turn",
                        arguments: JSON.stringify({
                          roastContent: "Solid backend experience.",
                          roastScore: 82,
                          redFlags: [],
                          followUpQuestions: [],
                          profileUpdate: { profileUpdatedNote: "Reviewed" },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      } catch (err) {
        if (!signal?.aborted) postAbortFetches++;
        throw err;
      } finally {
        activeLlmFetches--;
      }
    }) as typeof fetch;

    try {
      // Launch run 1 (stalls in flight)
      const abort1 = new AbortController();
      const res1 = await mentorPost(
        new Request("http://localhost:3000/api/mentor", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ userMessage: "Attempt 1" }),
          signal: abort1.signal,
        }),
      );
      assert.equal(res1.status, 200);
      await new Promise((r) => setTimeout(r, 25));

      // Fire 4 rapid overlapping retry clicks while run 1 is active -> all must get 429
      const overlappingResponses = await Promise.all(
        [2, 3, 4, 5].map((n) =>
          mentorPost(
            new Request("http://localhost:3000/api/mentor", {
              method: "POST",
              headers: { "Content-Type": "application/json", cookie },
              body: JSON.stringify({ userMessage: `Attempt ${n}` }),
            }),
          ),
        ),
      );
      for (const r of overlappingResponses) {
        assert.equal(r.status, 429, "Overlapping retries must be rejected with HTTP 429");
      }

      // Disconnect run 1
      abort1.abort(new DOMException("User navigated away", "AbortError"));
      await readAllSseText(res1);
      abortedFirstRun = true;

      // Immediately retry (attempt 6) -> must succeed cleanly
      const res6 = await mentorPost(
        new Request("http://localhost:3000/api/mentor", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ userMessage: "Attempt 6" }),
        }),
      );
      assert.equal(res6.status, 200);
      const sse6 = await readAllSseText(res6);
      assert.ok(sse6.includes("event: result"), `Expected completed mentor result, got: ${sse6}`);

      assert.equal(maxConcurrentLlmFetches, 1, "Workspace concurrency must never exceed 1 active run");
      assert.equal(postAbortFetches, 0, "Zero leaked post-abort turns expected");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("POST /api/import-jd aborts timed-out website inspection, releases capture slot with 0 vision LLM calls, and saves neutral fallback", async () => {
    process.env.WEBSITE_STYLING_TIMEOUT_MS = "350";
    process.env.CAPTURE_MAX_CONCURRENCY = "1";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "60000";

    const wid = makeWid("jdtimeout1");
    await writeStore(wid, seedDb());
    const cookie = cookieFor(wid);
    const originalFetch = globalThis.fetch;

    let totalLlmCalls = 0;
    let visionLlmCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/chat/completions")) {
        totalLlmCalls++;
        if (totalLlmCalls > 1) {
          visionLlmCalls++;
          throw new Error("Timed-out website inspection must not dispatch follow-up vision/style LLM calls");
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    company: "Stalled Site Corp",
                    role: "Backend Engineer",
                    location: "Remote",
                    salary: "40k-60k",
                    companyUrl: "https://93.184.216.34/",
                    matchScore: 86,
                    jdHighlights: ["TypeScript", "Node.js"],
                    missingGaps: [],
                    tailoringNotes: ["Focus on systems work"],
                    candidateHighlight: "Systems engineer",
                    oneLineIntro: "Built reliable queues",
                    projects: [],
                    bossGreeting: "Hi team",
                    greetingSteps: ["Reach out directly"],
                    coldEmailSubject: "Backend Engineer",
                    coldEmailBody: "Hello",
                    applySteps: ["Apply online"],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const started = performance.now();
      const res = await importJdPost(
        new Request("http://localhost:3000/api/import-jd", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ jdText: "Stalled Site Corp hiring Backend Engineer" }),
        }),
      );
      const elapsed = performance.now() - started;

      assert.equal(res.status, 200, "Local website inspection timeout must fall back cleanly instead of returning 504");
      assert.ok(elapsed < 5_000, `Expected inspection to abort near 350ms timeout, got ${Math.round(elapsed)}ms`);

      const json = (await res.json()) as {
        offerId?: string;
        patch?: {
          action?: string;
          offer?: { companyUrl?: string; aestheticDna?: { liveInspected?: boolean; visualSignals?: string[] } };
        };
      };
      assert.equal(json.patch?.action, "upsert_offer");
      assert.equal(json.patch?.offer?.companyUrl, "https://93.184.216.34/");
      assert.equal(json.patch?.offer?.aestheticDna?.liveInspected, false);
      assert.deepEqual(json.patch?.offer?.aestheticDna?.visualSignals, ["使用标准清爽排版"]);

      // Wait briefly for browser context cleanup and verify pool slot is released with 0 follow-up vision LLM calls
      async function waitForCapturePoolIdle(timeoutMs = 2000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const stats = getWebsiteCapturePoolStats();
          if (stats.activeCount === 0 && stats.openContexts === 0) return stats;
          await new Promise((r) => setTimeout(r, 25));
        }
        return getWebsiteCapturePoolStats();
      }
      const poolStats = await waitForCapturePoolIdle();
      assert.equal(poolStats.activeCount, 0, "Capture slot must be released immediately on inspection timeout");
      assert.equal(poolStats.openContexts, 0, "Browser context must be closed on inspection timeout");
      assert.equal(totalLlmCalls, 1, "Only the primary JD-import LLM call should have been made");
      assert.equal(visionLlmCalls, 0, "Zero follow-up vision/style LLM calls expected after timeout");

      // Offer must still be persisted with the neutral fallback
      const stored = await readStore(wid);
      assert.equal(stored.offers.length, 2, "Timed-out website inspection must still save the imported offer");
      const savedOffer = stored.offers.find((o) => o.id === json.offerId);
      assert.ok(savedOffer, "Saved offer should be present in store");
      assert.equal(savedOffer.aestheticDna.liveInspected, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("POST /api/import-jd returns HTTP 499 on req.signal abort without saving, and submit_offer_hunt_report forwards signal and rejects on abort", async () => {
    process.env.WEBSITE_STYLING_TIMEOUT_MS = "5000";
    process.env.CAPTURE_MAX_CONCURRENCY = "1";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "60000";

    const wid = makeWid("jdabort1");
    await writeStore(wid, seedDb());
    const cookie = cookieFor(wid);
    const originalFetch = globalThis.fetch;

    let visionLlmCalls = 0;
    const reqAbort = new AbortController();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/chat/completions")) {
        const bodyStr = String(init?.body ?? "");
        if (bodyStr.includes("Abortable Corp")) {
          // Abort the outer request while inspectWebsiteWithTimeout is in flight
          setTimeout(() => reqAbort.abort(new DOMException("Client disconnected", "AbortError")), 80);
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      company: "Abortable Corp",
                      role: "Backend Engineer",
                      location: "Remote",
                      companyUrl: "https://93.184.216.34/",
                      matchScore: 84,
                      jdHighlights: ["TypeScript"],
                      missingGaps: [],
                      tailoringNotes: [],
                      candidateHighlight: "Systems engineer",
                      oneLineIntro: "",
                      projects: [],
                      bossGreeting: "Hi",
                      greetingSteps: [],
                      coldEmailSubject: "Backend Engineer",
                      coldEmailBody: "Hello",
                      applySteps: [],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        visionLlmCalls++;
        throw new Error("Aborted inspection must not dispatch follow-up vision/style LLM calls");
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    async function waitForCapturePoolIdle(timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const stats = getWebsiteCapturePoolStats();
        if (stats.activeCount === 0 && stats.openContexts === 0) return stats;
        await new Promise((r) => setTimeout(r, 25));
      }
      return getWebsiteCapturePoolStats();
    }

    try {
      // 1. Aborted req.signal during website inspection in POST /api/import-jd -> HTTP 499, no offer saved
      const res = await importJdPost(
        new Request("http://localhost:3000/api/import-jd", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ jdText: "Abortable Corp hiring Backend Engineer" }),
          signal: reqAbort.signal,
        }),
      );
      assert.equal(res.status, 499, "Aborted POST /api/import-jd must return HTTP 499");
      assert.equal(visionLlmCalls, 0, "Zero follow-up vision LLM calls expected on client abort");

      const afterAbortStore = await readStore(wid);
      assert.equal(afterAbortStore.offers.length, 1, "Aborted POST /api/import-jd must not write an offer to store");

      const afterReqAbortStats = await waitForCapturePoolIdle();
      assert.equal(afterReqAbortStats.activeCount, 0, "Capture slot must be released on req.signal abort");
      assert.equal(afterReqAbortStats.openContexts, 0, "Browser context must be closed on req.signal abort");

      // 2. submit_offer_hunt_report forwards signal to inspect and rejects on pre-abort and in-flight abort
      const huntState: OfferHuntState = {
        rawOffers: [
          {
            company: "Stalled Hunt Co",
            role: "Backend Engineer",
            location: "Remote",
            source: "Web",
            sourceKind: "posting",
            sourceUrl: "https://example.com/job/1",
            companyUrl: "https://93.184.216.34/",
            snippet: "Hiring Backend Engineer",
            tags: [],
          },
        ],
        aesthetics: {},
        report: null,
      };
      const huntTools = createOfferHuntTools(huntState);
      const submitTool = huntTools.find((t) => t.info.name === "submit_offer_hunt_report")!;
      const submitArgs = {
        candidateName: "Alex Chen",
        candidateContact: "alex@example.com",
        candidateEducation: "B.S. CS",
        candidateLinks: [],
        candidateSummary: {
          coreStrengths: ["TypeScript"],
          targetRoles: ["Backend Engineer"],
          searchQueriesUsed: ["Backend Engineer"],
        },
        offers: [
          {
            offerIndex: 0,
            matchScore: 88,
            tier: "A",
            jdHighlights: ["TypeScript"],
            missingGaps: [],
            adaptationNotes: [],
            highlight: "Backend Engineer",
            oneLineIntro: "",
            projects: [],
            bossGreeting: "Hi",
            coldEmailSubject: "Application",
            coldEmailBody: "Hello",
            applyChannel: "Web",
            greetingSteps: [],
            applySteps: [],
          },
        ],
        batchPlaybook: {
          strategySummary: "Apply directly",
          dailyCadence: [],
          channelTactics: [],
          followUpRules: [],
        },
      };
      const toolCtx = { assistant: {} as never, messages: [] };

      // 2a. Pre-aborted signal rejects immediately
      const preAborted = new AbortController();
      preAborted.abort(new DOMException("User aborted", "AbortError"));
      await assert.rejects(
        () => submitTool.execute(submitArgs, toolCtx, preAborted.signal),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(huntState.report, null, "Pre-aborted submit_offer_hunt_report must not save report");
      assert.equal(Object.keys(huntState.aesthetics).length, 0, "Pre-aborted submit must not populate aesthetics");

      // 2b. In-flight abort cancels inspect and rejects without falling back to neutralAesthetic
      const liveAbort = new AbortController();
      setTimeout(() => liveAbort.abort(new DOMException("Client disconnected", "AbortError")), 100);
      await assert.rejects(
        () => submitTool.execute(submitArgs, toolCtx, liveAbort.signal),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(huntState.report, null, "In-flight aborted submit_offer_hunt_report must not save report");
      assert.equal(
        Object.keys(huntState.aesthetics).length,
        0,
        "In-flight aborted submit_offer_hunt_report must not fall back to neutralAesthetic",
      );
      assert.equal(visionLlmCalls, 0, "Zero vision LLM calls expected when submit_offer_hunt_report aborts");

      const afterSubmitAbortStats = await waitForCapturePoolIdle();
      assert.equal(afterSubmitAbortStats.activeCount, 0, "Capture slot must be released on submit abort");
      assert.equal(afterSubmitAbortStats.openContexts, 0, "Browser context must be closed on submit abort");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
