import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type http from "node:http";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { DnsLookupFn } from "@/lib/security/safe-fetch";
import { inspectPublicWork } from "./public-work-inspector.ts";

interface MockRouteResult {
  status: number;
  body: string;
  headers?: Record<string, string>;
  delayMs?: number;
  stall?: boolean;
}

interface RecordedRequest {
  url: string;
  hostname: string;
  aborted: boolean;
  startedAt: number;
}

/**
 * Creates a fake Node http/https request factory that honors AbortSignal immediately
 * and tracks started/aborted requests without opening real sockets.
 */
function createMockRequestFactory(
  handler: (url: URL, record: RecordedRequest) => MockRouteResult,
) {
  const requests: RecordedRequest[] = [];

  const requestFactory = () =>
    ((
      url: URL,
      opts: http.RequestOptions,
      cb: (res: http.IncomingMessage) => void,
    ) => {
      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      const record: RecordedRequest = {
        url: url.href,
        hostname: url.hostname,
        aborted: false,
        startedAt: performance.now(),
      };
      requests.push(record);

      const signal = opts.signal;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let finished = false;

      const cleanupSignal = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        if (finished) return;
        finished = true;
        record.aborted = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        cleanupSignal();
        queueMicrotask(() => {
          req.emit("error", new Error("aborted"));
        });
      };

      req.destroy = () => {
        onAbort();
      };

      req.end = () => {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });

        const route = handler(url, record);
        if (route.stall) {
          return;
        }

        const deliver = () => {
          if (finished || signal?.aborted) return;
          finished = true;
          cleanupSignal();

          const stream = new PassThrough();
          const res = stream as unknown as http.IncomingMessage;
          res.statusCode = route.status;
          res.statusMessage = route.status === 200 ? "OK" : "ERR";
          res.headers = route.headers ?? { "content-type": "text/html; charset=utf-8" };

          cb(res);
          queueMicrotask(() => {
            if (!stream.destroyed) {
              stream.end(route.body);
            }
          });
        };

        if (route.delayMs && route.delayMs > 0) {
          timer = setTimeout(deliver, route.delayMs);
        } else {
          queueMicrotask(deliver);
        }
      };

      return req;
    }) as unknown as typeof http.request;

  return { requestFactory, requests };
}

function createCountingDnsLookup() {
  const counts = new Map<string, number>();
  const dnsLookup: DnsLookupFn = async (hostname) => {
    counts.set(hostname, (counts.get(hostname) ?? 0) + 1);
    return [{ address: "93.184.216.34", family: 4 }];
  };
  return { dnsLookup, counts };
}

