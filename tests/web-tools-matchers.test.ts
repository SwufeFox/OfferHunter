import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// Baseline reference implementations copied verbatim from pre-optimization logic
// to assert 100% score and tag-extraction parity.
function baselineCountTermHits(text: string, terms: string[]): number {
  const hay = text.toLowerCase();
  let hits = 0;
  for (const raw of terms) {
    const term = raw.trim().toLowerCase();
    if (!term) continue;
    if (/^[a-z0-9+#.]+$/.test(term)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`).test(hay)) hits++;
    } else if (hay.includes(term)) {
      hits++;
    }
  }
  return hits;
}

function baselineScoreOfferText(title: string, tagText: string, filterTerms: string[]): number {
  if (filterTerms.length === 0) return 1;
  const titleHits = baselineCountTermHits(title, filterTerms);
  const tagHits = baselineCountTermHits(tagText, filterTerms);
  if (titleHits === 0 && tagHits < 2) return 0;
  return titleHits * 2 + tagHits;
}

function baselineDecodeEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)));
}

function baselineExtractWwrTag(item: string, name: string): string {
  return baselineDecodeEntities(
    item.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`))?.[1] ?? "",
  ).trim();
}

function withRegExpCounter<T>(fn: () => T): { result: T; count: number } {
  const OriginalRegExp = globalThis.RegExp;
  let count = 0;
  const TrackedRegExp = new Proxy(OriginalRegExp, {
    construct(target, args, newTarget) {
      count++;
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      count++;
      return Reflect.apply(target, thisArg, args);
    },
  });
  globalThis.RegExp = TrackedRegExp;
  try {
    const result = fn();
    return { result, count };
  } finally {
    globalThis.RegExp = OriginalRegExp;
  }
}

async function withRegExpCounterAsync<T>(fn: () => Promise<T>): Promise<{ result: T; count: number }> {
  const OriginalRegExp = globalThis.RegExp;
  let count = 0;
  const TrackedRegExp = new Proxy(OriginalRegExp, {
    construct(target, args, newTarget) {
      count++;
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      count++;
      return Reflect.apply(target, thisArg, args);
    },
  });
  globalThis.RegExp = TrackedRegExp;
  try {
    const result = await fn();
    return { result, count };
  } finally {
    globalThis.RegExp = OriginalRegExp;
  }
}

describe("web-tools precompiled matchers and hoisted WWR RSS regexes", async () => {
  class SafeUrlError extends Error {
    code = "BLOCKED";
  }

  const safeFetchMock = mock.module("@/lib/security/safe-fetch", {
    namedExports: {
      SafeUrlError,
      safeFetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init),
      validateSafeUrl: async (url: string) => ({ url: new URL(url), addresses: ["93.184.216.34"] }),
    },
  });

  const webTools = (await import(
    `${pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/web-tools.ts")).href}?matchers-test=1`
  )) as typeof import("@/lib/tools/web-tools");

  const {
    compileTermMatchers,
    countTermHits,
    scoreOfferText,
    extractWwrRssTag,
    WWR_RSS_TAG_PATTERNS,
    searchInternetOffers,
  } = webTools;

  it("matches baseline scoreOfferText across alphanumeric, punctuation, hyphenated, and empty-tag inputs", () => {
    const termSets: string[][] = [
      ["react", "typescript", "frontend", "next.js", "front-end", "c++", "c#", "node.js"],
      ["ai", "llm", "genai", "ml", "machine learning", "python", "rag"],
      ["  React  ", "NEXT.JS", "Front-End", "", "   ", "C++", "C#"],
      ["go", "rust", "backend", "distributed systems", ".net", "api"],
      ["product", "pm", "saas", "b2b", "growth"],
      [],
    ];

    const jobSamples: Array<{ title: string; tagText: string }> = [
      { title: "Senior Frontend Engineer (React / Next.js)", tagText: "TypeScript Front-End CSS" },
      { title: "Systems Engineer - C++ & C#", tagText: "C++ C# Rust Low-latency" },
      { title: "Staff C++ Core Developer", tagText: "" },
      { title: "Fullstack Node.js & React Developer", tagText: "   \t\n  " },
      { title: "Account Executive", tagText: "React" }, // 0 title hits, 1 tag hit => 0
      { title: "Account Executive", tagText: "React TypeScript" }, // 0 title hits, 2 tag hits => 2
      { title: "AI & Machine Learning Researcher", tagText: "Python LLM RAG GenAI" },
      { title: "Platform Engineer", tagText: "front-end next.js node.js" },
      { title: "Reactive Materials Scientist", tagText: "chemistry biology" }, // boundary check: "react" must not match "reactive"
      { title: "Go Backend Engineer (.NET migration)", tagText: "distributed systems API" },
      { title: "Google Cloud Architect", tagText: "gcp infra" }, // boundary check: "go" must not match "google"
      { title: "Lead PM - B2B SaaS", tagText: "product growth" },
      { title: "Front-End UI Architect", tagText: "" },
      { title: "", tagText: "" },
    ];

    for (const terms of termSets) {
      const matchers = compileTermMatchers(terms);
      for (const job of jobSamples) {
        const expected = baselineScoreOfferText(job.title, job.tagText, terms);
        const actual = scoreOfferText(job.title, job.tagText, matchers);
        assert.equal(
          actual,
          expected,
          `Score mismatch for title=${JSON.stringify(job.title)}, tagText=${JSON.stringify(job.tagText)}, terms=${JSON.stringify(terms)}`,
        );
      }
    }
  });

  it("compiles stateless RegExp instances without g or y flags and skips tagText scan when empty or whitespace-only", () => {
    const terms = ["react", "c++", "c#", "next.js", "front-end", "  ", ""];
    const { result: matchers, count: compileCount } = withRegExpCounter(() =>
      compileTermMatchers(terms),
    );

    // react, c++, c#, next.js => 4 RegExp matchers; front-end => 1 string matcher; blanks skipped
    assert.equal(compileCount, 4);
    assert.equal(matchers.length, 5);

    const regexMatchers = matchers.filter((m): m is RegExp => m instanceof RegExp);
    const stringMatchers = matchers.filter((m): m is string => typeof m === "string");
    assert.equal(regexMatchers.length, 4);
    assert.deepEqual(stringMatchers, ["front-end"]);

    for (const re of regexMatchers) {
      assert.equal(re.global, false);
      assert.equal(re.sticky, false);
      assert.equal(re.flags, "");
    }

    // Zero RegExp compilations during scoring
    const { count: scoreCompileCount } = withRegExpCounter(() => {
      for (let i = 0; i < 100; i++) {
        scoreOfferText("Senior React & C++ Engineer", "Next.js Front-End", matchers);
      }
    });
    assert.equal(scoreCompileCount, 0);

    // Verify empty / whitespace-only tagText skips the second scan completely
    let regexTestCalls = 0;
    const spiedMatcher = new Proxy(regexMatchers[0]!, {
      get(target, prop, receiver) {
        if (prop === "test") {
          return (str: string) => {
            regexTestCalls++;
            return target.test(str);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    assert.equal(scoreOfferText("React Engineer", "", [spiedMatcher]), 2);
    assert.equal(regexTestCalls, 1, "Empty tagText should not invoke matcher a second time");

    regexTestCalls = 0;
    assert.equal(scoreOfferText("React Engineer", "   \n\t  ", [spiedMatcher]), 2);
    assert.equal(regexTestCalls, 1, "Whitespace-only tagText should not invoke matcher a second time");

    regexTestCalls = 0;
    assert.equal(scoreOfferText("React Engineer", "React", [spiedMatcher]), 3);
    assert.equal(regexTestCalls, 2, "Non-empty tagText should invoke matcher on both title and tagText");
  });

  it("hoists all seven WWR RSS tag regexes without g/y flags and matches baseline extraction", () => {
    const tagNames = [
      "title",
      "skills",
      "category",
      "region",
      "link",
      "guid",
      "description",
    ] as const;

    assert.deepEqual(Object.keys(WWR_RSS_TAG_PATTERNS).sort(), [...tagNames].sort());
    for (const name of tagNames) {
      const pattern = WWR_RSS_TAG_PATTERNS[name];
      assert.ok(pattern instanceof RegExp);
      assert.equal(pattern.global, false);
      assert.equal(pattern.sticky, false);
      assert.equal(pattern.flags, "");
    }

    const rssItems = [
      `
        <title>Acme Corp: Senior Next.js &amp; C++ Engineer</title>
        <skills>React, TypeScript, Next.js</skills>
        <category>Full-Stack Programming</category>
        <region>Anywhere in the World</region>
        <link>https://weworkremotely.com/remote-jobs/acme-nextjs</link>
        <guid>https://weworkremotely.com/remote-jobs/acme-nextjs</guid>
        <description>&lt;p&gt;Build &quot;fast&quot; apps &amp; services&#39; today.&lt;/p&gt;</description>
      `,
      `
        <title>Beta Labs: Frontend Developer</title>
        <category>Front-End Programming</category>
        <guid>https://weworkremotely.com/remote-jobs/beta-fe</guid>
        <description>Multi-line
        description with &nbsp; spaces</description>
      `,
    ];

    const { count: extractRegExpCount } = withRegExpCounter(() => {
      for (const item of rssItems) {
        for (const name of tagNames) {
          assert.equal(
            extractWwrRssTag(item, name),
            baselineExtractWwrTag(item, name),
            `WWR tag extraction mismatch for <${name}>`,
          );
        }
      }
    });

    // Only the baseline helper should have compiled RegExps; verify extractWwrRssTag compiles 0
    assert.ok(extractRegExpCount > 0);
    const { count: optimizedOnlyCount } = withRegExpCounter(() => {
      for (let i = 0; i < 50; i++) {
        for (const item of rssItems) {
          for (const name of tagNames) {
            extractWwrRssTag(item, name);
          }
        }
      }
    });
    assert.equal(optimizedOnlyCount, 0);
  });

  it("keeps RegExp compilation O(T) across all seven live job boards regardless of job count J", async () => {
    const originalFetch = globalThis.fetch;
    const prevDs = process.env.DEEPSEEK_API_KEY;
    const prevTavily = process.env.TAVILY_API_KEY;
    const prevSearx = process.env.SEARXNG_URL;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.SEARXNG_URL;

    let jobsPerBoard = 10;

    function buildBoardResponse(url: string): Response {
      if (url.includes("remotive.com/api/remote-jobs")) {
        const jobs = Array.from({ length: jobsPerBoard }, (_, i) => ({
          title: i === 0 ? "React Frontend Engineer" : `Account Manager #${i}`,
          company_name: `RemotiveCo-${i}`,
          candidate_required_location: "Remote",
          url: `https://remotive.com/job/${i}`,
          description: "<p>Build web apps</p>",
          tags: i === 0 ? ["react", "typescript", "nextjs"] : ["sales"],
        }));
        return new Response(JSON.stringify({ jobs }), { status: 200 });
      }
      if (url.includes("arbeitnow.com/api/job-board-api")) {
        const data = Array.from({ length: jobsPerBoard }, (_, i) => ({
          company_name: `ArbeitCo-${i}`,
          title: i === 0 ? "Frontend TypeScript Engineer" : `HR Coordinator #${i}`,
          location: "Berlin",
          url: `https://arbeitnow.com/job/${i}`,
          description: "Frontend role",
          tags: i === 0 ? ["frontend", "vue"] : ["hr"],
        }));
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      if (url.includes("remoteok.com/api")) {
        const jobs = Array.from({ length: jobsPerBoard }, (_, i) => ({
          company: `RemoteOkCo-${i}`,
          position: i === 0 ? "UI React Developer" : `Operations Lead #${i}`,
          location: "Remote",
          tags: i === 0 ? ["react", "frontend", "javascript"] : ["ops"],
          description: "Remote role",
          url: `https://remoteok.com/job/${i}`,
          epoch: 1700000000 + i,
        }));
        return new Response(JSON.stringify(jobs), { status: 200 });
      }
      if (url.includes("jobicy.com/api/v2/remote-jobs")) {
        const jobs = Array.from({ length: jobsPerBoard }, (_, i) => ({
          url: `https://jobicy.com/job/${i}`,
          jobTitle: i === 0 ? "React UI Engineer" : `Recruiter #${i}`,
          companyName: `JobicyCo-${i}`,
          jobIndustry: i === 0 ? ["frontend", "javascript"] : ["recruiting"],
          jobType: ["Full-Time"],
          jobGeo: "Worldwide",
          jobExcerpt: "Build UI",
        }));
        return new Response(JSON.stringify({ jobs }), { status: 200 });
      }
      if (url.includes("himalayas.app/jobs/api")) {
        const jobs = Array.from({ length: jobsPerBoard }, (_, i) => ({
          title: i === 0 ? "NextJS Frontend Developer" : `Legal Counsel #${i}`,
          companyName: `HimalayasCo-${i}`,
          locationRestrictions: ["Worldwide"],
          categories: i === 0 ? ["frontend", "react"] : ["legal"],
          parentCategories: ["Engineering"],
          applicationLink: `https://himalayas.app/job/${i}`,
          excerpt: "Frontend engineering",
        }));
        return new Response(JSON.stringify({ jobs }), { status: 200 });
      }
      if (url.includes("weworkremotely.com/remote-jobs.rss")) {
        const items = Array.from({ length: jobsPerBoard }, (_, i) =>
          i === 0
            ? `<item>
                 <title>WwrCo-0: React &amp; TypeScript Frontend Engineer</title>
                 <skills>React, TypeScript, CSS</skills>
                 <category>Front-End Programming</category>
                 <region>Worldwide</region>
                 <link>https://weworkremotely.com/job/0</link>
                 <description>Ship great UI</description>
               </item>`
            : `<item>
                 <title>WwrCo-${i}: Customer Support Specialist #${i}</title>
                 <skills>Zendesk</skills>
                 <category>Customer Support</category>
                 <region>US</region>
                 <link>https://weworkremotely.com/job/${i}</link>
                 <description>Help customers</description>
               </item>`,
        ).join("\n");
        return new Response(`<rss><channel>${items}</channel></rss>`, { status: 200 });
      }
      if (url.includes("boards-api.greenhouse.io/v1/boards/")) {
        const jobs = Array.from({ length: jobsPerBoard }, (_, i) => ({
          title: i === 0 ? "Frontend Engineer, Design Systems" : `Payroll Specialist #${i}`,
          absolute_url: `https://boards.greenhouse.io/job/${i}`,
          location: { name: "Remote" },
        }));
        return new Response(JSON.stringify({ jobs }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return buildBoardResponse(url);
    }) as typeof globalThis.fetch;

    try {
      jobsPerBoard = 10;
      const smallRun = await withRegExpCounterAsync(() =>
        searchInternetOffers({
          query: "frontend react",
          companyScale: "all",
          limit: 16,
        }),
      );

      // Verify all 7 live boards produced matched offers
      const smallSources = new Set(smallRun.result.offers.map((o) => o.source));
      for (const expectedSource of [
        "Remotive Live API",
        "Arbeitnow Live API",
        "Remote OK Live Feed",
        "Jobicy Live Feed",
        "Himalayas Live Feed",
        "We Work Remotely RSS",
        "Greenhouse 官方招聘板",
      ]) {
        assert.ok(
          smallSources.has(expectedSource),
          `Expected offers from ${expectedSource}, got: ${[...smallSources].join(", ")}`,
        );
      }

      // Now run with 10x more jobs per board (700+ raw jobs across boards) using a fresh cache key
      jobsPerBoard = 100;
      const largeRun = await withRegExpCounterAsync(() =>
        searchInternetOffers({
          query: "frontend react",
          companyScale: "bigtech",
          limit: 16,
        }),
      );

      // The frontend rule has 9 alphanumeric filterTerms + "frontend"/"react" (deduped) = 9 RegExp matchers.
      // Compilation count must be identical (O(T)) regardless of 10x increase in job count J.
      assert.equal(
        largeRun.count,
        smallRun.count,
        `Expected O(T) RegExp compilations independent of J: small=${smallRun.count}, large=${largeRun.count}`,
      );
      assert.ok(
        largeRun.count <= 15,
        `Expected O(T) RegExp compilations (<= 15), got ${largeRun.count}`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (prevDs !== undefined) process.env.DEEPSEEK_API_KEY = prevDs;
      if (prevTavily !== undefined) process.env.TAVILY_API_KEY = prevTavily;
      if (prevSearx !== undefined) process.env.SEARXNG_URL = prevSearx;
      safeFetchMock.restore();
    }
  });
});
