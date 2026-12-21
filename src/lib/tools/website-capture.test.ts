import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
  captureWebsite,
  closeWebsiteCapturePool,
  getWebsiteCapturePoolStats,
  renderResumeForVisualCheck,
} from "./website-capture.ts";

const SAMPLE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <style>
      body { font-family: sans-serif; margin: 0; padding: 24px; color: #111; background: #fff; }
      h1 { font-size: 24px; margin: 0 0 12px; }
      p { font-size: 13px; line-height: 1.5; }
    </style>
  </head>
  <body>
    <h1>OfferHunter Visual Check</h1>
    <p>Pooled Chromium verification resume with clean single-column A4 typography and zero overflow.</p>
  </body>
</html>`;

const POOL_SYMBOL = Symbol.for("offerhunt.websiteCapturePool");

function getRawBrowser(): { close(): Promise<void> } | null {
  const pool = (globalThis as Record<PropertyKey, unknown>)[POOL_SYMBOL] as
    | { browser: { close(): Promise<void> } | null }
    | undefined;
  return pool?.browser ?? null;
}

describe("website-capture shared Chromium pool", () => {
  after(async () => {
    delete process.env.CAPTURE_MAX_CONCURRENCY;
    delete process.env.CAPTURE_IDLE_TIMEOUT_MS;
    await closeWebsiteCapturePool();
  });

  it("reuses one warm Chromium browser across consecutive calls with low warm latency", async () => {
    process.env.CAPTURE_MAX_CONCURRENCY = "2";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "60000";
    await closeWebsiteCapturePool();

    // First call warms the singleton browser and proxy
    const coldStart = performance.now();
    const warmup = await renderResumeForVisualCheck(SAMPLE_HTML);
    const coldMs = performance.now() - coldStart;
    assert.ok(warmup && warmup.screenshotBase64.length > 100);
    const firstBrowser = getRawBrowser();
    assert.ok(firstBrowser, "expected singleton browser to be initialized");

    const warmDurations: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const result = await renderResumeForVisualCheck(SAMPLE_HTML);
      const elapsed = performance.now() - t0;
      warmDurations.push(elapsed);
      assert.ok(result && result.screenshotBase64.length > 100);
      assert.equal(result.diagnostics.horizontalOverflow, false);
      assert.strictEqual(getRawBrowser(), firstBrowser, "browser instance should be reused across calls");
    }

    const avgWarmMs = warmDurations.reduce((a, b) => a + b, 0) / warmDurations.length;
    assert.ok(
      avgWarmMs < 550 && avgWarmMs < coldMs,
      `expected warm average < 550ms and faster than cold (${coldMs.toFixed(1)}ms), got ${avgWarmMs.toFixed(1)}ms`,
    );

    const stats = getWebsiteCapturePoolStats();
    assert.equal(stats.hasBrowser, true);
    assert.equal(stats.browserConnected, true);
    assert.equal(stats.openContexts, 0);
    assert.equal(stats.activeCount, 0);
    assert.equal(stats.queuedCount, 0);
  });

  it("enforces CAPTURE_MAX_CONCURRENCY across 6 concurrent calls with a single browser", async () => {
    process.env.CAPTURE_MAX_CONCURRENCY = "2";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "60000";

    const browserBefore = getRawBrowser();
    assert.ok(browserBefore);

    let peakActive = 0;
    let peakOpenContexts = 0;
    let peakQueued = 0;

    const sampler = setInterval(() => {
      const s = getWebsiteCapturePoolStats();
      if (s.activeCount > peakActive) peakActive = s.activeCount;
      if (s.openContexts > peakOpenContexts) peakOpenContexts = s.openContexts;
      if (s.queuedCount > peakQueued) peakQueued = s.queuedCount;
    }, 10);

    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => renderResumeForVisualCheck(SAMPLE_HTML)),
      );
      for (const res of results) {
        assert.ok(res && res.screenshotBase64.length > 100);
      }
    } finally {
      clearInterval(sampler);
    }

    assert.ok(peakActive <= 2, `peakActive (${peakActive}) exceeded CAPTURE_MAX_CONCURRENCY=2`);
    assert.ok(peakOpenContexts <= 2, `peakOpenContexts (${peakOpenContexts}) exceeded 2`);
    assert.ok(peakQueued > 0, "expected excess concurrent calls to queue behind semaphore");
    assert.strictEqual(getRawBrowser(), browserBefore, "must keep a single Chromium browser instance");

    const finalStats = getWebsiteCapturePoolStats();
    assert.equal(finalStats.activeCount, 0);
    assert.equal(finalStats.queuedCount, 0);
    assert.equal(finalStats.openContexts, 0);
  });

  it("auto-recovers when the pooled browser disconnects or crashes", async () => {
    process.env.CAPTURE_MAX_CONCURRENCY = "2";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "60000";

    const prevBrowser = getRawBrowser();
    assert.ok(prevBrowser, "expected active browser before simulated crash");

    await prevBrowser.close();
    // Allow disconnected event handler to fire
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getWebsiteCapturePoolStats().hasBrowser, false);

    const recovered = await renderResumeForVisualCheck(SAMPLE_HTML);
    assert.ok(recovered && recovered.screenshotBase64.length > 100);

    const nextBrowser = getRawBrowser();
    assert.ok(nextBrowser, "expected browser to be recreated after disconnect");
    assert.notStrictEqual(nextBrowser, prevBrowser, "expected a fresh browser instance after crash");
    assert.equal(getWebsiteCapturePoolStats().openContexts, 0);
  });

  it("immediately evicts queued waiters and aborts stalled active captures via AbortSignal", async () => {
    process.env.CAPTURE_MAX_CONCURRENCY = "1";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "60000";

    // Unicast address that stalls on TCP connect through the SSRF-pinned CONNECT proxy
    const stalledUrl = "https://93.184.216.34/";
    const activeController = new AbortController();
    const queuedController = new AbortController();

    const activeStart = performance.now();
    const activePromise = captureWebsite(stalledUrl, activeController.signal);

    // Wait briefly so activePromise holds the single slot
    await new Promise((r) => setTimeout(r, 100));
    const queuedStart = performance.now();
    const queuedPromise = captureWebsite(stalledUrl, queuedController.signal);

    assert.equal(getWebsiteCapturePoolStats().queuedCount, 1);

    // Abort queued call first — must evict immediately while active call is still running
    queuedController.abort("client disconnected while queued");
    await assert.rejects(queuedPromise, (err: unknown) => {
      return err instanceof Error && err.name === "AbortError";
    });
    const queuedAbortElapsed = performance.now() - queuedStart;
    assert.ok(
      queuedAbortElapsed < 250,
      `queued abort took too long: ${queuedAbortElapsed.toFixed(1)}ms`,
    );
    assert.equal(getWebsiteCapturePoolStats().queuedCount, 0);

    // Now abort the active stalled capture at ~500ms total
    const remainingMs = Math.max(0, 500 - (performance.now() - activeStart));
    setTimeout(() => activeController.abort("capture timeout"), remainingMs);

    await assert.rejects(activePromise, (err: unknown) => {
      return err instanceof Error && err.name === "AbortError";
    });
    const activeAbortElapsed = performance.now() - activeStart;
    assert.ok(
      activeAbortElapsed < 1000,
      `active capture abort took ${activeAbortElapsed.toFixed(1)}ms (expected < 1000ms)`,
    );

    // Give context close events a moment to settle
    await new Promise((r) => setTimeout(r, 150));
    const afterAbortStats = getWebsiteCapturePoolStats();
    assert.equal(afterAbortStats.activeCount, 0);
    assert.equal(afterAbortStats.openContexts, 0);

    // Pool should remain healthy for subsequent captures
    const afterCheck = await renderResumeForVisualCheck(SAMPLE_HTML);
    assert.ok(afterCheck && afterCheck.screenshotBase64.length > 100);
  });

  it("preserves SSRF blocking for non-unicast addresses", async () => {
    process.env.CAPTURE_MAX_CONCURRENCY = "2";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "60000";

    await assert.rejects(captureWebsite("https://127.0.0.1/"), (err: unknown) => {
      return err instanceof Error && err.name !== "AbortError";
    });
    await assert.rejects(captureWebsite("https://198.51.100.1/"), (err: unknown) => {
      return err instanceof Error && err.name !== "AbortError";
    });
    assert.equal(getWebsiteCapturePoolStats().openContexts, 0);
  });

  it("closes the pooled browser and proxy after the idle timeout", async () => {
    process.env.CAPTURE_MAX_CONCURRENCY = "2";
    process.env.CAPTURE_IDLE_TIMEOUT_MS = "250";

    const res = await renderResumeForVisualCheck(SAMPLE_HTML);
    assert.ok(res && res.screenshotBase64.length > 100);
    assert.equal(getWebsiteCapturePoolStats().hasBrowser, true);
    assert.equal(getWebsiteCapturePoolStats().hasProxy, true);

    await new Promise((r) => setTimeout(r, 500));
    const idleStats = getWebsiteCapturePoolStats();
    assert.equal(idleStats.hasBrowser, false, "browser should close after idle timeout");
    assert.equal(idleStats.hasProxy, false, "proxy should close after idle timeout");
    assert.equal(idleStats.activeProxySockets, 0, "proxy sockets should all be closed");
  });
});
