import assert from "node:assert/strict";
import path from "node:path";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { combineAbortSignal } from "@/lib/abort-signal";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makePostingHtml(orgUrl: string): string {
  return `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "JobPosting",
    hiringOrganization: {
      "@type": "Organization",
      name: "Example Co",
      url: orgUrl,
    },
  })}</script></head><body>Job</body></html>`;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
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

function waitUntilAborted(signal?: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    // Keep event loop alive until signal aborts (AbortSignal.timeout is unref'd in Node.js)
    const keepAlive = setTimeout(() => {}, 60_000);
    const onAbort = () => {
      clearTimeout(keepAlive);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

describe("resolveCompanyWebsiteUrl parallel stages, precedence, abort, and TTL cache", () => {
  let safeFetchMock: ReturnType<typeof mock.module>;
  let resolveCompanyWebsiteUrl: (
    companyName: string,
    postingUrl?: string,
    options?: { signal?: AbortSignal } | AbortSignal,
  ) => Promise<string>;
  let clearCompanyWebsiteUrlCache: () => void;
  let originalFetch: typeof globalThis.fetch;

  before(async () => {
    originalFetch = globalThis.fetch;
    class SafeUrlError extends Error {
      code: string;
      constructor(code: string, message: string) {
        super(message);
        this.code = code;
      }
    }

    safeFetchMock = mock.module("@/lib/security/safe-fetch", {
      namedExports: {
        SafeUrlError,
        validateSafeUrl: async (url: string) => ({ url: new URL(url), addresses: ["93.184.216.34"] }),
        safeFetch: async (
          url: string,
          init?: {
            method?: "GET" | "HEAD";
            timeoutMs?: number;
            signal?: AbortSignal;
            headers?: Record<string, string>;
          },
        ) => {
          const composedSignal = init?.timeoutMs
            ? combineAbortSignal(init.timeoutMs, init.signal)
            : init?.signal;
          const res = await globalThis.fetch(url, {
            method: init?.method ?? "GET",
            headers: init?.headers,
            signal: composedSignal,
          });
          return {
            ok: res.ok,
            status: res.status,
            url: res.url || url,
            headers: res.headers,
            text: () => res.text(),
            cancel: async () => {
              await res.body?.cancel().catch(() => undefined);
            },
          };
        },
      },
    });

    const mod = await import(
      `${pathToFileURL(path.join(REPO_ROOT, "src/lib/tools/web-tools.ts")).href}?parallel-url-test=1`
    );
    resolveCompanyWebsiteUrl = mod.resolveCompanyWebsiteUrl;
    clearCompanyWebsiteUrlCache = mod.clearCompanyWebsiteUrlCache;
  });

  beforeEach(() => {
    clearCompanyWebsiteUrlCache();
    globalThis.fetch = originalFetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    safeFetchMock?.restore();
  });

  it("enforces posting > Clearbit > TLD precedence even when lower-priority stages finish faster", async () => {
    const startedStages = new Set<string>();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://remotive.com/")) {
        startedStages.add("posting");
        await abortableDelay(120, init?.signal ?? undefined);
        return new Response(makePostingHtml("https://from-posting.example.com/careers"), { status: 200 });
      }
      if (url.includes("autocomplete.clearbit.com")) {
        startedStages.add("clearbit");
        await abortableDelay(30, init?.signal ?? undefined);
        return new Response(JSON.stringify([{ name: "PrecedenceCo", domain: "from-clearbit.com" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "HEAD") {
        startedStages.add("tld");
        await abortableDelay(10, init?.signal ?? undefined);
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const result = await resolveCompanyWebsiteUrl(
      "PrecedenceCo",
      "https://remotive.com/remote-jobs/software-dev/12345",
    );
    assert.equal(result, "https://from-posting.example.com/careers");
    assert.deepEqual([...startedStages].sort(), ["clearbit", "posting", "tld"]);
  });

  it("returns Clearbit even when TLD probes finish faster", async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("autocomplete.clearbit.com")) {
        await abortableDelay(100, init?.signal ?? undefined);
        return new Response(JSON.stringify([{ name: "ClearbitWins", domain: "clearbit-official.dev" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "HEAD") {
        await abortableDelay(10, init?.signal ?? undefined);
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const result = await resolveCompanyWebsiteUrl("ClearbitWins");
    assert.equal(result, "https://clearbit-official.dev/");
  });

  it("aborts Clearbit and TLD probes immediately when Stage 1 (posting) resolves a valid URL", async () => {
    const signals = new Map<string, AbortSignal>();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.signal) signals.set(url, init.signal);

      if (url.startsWith("https://arbeitnow.com/")) {
        await abortableDelay(30, init?.signal ?? undefined);
        return new Response(makePostingHtml("https://posting-fast.io/"), { status: 200 });
      }
      if (url.includes("autocomplete.clearbit.com") || init?.method === "HEAD") {
        return waitUntilAborted(init?.signal ?? undefined);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const start = performance.now();
    const result = await resolveCompanyWebsiteUrl("FastPostingCo", "https://arbeitnow.com/jobs/999");
    const elapsed = performance.now() - start;

    assert.equal(result, "https://posting-fast.io/");
    assert.ok(elapsed < 400, `Expected immediate return on Stage 1 win, got ${Math.round(elapsed)}ms`);

    const clearbitSignal = [...signals.entries()].find(([u]) => u.includes("autocomplete.clearbit.com"))?.[1];
    const tldSignals = [...signals.entries()].filter(([u]) => u.includes("fastpostingco.")).map(([, s]) => s);
    assert.ok(clearbitSignal?.aborted, "Expected Clearbit signal to be aborted when Stage 1 succeeds");
    assert.equal(tldSignals.length, 3, "Expected all 3 TLD probes to have started");
    for (const s of tldSignals) {
      assert.ok(s.aborted, "Expected TLD probe signal to be aborted when Stage 1 succeeds");
    }
  });

  it("aborts TLD probes immediately when Stage 2 (Clearbit) resolves a valid URL even while Stage 1 is pending", async () => {
    const tldSignals: AbortSignal[] = [];
    let tldAbortedBeforePostingFinished = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://remotive.com/")) {
        await abortableDelay(120, init?.signal ?? undefined);
        tldAbortedBeforePostingFinished =
          tldSignals.length === 3 && tldSignals.every((s) => s.aborted);
        return new Response("<html>no json ld</html>", { status: 200 });
      }
      if (url.includes("autocomplete.clearbit.com")) {
        await abortableDelay(25, init?.signal ?? undefined);
        return new Response(JSON.stringify([{ name: "StageTwoCo", domain: "stagetwo.com" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "HEAD") {
        if (init.signal) tldSignals.push(init.signal);
        return waitUntilAborted(init?.signal ?? undefined);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const result = await resolveCompanyWebsiteUrl(
      "StageTwoCo",
      "https://remotive.com/remote-jobs/engineering/555",
    );
    assert.equal(result, "https://stagetwo.com/");
    assert.equal(
      tldAbortedBeforePostingFinished,
      true,
      "Expected TLD probes to be aborted as soon as Clearbit resolved, before Stage 1 finished",
    );
  });

  it("propagates caller AbortSignal to all in-flight stages and resolves without unhandled rejections", async () => {
    const capturedSignals: AbortSignal[] = [];
    let unhandledRejection: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandledRejection = reason;
    };
    process.on("unhandledRejection", onUnhandled);

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) capturedSignals.push(init.signal);
      return waitUntilAborted(init?.signal ?? undefined);
    }) as typeof globalThis.fetch;

    try {
      const callerController = new AbortController();
      const promise = resolveCompanyWebsiteUrl(
        "AbortTargetCo",
        "https://remotive.com/remote-jobs/design/404",
        { signal: callerController.signal },
      );

      await abortableDelay(30);
      assert.equal(capturedSignals.length, 5, "Expected posting + Clearbit + 3 TLD probes in flight");
      callerController.abort(new DOMException("Client disconnected", "AbortError"));

      const result = await promise;
      assert.equal(result, "");
      for (const s of capturedSignals) {
        assert.ok(s.aborted, "Expected every in-flight stage signal to be aborted");
      }

      // Give microtasks a tick to surface any unhandled rejections
      await abortableDelay(20);
      assert.equal(unhandledRejection, null, "Expected no unhandled rejections on caller abort");

      // Aborted lookup must NOT be negative-cached
      let nextCallNetworkCount = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        nextCallNetworkCount += 1;
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("autocomplete.clearbit.com")) {
          return new Response(JSON.stringify([{ name: "AbortTargetCo", domain: "aborttarget.com" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("", { status: 404 });
      }) as typeof globalThis.fetch;

      const retryResult = await resolveCompanyWebsiteUrl(
        "AbortTargetCo",
        "https://remotive.com/remote-jobs/design/404",
      );
      assert.equal(retryResult, "https://aborttarget.com/");
      assert.ok(nextCallNetworkCount > 0, "Expected aborted lookup not to be negative-cached");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("deduplicates concurrent in-flight lookups, isolates sibling abort, and serves subsequent calls from cache in <5ms", async () => {
    let fetchCount = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCount += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("autocomplete.clearbit.com")) {
        await abortableDelay(80, init?.signal ?? undefined);
        return new Response(JSON.stringify([{ name: "DedupeCo", domain: "dedupeco.io" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "HEAD") {
        await abortableDelay(120, init?.signal ?? undefined);
        return new Response(null, { status: 404 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const abortedCaller = new AbortController();
    const p1 = resolveCompanyWebsiteUrl("DedupeCo Inc.", undefined, { signal: abortedCaller.signal });
    const p2 = resolveCompanyWebsiteUrl("dedupeco");
    const p3 = resolveCompanyWebsiteUrl("DedupeCo LLC", "https://linkedin.com/jobs/123");

    await abortableDelay(20);
    abortedCaller.abort();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1, "", "Aborted caller should resolve immediately to empty string");
    assert.equal(r2, "https://dedupeco.io/", "Non-aborted sibling should still receive resolved URL");
    assert.equal(r3, "https://dedupeco.io/", "Normalized duplicate key should share the same in-flight lookup");
    // Only 1 Clearbit + 3 TLD probes = 4 fetches total across 3 concurrent callers
    assert.equal(fetchCount, 4, `Expected 4 total outbound fetches for 3 concurrent callers, got ${fetchCount}`);

    // Repeat lookup must hit cache with 0 network I/O and < 5ms latency
    const beforeCacheHits = fetchCount;
    const t0 = performance.now();
    const cached = await resolveCompanyWebsiteUrl("DedupeCo");
    const cacheElapsed = performance.now() - t0;

    assert.equal(cached, "https://dedupeco.io/");
    assert.equal(fetchCount, beforeCacheHits, "Expected 0 network calls on cache hit");
    assert.ok(cacheElapsed < 5, `Expected cache hit under 5ms, got ${cacheElapsed.toFixed(2)}ms`);
  });

  it("applies shorter negative-cache TTL for empty results and bounds cache size with LRU eviction", async () => {
    let now = 1_700_000_000_000;
    const origDateNow = Date.now;
    Date.now = () => now;

    try {
      let missNetworkCalls = 0;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        missNetworkCalls += 1;
        if (init?.method === "HEAD") {
          return new Response(null, { status: 404 });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof globalThis.fetch;

      const firstMiss = await resolveCompanyWebsiteUrl("UnreachableBrand");
      assert.equal(firstMiss, "");
      const callsAfterFirst = missNetworkCalls;
      assert.ok(callsAfterFirst > 0);

      // Within 60s negative TTL -> cached empty result, no network calls
      now += 30_000;
      const secondMiss = await resolveCompanyWebsiteUrl("UnreachableBrand");
      assert.equal(secondMiss, "");
      assert.equal(missNetworkCalls, callsAfterFirst, "Expected negative cache hit within 60s");

      // Past 60s negative TTL -> re-queries network
      now += 31_000;
      const thirdMiss = await resolveCompanyWebsiteUrl("UnreachableBrand");
      assert.equal(thirdMiss, "");
      assert.ok(missNetworkCalls > callsAfterFirst, "Expected negative cache entry to expire after 60s");

      // Verify bounded LRU eviction at 500 entries
      clearCompanyWebsiteUrlCache();
      let lruNetworkCalls = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        lruNetworkCalls += 1;
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("autocomplete.clearbit.com")) {
          const query = new URL(url).searchParams.get("query") ?? "co";
          return new Response(JSON.stringify([{ name: query, domain: `${query.toLowerCase()}.com` }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof globalThis.fetch;

      for (let i = 0; i < 501; i++) {
        await resolveCompanyWebsiteUrl(`BrandItem${i}`);
      }
      const callsBeforeCheck = lruNetworkCalls;
      // BrandItem500 (most recent) should still be cached
      const recent = await resolveCompanyWebsiteUrl("BrandItem500");
      assert.equal(recent, "https://branditem500.com/");
      assert.equal(lruNetworkCalls, callsBeforeCheck, "Expected most recent entry to remain cached");

      // BrandItem0 (oldest) should have been evicted by LRU cap of 500
      const evicted = await resolveCompanyWebsiteUrl("BrandItem0");
      assert.equal(evicted, "https://branditem0.com/");
      assert.ok(lruNetworkCalls > callsBeforeCheck, "Expected oldest entry to be evicted past 500 entries");
    } finally {
      Date.now = origDateNow;
    }
  });

  it("benchmark: worst-case latency with Remotive posting is <= 5.5s (max stage timeout, not 11.0s serial sum)", async () => {
    const abortTimes: Record<string, number> = {};
    const t0 = performance.now();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const stage = url.startsWith("https://remotive.com/")
        ? "posting"
        : url.includes("autocomplete.clearbit.com")
          ? "clearbit"
          : "tld";
      try {
        return await waitUntilAborted(init?.signal ?? undefined);
      } catch (err) {
        if (!(stage in abortTimes)) {
          abortTimes[stage] = performance.now() - t0;
        }
        throw err;
      }
    }) as typeof globalThis.fetch;

    const start = performance.now();
    const result = await resolveCompanyWebsiteUrl(
      "SlowTimeoutCo",
      "https://remotive.com/remote-jobs/backend/77777",
    );
    const elapsed = performance.now() - start;

    console.log(
      `# [benchmark] resolveCompanyWebsiteUrl (with posting): serial_baseline=11000ms parallel_actual=${Math.round(elapsed)}ms stage_timeouts=${JSON.stringify(
        Object.fromEntries(Object.entries(abortTimes).map(([k, v]) => [k, Math.round(v)])),
      )}`,
    );

    assert.equal(result, "");
    // Max single stage timeout is 5500ms; allow small timer jitter, strictly fail if sequential (>= 8000ms)
    assert.ok(
      elapsed < 6_200,
      `Expected parallel worst-case with posting near 5.5s (<6200ms), got ${Math.round(elapsed)}ms`,
    );
    assert.ok(
      abortTimes.tld < 3_500 && abortTimes.clearbit < 4_000,
      `Expected TLD (~2.5s) and Clearbit (~3.0s) to time out in parallel with posting (~5.5s), got ${JSON.stringify(abortTimes)}`,
    );
  });

  it("benchmark: worst-case latency without supported posting is <= 3.0s (max stage timeout, not 5.5s serial sum)", async () => {
    const abortTimes: Record<string, number> = {};
    const t0 = performance.now();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const stage = url.includes("autocomplete.clearbit.com") ? "clearbit" : "tld";
      try {
        return await waitUntilAborted(init?.signal ?? undefined);
      } catch (err) {
        if (!(stage in abortTimes)) {
          abortTimes[stage] = performance.now() - t0;
        }
        throw err;
      }
    }) as typeof globalThis.fetch;

    const start = performance.now();
    const result = await resolveCompanyWebsiteUrl("SlowNoPostCo");
    const elapsed = performance.now() - start;

    console.log(
      `# [benchmark] resolveCompanyWebsiteUrl (no posting): serial_baseline=5500ms parallel_actual=${Math.round(elapsed)}ms stage_timeouts=${JSON.stringify(
        Object.fromEntries(Object.entries(abortTimes).map(([k, v]) => [k, Math.round(v)])),
      )}`,
    );

    assert.equal(result, "");
    // Max single stage timeout is 3000ms; allow small timer jitter, strictly fail if sequential (>= 4500ms)
    assert.ok(
      elapsed < 3_600,
      `Expected parallel worst-case without posting near 3.0s (<3600ms), got ${Math.round(elapsed)}ms`,
    );
    assert.ok(
      abortTimes.tld < 3_200,
      `Expected TLD probes (~2.5s) to run concurrently with Clearbit (~3.0s), got ${JSON.stringify(abortTimes)}`,
    );
  });
});
