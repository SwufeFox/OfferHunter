import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runChatGptStyleJobSearch } from "@/lib/tools/chatgpt-job-search";
import type { OfferHuntDatabase } from "@/lib/storage/db";

function createSeedDb(): OfferHuntDatabase {
  return {
    version: 2,
    profile: {
      name: "测试候选人",
      headline: "AI 应用开发方向",
      education: "复旦大学 计算机硕士",
      summary: "熟悉 TypeScript 与大模型应用开发",
      skills: ["TypeScript", "Python", "LLM", "Agent", "Next.js"],
      targetRoles: ["AI 应用开发实习生"],
      preferences: ["上海"],
      experiences: [],
      projects: [],
    },
    materials: [],
    offers: [],
    reports: [],
    mentorReports: [],
    usage: {
      dailyHunts: {},
      dailyTailors: {},
      dailyMentors: {},
    },
  } as unknown as OfferHuntDatabase;
}

function makeSearchResults(batchIndex: number, count = 6) {
  return Array.from({ length: count }, (_, i) => {
    const idx = batchIndex * count + i;
    return {
      url: `https://www.zhipin.com/job_detail/job-${idx}.html`,
      title: `上海 AI 应用开发实习生 #${idx}`,
      snippet: `工作地点：上海。职责：参与大模型 Agent 与 AI 应用开发实习，编号 ${idx}。`,
      rerank_score: 0.99 - idx * 0.01,
    };
  });
}