describe("inspectPublicWork hedged Jina + direct fetch", () => {
  it("completes well under 6,000ms via hedged direct fetch when Jina stalls, and cancels Jina", async () => {
    const { dnsLookup } = createCountingDnsLookup();
    const { requestFactory, requests } = createMockRequestFactory((url) => {
      if (url.hostname === "r.jina.ai") {
        return { status: 200, body: "", stall: true };
      }
      return {
        status: 200,
        delayMs: 25,
        body: "<html><body><h1>Backend Engineer</h1><p>Distributed systems, Go, TypeScript, Kubernetes.</p></body></html>",
      };
    });

    const t0 = performance.now();
    const result = await inspectPublicWork({
      url: "https://jobs.example.com/backend-swe",
      _fetchOptions: { dnsLookup, _requestFactory: requestFactory },
    });
    const elapsedMs = performance.now() - t0;

    assert.match(result, /^网页文本摘录（https:\/\/jobs\.example\.com\/backend-swe）：\n/);
    assert.match(result, /Backend Engineer/);
    assert.match(result, /Distributed systems/);
    assert.ok(
      elapsedMs >= 1450 && elapsedMs < 3000,
      `expected hedged completion within hedge+direct+grace window (<3000ms), got ${Math.round(elapsedMs)}ms`,
    );

    const jinaReq = requests.find((r) => r.hostname === "r.jina.ai");
    const directReq = requests.find((r) => r.hostname === "jobs.example.com");
    assert.ok(jinaReq, "expected Jina request to start");
    assert.ok(directReq, "expected hedged direct request to start");
    assert.equal(jinaReq.aborted, true, "stalled Jina request must be aborted once direct fetch wins");
  });

  it("returns Jina Markdown without starting the hedged direct fetch when Jina responds quickly", async () => {
    const { dnsLookup, counts } = createCountingDnsLookup();
    const jinaMarkdown =
      "# Senior Frontend Engineer\n\n" +
      "We are hiring a Senior Frontend Engineer to build high-throughput interactive design tools with React, TypeScript, and WebGL.";

    const { requestFactory, requests } = createMockRequestFactory((url) => {
      if (url.hostname === "r.jina.ai") {
        return { status: 200, delayMs: 20, body: jinaMarkdown };
      }
      throw new Error("direct fetch should not start when Jina returns quickly");
    });

    const t0 = performance.now();
    const result = await inspectPublicWork({
      url: "https://portfolio.example.com/work",
      _fetchOptions: { dnsLookup, _requestFactory: requestFactory },
    });
    const elapsedMs = performance.now() - t0;

    assert.match(result, /^网页内容摘录（https:\/\/portfolio\.example\.com\/work）：\n/);
    assert.match(result, /Senior Frontend Engineer/);
    assert.ok(elapsedMs < 500, `expected fast Jina completion <500ms, got ${Math.round(elapsedMs)}ms`);
    assert.equal(
      requests.filter((r) => r.hostname === "portfolio.example.com").length,
      0,
      "direct fetch must not be started when Jina responds before hedge delay",
    );
    assert.equal(counts.get("portfolio.example.com"), 1, "target host should be validated once");
  });

  it("executes exactly one target-host dnsLookup on non-GitHub fallback without redirects", async () => {
    const { dnsLookup, counts } = createCountingDnsLookup();
    const { requestFactory, requests } = createMockRequestFactory((url) => {
      if (url.hostname === "r.jina.ai") {
        // Thin Jina output (<= 80 chars) triggers immediate direct fallback
        return { status: 200, delayMs: 10, body: "Too short" };
      }
      return {
        status: 200,
        delayMs: 15,
        body: "<html><body><main>Full job description for Staff Infrastructure Engineer building storage systems.</main></body></html>",
      };
    });

    const t0 = performance.now();
    const result = await inspectPublicWork({
      url: "https://careers.example.org/infra-role",
      _fetchOptions: { dnsLookup, _requestFactory: requestFactory },
    });
    const elapsedMs = performance.now() - t0;

    assert.match(result, /^网页文本摘录（https:\/\/careers\.example\.org\/infra-role）：\n/);
    assert.match(result, /Staff Infrastructure Engineer/);
    assert.ok(
      elapsedMs < 500,
      `expected immediate direct fallback when Jina returns <=80 chars, got ${Math.round(elapsedMs)}ms`,
    );
    assert.equal(
      counts.get("careers.example.org"),
      1,
      `expected exactly 1 target-host dnsLookup (not 3), got ${counts.get("careers.example.org")}`,
    );
    assert.equal(requests.length, 2, "expected 1 Jina request + 1 direct request");
  });

  it("prefers Jina Markdown when Jina completes inside the short grace window after direct fetch", async () => {
    const { dnsLookup } = createCountingDnsLookup();
    const jinaMarkdown =
      "# Principal Product Designer\n\n" +
      "Own end-to-end design systems, interaction architecture, and cross-platform visual language for core workflows.";

    const { requestFactory } = createMockRequestFactory((url) => {
      if (url.hostname === "r.jina.ai") {
        // Finishes at ~1600ms: after hedge starts (1500ms) + direct finishes (1520ms), inside 300ms grace window
        return { status: 200, delayMs: 1600, body: jinaMarkdown };
      }
      return {
        status: 200,
        delayMs: 20,
        body: "<html><body><div>Raw direct HTML text</div></body></html>",
      };
    });

    const result = await inspectPublicWork({
      url: "https://design.example.io/role",
      _fetchOptions: { dnsLookup, _requestFactory: requestFactory },
    });

    assert.match(result, /^网页内容摘录（https:\/\/design\.example\.io\/role）：\n/);
    assert.match(result, /Principal Product Designer/);
  });

  it("cancels both in-flight Jina and direct requests immediately when caller AbortSignal aborts", async () => {
    const { dnsLookup } = createCountingDnsLookup();
    const { requestFactory, requests } = createMockRequestFactory(() => ({
      status: 200,
      body: "",
      stall: true,
    }));

    const controller = new AbortController();
    // Abort after hedge has launched both Jina (t=0) and direct (t=1500ms)
    const abortTimer = setTimeout(() => {
      controller.abort(new Error("caller cancelled"));
    }, 1650);

    const t0 = performance.now();
    try {
      const result = await inspectPublicWork({
        url: "https://slow.example.net/posting",
        signal: controller.signal,
        _fetchOptions: { dnsLookup, _requestFactory: requestFactory },
      });
      const elapsedMs = performance.now() - t0;

      assert.match(result, /超时或失败/);
      assert.ok(
        elapsedMs < 2200,
        `expected immediate cancellation after caller abort at 1650ms, got ${Math.round(elapsedMs)}ms`,
      );

      const jinaReq = requests.find((r) => r.hostname === "r.jina.ai");
      const directReq = requests.find((r) => r.hostname === "slow.example.net");
      assert.ok(jinaReq, "expected Jina request to have started");
      assert.ok(directReq, "expected direct request to have started");
      assert.equal(jinaReq.aborted, true, "in-flight Jina request must be aborted immediately");
      assert.equal(directReq.aborted, true, "in-flight direct request must be aborted immediately");
    } finally {
      clearTimeout(abortTimer);
    }
  });
});