describe("runChatGptStyleJobSearch single-pass filtering", () => {
  it("invokes /chat/completions exactly twice for 16 hits with 6 exact matches, preserves global ranking, and never calls narrowPickedPool", async () => {
    const prevDsKey = process.env.DEEPSEEK_API_KEY;
    const originalFetch = globalThis.fetch;
    process.env.DEEPSEEK_API_KEY = "ds-test-key";

    const llmRequests: Array<{ max_tokens: number; prompt: string }> = [];
    const steps: Array<{ badge: string; label: string; detail?: string }> = [];
    let searchBatch = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

      if (url.includes("/v1/tools/search")) {
        const currentBatch = searchBatch++;
        return new Response(JSON.stringify({ results: makeSearchResults(currentBatch, 6) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          max_tokens: number;
          messages: Array<{ content: string }>;
        };
        const prompt = body.messages?.[0]?.content ?? "";
        llmRequests.push({ max_tokens: body.max_tokens, prompt });

        if (prompt.includes("查询规划器")) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      constraints: { locations: ["上海"], employmentTypes: ["实习"] },
                      queries: ["上海 AI 应用开发 实习", "上海 Agent 实习", "上海 大模型应用 实习"],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (prompt.includes("最终精选出最匹配的")) {
          throw new Error("narrowPickedPool must not be invoked for single-pass batches (<= 16 hits)");
        }

        // Return 6 exact matches ordered across both halves of the 16 hits (indices 14, 2, 11, 0, 9, 5)
        const orderedIndices = [14, 2, 11, 0, 9, 5];
        const picked = orderedIndices.map((idx, rank) => ({
          index: idx,
          company: `公司-${idx}`,
          role: `AI 应用开发实习生-Rank${rank + 1}`,
          location: "上海",
          salary: "300-400/天",
          summary: `核心职责摘要 #${idx}`,
          gap: "",
          matchesLocation: true,
          matchesEmploymentType: true,
        }));

        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ picked }) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    try {
      const result = await runChatGptStyleJobSearch({
        searchQuery: "上海 AI 应用开发 实习",
        companyScale: "all",
        db: createSeedDb(),
        targetCompanies: [],
        excludeCompanies: [],
        apiKey: "test-key",
        baseUrl: "http://mock-llm.local/v1",
        model: "MiniMax-M3.1-Flash",
        pickLimit: 4,
        onStep(badge, label, detail) {
          steps.push({ badge, label, detail });
        },
      });

      assert.equal(result.totalHits, 16, "DeepSeek search should cap merged deduplicated results at 16");
      assert.equal(
        llmRequests.length,
        2,
        "Must invoke /chat/completions exactly twice (planSearchQueries + single-pass extraction)",
      );

      const extractionReq = llmRequests[1]!;
      assert.equal(extractionReq.max_tokens, 1400, "Single-pass extraction must use maxTokens=1400");
      assert.match(extractionReq.prompt, /从下面 16 条真实搜索结果中/, "All 16 hits must be in one prompt");
      assert.match(extractionReq.prompt, /最多 6 个/, "Single pass must request up to pickLimit + 2 items");
      assert.match(extractionReq.prompt, /尽量保持公司多样性/, "Extraction prompt must include company diversity instruction");

      assert.equal(result.picked.length, 4, "exactOffers must be sliced to pickLimit (4)");
      assert.deepEqual(
        result.picked.map((p) => p.raw.company),
        ["公司-14", "公司-2", "公司-11", "公司-0"],
        "Global descending ranking across all 16 hits must be preserved",
      );
      assert.deepEqual(
        result.picked.map((p) => p.matchScore),
        [92, 87, 82, 77],
        "matchScore formula must remain unchanged",
      );
      assert.ok(result.picked.every((p) => p.isAlternate === false));
      assert.deepEqual(
        steps.map((s) => s.badge),
        ["规划", "抓岗", "筛选"],
        "onStep progress callbacks must fire in expected order",
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDsKey;
    }
  });

  it("enforces deterministic violatesLocationHardConstraint rejection and caps altOffers at 2 with isAlternate: true", async () => {
    const prevDsKey = process.env.DEEPSEEK_API_KEY;
    const originalFetch = globalThis.fetch;
    process.env.DEEPSEEK_API_KEY = "ds-test-key";

    let llmCalls = 0;
    let searchBatch = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

      if (url.includes("/v1/tools/search")) {
        const currentBatch = searchBatch++;
        const results =
          currentBatch === 0
            ? [
                {
                  url: "https://www.zhipin.com/job_detail/sh-1.html",
                  title: "上海 AI 实习生 A",
                  snippet: "工作地点：上海，负责大模型应用研发实习",
                  rerank_score: 0.99,
                },
                {
                  url: "https://www.zhipin.com/job_detail/sh-2.html",
                  title: "上海 AI 实习生 B",
                  snippet: "工作地点：上海，负责 Agent 工程实习",
                  rerank_score: 0.98,
                },
                {
                  url: "https://boards.greenhouse.io/acme/jobs/101",
                  title: "AI Engineer Intern (Paris)",
                  snippet: "Location: Paris, France. Build AI products.",
                  rerank_score: 0.97,
                },
                {
                  url: "https://www.zhipin.com/job_detail/bj-1.html",
                  title: "北京 AI 实习生 C",
                  snippet: "工作地点：北京海淀，负责大模型实习",
                  rerank_score: 0.96,
                },
                {
                  url: "https://www.zhipin.com/job_detail/sh-fulltime.html",
                  title: "上海 AI 高级工程师（社招全职）",
                  snippet: "工作地点：上海，3年以上社招全职经验",
                  rerank_score: 0.95,
                },
                {
                  url: "https://www.zhipin.com/job_detail/sz-1.html",
                  title: "深圳 AI 实习生 D",
                  snippet: "工作地点：深圳南山，负责 AI 应用实习",
                  rerank_score: 0.94,
                },
              ]
            : makeSearchResults(currentBatch, 5);
        return new Response(JSON.stringify({ results }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes("/chat/completions")) {
        llmCalls++;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ content: string }>;
        };
        const prompt = body.messages?.[0]?.content ?? "";

        if (prompt.includes("查询规划器")) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      constraints: { locations: ["上海"], employmentTypes: ["实习"] },
                      queries: ["上海 AI 实习", "上海 Agent 实习", "上海 大模型 实习"],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        // LLM falsely marks Paris & Beijing hits as matchesLocation: true, plus 1 non-intern + 1 Shenzhen alternate
        const picked = [
          {
            index: 0,
            company: "沪企A",
            role: "AI 实习生 A",
            location: "上海",
            summary: "上海 AI 实习 A",
            gap: "",
            matchesLocation: true,
            matchesEmploymentType: true,
          },
          {
            index: 1,
            company: "沪企B",
            role: "AI 实习生 B",
            location: "上海",
            summary: "上海 AI 实习 B",
            gap: "",
            matchesLocation: true,
            matchesEmploymentType: true,
          },
          {
            index: 2,
            company: "Acme Paris",
            role: "AI Intern",
            location: "Paris",
            summary: "Paris role falsely marked matching by LLM",
            gap: "",
            matchesLocation: true,
            matchesEmploymentType: true,
          },
          {
            index: 3,
            company: "京企C",
            role: "AI 实习生 C",
            location: "北京",
            summary: "Beijing role falsely marked matching by LLM",
            gap: "",
            matchesLocation: true,
            matchesEmploymentType: true,
          },
          {
            index: 4,
            company: "沪企全职",
            role: "AI 高级工程师",
            location: "上海",
            summary: "Full-time non-intern role",
            gap: "",
            matchesLocation: true,
            matchesEmploymentType: false,
          },
          {
            index: 5,
            company: "深企D",
            role: "AI 实习生 D",
            location: "深圳",
            summary: "Shenzhen role",
            gap: "",
            matchesLocation: false,
            matchesEmploymentType: true,
          },
        ];

        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ picked }) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    try {
      const result = await runChatGptStyleJobSearch({
        searchQuery: "上海 AI 实习",
        companyScale: "all",
        db: createSeedDb(),
        targetCompanies: [],
        excludeCompanies: [],
        apiKey: "test-key",
        baseUrl: "http://mock-llm.local/v1",
        model: "MiniMax-M3.1-Flash",
        pickLimit: 4,
      });

      assert.equal(llmCalls, 2);
      const exactOffers = result.picked.filter((o) => !o.isAlternate);
      const altOffers = result.picked.filter((o) => o.isAlternate);

      assert.deepEqual(
        exactOffers.map((o) => o.raw.company),
        ["沪企A", "沪企B"],
        "Paris and Beijing hits must be rejected from exactOffers by violatesLocationHardConstraint",
      );
      assert.equal(altOffers.length, 2, "altOffers must be capped at 2");
      assert.ok(altOffers.every((o) => o.isAlternate === true));
      assert.ok(
        altOffers.every((o) => o.gap.includes("地点不符") && o.gap.includes("上海")),
        "Demoted location-mismatch offers must receive default gap note",
      );
      assert.deepEqual(
        altOffers.map((o) => o.matchScore),
        [52, 46],
        "Alternate offer matchScore formula must remain unchanged",
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDsKey;
    }
  });

  it("aborts cleanly when AbortSignal fires during single-pass extraction", async () => {
    const prevDsKey = process.env.DEEPSEEK_API_KEY;
    const originalFetch = globalThis.fetch;
    process.env.DEEPSEEK_API_KEY = "ds-test-key";

    const controller = new AbortController();
    let llmCalls = 0;
    let searchBatch = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

      if (url.includes("/v1/tools/search")) {
        const currentBatch = searchBatch++;
        return new Response(JSON.stringify({ results: makeSearchResults(currentBatch, 6) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes("/chat/completions")) {
        llmCalls++;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ content: string }>;
        };
        const prompt = body.messages?.[0]?.content ?? "";

        if (prompt.includes("查询规划器")) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      constraints: { locations: ["上海"], employmentTypes: ["实习"] },
                      queries: ["上海 AI 实习", "上海 Agent 实习", "上海 LLM 实习"],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        // Abort during single-pass extraction call
        setTimeout(() => controller.abort(new DOMException("Aborted", "AbortError")), 15);
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          });
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    try {
      await assert.rejects(
        () =>
          runChatGptStyleJobSearch({
            searchQuery: "上海 AI 实习",
            companyScale: "all",
            db: createSeedDb(),
            targetCompanies: [],
            excludeCompanies: [],
            apiKey: "test-key",
            baseUrl: "http://mock-llm.local/v1",
            model: "MiniMax-M3.1-Flash",
            pickLimit: 4,
            signal: controller.signal,
          }),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(llmCalls, 2, "Should abort during single-pass extraction without any further LLM call");
    } finally {
      globalThis.fetch = originalFetch;
      if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDsKey;
    }
  });
});
