import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createAbortableStreamsManager } from "@/lib/client/use-abortable-streams";
import { isAbortError, streamPostSse } from "@/lib/sse";

const REPO_ROOT = process.cwd();

describe("createAbortableStreamsManager", () => {
  it("registers keyed controllers and aborts the previous controller on superseding start", () => {
    const manager = createAbortableStreamsManager();
    assert.equal(manager.activeCount(), 0);

    const first = manager.start("ai-edit");
    assert.equal(manager.activeCount(), 1);
    assert.equal(manager.has("ai-edit"), true);
    assert.equal(first.signal.aborted, false);

    let firstAborted = false;
    first.signal.addEventListener("abort", () => {
      firstAborted = true;
    });

    const second = manager.start("ai-edit");
    assert.equal(firstAborted, true);
    assert.equal(first.signal.aborted, true);
    assert.equal(second.signal.aborted, false);
    assert.equal(manager.activeCount(), 1);
    assert.equal(manager.has("ai-edit"), true);

    // Controller identity guard: releasing the superseded first controller must NOT clear second
    assert.equal(manager.release("ai-edit", first), false);
    assert.equal(manager.activeCount(), 1);
    assert.equal(manager.has("ai-edit"), true);

    // Releasing the active second controller clears the slot and returns true
    assert.equal(manager.release("ai-edit", second), true);
    assert.equal(manager.activeCount(), 0);
    assert.equal(manager.has("ai-edit"), false);
  });

  it("aborts a single key and allows finally cleanup when no superseding request exists", () => {
    const manager = createAbortableStreamsManager();
    const hunt = manager.start("hunt");
    const tailor = manager.start("tailor:offer-1");
    assert.equal(manager.activeCount(), 2);

    manager.abort("hunt");
    assert.equal(hunt.signal.aborted, true);
    assert.equal(tailor.signal.aborted, false);
    assert.equal(manager.has("hunt"), false);
    assert.equal(manager.activeCount(), 1);

    // Aborted controller with no superseding request still returns true so UI can reset loading state
    assert.equal(manager.release("hunt", hunt), true);
    assert.equal(manager.activeCount(), 1);

    manager.abortAll();
    assert.equal(tailor.signal.aborted, true);
    assert.equal(manager.activeCount(), 0);
  });

  it("drops active stream count from N to 0 on abortAll (unmount / workspace reset)", () => {
    const manager = createAbortableStreamsManager();
    const c1 = manager.start("build");
    const c2 = manager.start("ai-edit");
    const c3 = manager.start("design-visual");
    assert.equal(manager.activeCount(), 3);

    manager.abortAll();
    assert.equal(manager.activeCount(), 0);
    assert.equal(c1.signal.aborted, true);
    assert.equal(c2.signal.aborted, true);
    assert.equal(c3.signal.aborted, true);
  });
});

describe("isAbortError & streamPostSse", () => {
  it("recognizes AbortError instances and rejects genuine network errors", () => {
    assert.equal(isAbortError(new DOMException("The operation was aborted.", "AbortError")), true);
    const customErr = new Error("Aborted");
    customErr.name = "AbortError";
    assert.equal(isAbortError(customErr), true);
    assert.equal(isAbortError({ name: "AbortError" }), true);

    assert.equal(isAbortError(new TypeError("Failed to fetch")), false);
    assert.equal(isAbortError(new Error("Network failure")), false);
    assert.equal(isAbortError(null), false);
    assert.equal(isAbortError(undefined), false);
    assert.equal(isAbortError("AbortError"), false);
  });

  it("forwards AbortSignal, cancels and releases reader in finally on mid-stream abort, and suppresses stale callbacks", async () => {
    const originalFetch = globalThis.fetch;
    let receivedSignal: AbortSignal | undefined;
    let readerCancelCalled = false;
    let lockReleased = false;
    const streamControl: {
      enqueue: ((text: string) => void) | null;
      error: ((err: unknown) => void) | null;
    } = { enqueue: null, error: null };

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      const encoder = new TextEncoder();

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamControl.enqueue = (text: string) => controller.enqueue(encoder.encode(text));
          streamControl.error = (err: unknown) => controller.error(err);
        },
      });

      const originalGetReader = stream.getReader.bind(stream);
      stream.getReader = (() => {
        const reader = originalGetReader();
        const originalCancel = reader.cancel.bind(reader);
        reader.cancel = (reason?: unknown) => {
          readerCancelCalled = true;
          return originalCancel(reason);
        };
        const originalReleaseLock = reader.releaseLock.bind(reader);
        reader.releaseLock = () => {
          lockReleased = true;
          originalReleaseLock();
        };
        return reader;
      }) as typeof stream.getReader;

      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    try {
      const manager = createAbortableStreamsManager();
      const controller = manager.start("design-visual");
      const traces: unknown[] = [];
      const results: unknown[] = [];
      const errors: string[] = [];

      let caughtError: unknown = null;
      const runPromise = streamPostSse(
        "/api/design-resume",
        { resumeId: "r1" },
        {
          onTrace: (ev) => traces.push(ev),
          onResult: (data) => results.push(data),
          onError: (msg) => errors.push(msg),
        },
        controller.signal,
      ).catch((err) => {
        caughtError = err;
      });

      // Wait for fetch to initialize stream
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(receivedSignal, controller.signal);

      streamControl.enqueue?.('event: trace\ndata: {"stage":"layout"}\n\n');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(traces.length, 1);

      // Abort mid-stream (simulating unmount or workspace reset)
      manager.abortAll();
      streamControl.error?.(new DOMException("The operation was aborted.", "AbortError"));
      await runPromise;

      assert.equal(isAbortError(caughtError), true);
      assert.equal(readerCancelCalled, true);
      assert.equal(lockReleased, true);
      assert.equal(results.length, 0);
      assert.equal(errors.length, 0);
      assert.equal(manager.activeCount(), 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("cancels underlying ReadableStream and drops stale result events when aborted between chunks", async () => {
    const originalFetch = globalThis.fetch;
    let underlyingCancelled = false;
    let lockReleased = false;
    const streamControl: { enqueue: ((text: string) => void) | null } = { enqueue: null };

    globalThis.fetch = (async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamControl.enqueue = (text: string) => controller.enqueue(encoder.encode(text));
        },
        cancel() {
          underlyingCancelled = true;
        },
      });
      const originalGetReader = stream.getReader.bind(stream);
      stream.getReader = (() => {
        const reader = originalGetReader();
        const originalReleaseLock = reader.releaseLock.bind(reader);
        reader.releaseLock = () => {
          lockReleased = true;
          originalReleaseLock();
        };
        return reader;
      }) as typeof stream.getReader;
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    try {
      const manager = createAbortableStreamsManager();
      const controller = manager.start("tailor:offer-1");
      const results: unknown[] = [];

      const runPromise = streamPostSse(
        "/api/tailor-offer",
        { offerId: "offer-1" },
        {
          onResult: (data) => results.push(data),
        },
        controller.signal,
      );

      await new Promise((r) => setTimeout(r, 10));
      // Abort first, then deliver a stale result chunk before read resolves
      manager.abortAll();
      streamControl.enqueue?.('event: result\ndata: {"patch":{"action":"upsert_offer"}}\n\n');
      await runPromise;

      assert.equal(results.length, 0);
      assert.equal(underlyingCancelled, true);
      assert.equal(lockReleased, true);
      assert.equal(manager.activeCount(), 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("delivers trace and result events and releases lock cleanly on normal completion", async () => {
    const originalFetch = globalThis.fetch;
    let lockReleased = false;

    globalThis.fetch = (async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: trace\ndata: {"label":"step1"}\n\n'));
          controller.enqueue(encoder.encode('event: result\ndata: {"ok":true}\n\n'));
          controller.close();
        },
      });
      const originalGetReader = stream.getReader.bind(stream);
      stream.getReader = (() => {
        const reader = originalGetReader();
        const originalReleaseLock = reader.releaseLock.bind(reader);
        reader.releaseLock = () => {
          lockReleased = true;
          originalReleaseLock();
        };
        return reader;
      }) as typeof stream.getReader;
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    try {
      const manager = createAbortableStreamsManager();
      const controller = manager.start("mentor");
      const traces: unknown[] = [];
      const results: Array<{ ok: boolean }> = [];

      await streamPostSse<{ ok: boolean }>(
        "/api/mentor",
        { userMessage: "hello" },
        {
          onTrace: (ev) => traces.push(ev),
          onResult: (data) => results.push(data),
        },
        controller.signal,
      );

      assert.equal(traces.length, 1);
      assert.deepEqual(results, [{ ok: true }]);
      assert.equal(lockReleased, true);
      assert.equal(manager.release("mentor", controller), true);
      assert.equal(manager.activeCount(), 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Parallel offer tailoring queue cancellation", () => {
  it("aborts both active workers and halts dequeuing remaining offers on abortAll without error banners", async () => {
    const manager = createAbortableStreamsManager();
    const queue = ["offer-1", "offer-2", "offer-3", "offer-4", "offer-5"];
    const startedIds: string[] = [];
    const abortedIds: string[] = [];
    const errorBanners: string[] = [];
    const storePatches: string[] = [];

    async function tailorOffer(offerId: string, batchSignal: AbortSignal) {
      if (batchSignal.aborted) return;
      const key = `tailor:${offerId}`;
      const controller = manager.start(key);
      startedIds.push(offerId);

      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (!controller.signal.aborted) {
              storePatches.push(offerId);
            }
            resolve();
          }, 5000);
          controller.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              abortedIds.push(offerId);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      } catch (err) {
        if (!isAbortError(err)) {
          errorBanners.push(`failed:${offerId}`);
        }
      } finally {
        manager.release(key, controller);
      }
    }

    const batchController = manager.start("tailor-batch");
    const workerCount = 2;
    const batchPromise = (async () => {
      try {
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (queue.length > 0 && !batchController.signal.aborted) {
              const next = queue.shift();
              if (!next || batchController.signal.aborted) break;
              await tailorOffer(next, batchController.signal);
            }
          }),
        );
      } finally {
        manager.release("tailor-batch", batchController);
      }
    })();

    // Let the 2 workers start their first offers
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(startedIds, ["offer-1", "offer-2"]);
    // 2 active offer streams + 1 batch controller
    assert.equal(manager.activeCount(), 3);

    // Simulate unmount or workspace reset
    manager.abortAll();
    await batchPromise;

    assert.equal(manager.activeCount(), 0);
    assert.deepEqual(abortedIds.sort(), ["offer-1", "offer-2"]);
    // Remaining 3 offers were never dequeued
    assert.deepEqual(queue, ["offer-3", "offer-4", "offer-5"]);
    assert.deepEqual(startedIds, ["offer-1", "offer-2"]);
    // Zero stale patches and zero spurious error banners
    assert.equal(storePatches.length, 0);
    assert.equal(errorBanners.length, 0);
  });
});

describe("Workspace view wiring contract", () => {
  it("wires useAbortableStreams and resetSignal across page.tsx and all five target components", async () => {
    const files = [
      "src/app/page.tsx",
      "src/components/app/ResumeBuilderView.tsx",
      "src/components/OfferHuntWorkspace.tsx",
      "src/components/app/ProfileMentorView.tsx",
      "src/components/app/WebsiteStyle.tsx",
      "src/components/app/ImportJdDrawer.tsx",
    ];
    const contents = Object.fromEntries(
      await Promise.all(
        files.map(async (rel) => [rel, await readFile(path.join(REPO_ROOT, rel), "utf8")]),
      ),
    );

    // page.tsx increments workspaceResetSignal on reset and reload and passes resetSignal to all 3 views
    assert.match(contents["src/app/page.tsx"], /setWorkspaceResetSignal/);
    assert.match(contents["src/app/page.tsx"], /resetSignal=\{workspaceResetSignal\}/);

    // All 5 target views use useAbortableStreams and isAbortError, with no legacy abortRef left behind
    for (const rel of files.slice(1)) {
      const src = contents[rel];
      assert.match(src, /useAbortableStreams/, `${rel} should use useAbortableStreams`);
      assert.match(src, /isAbortError/, `${rel} should use isAbortError`);
      assert.doesNotMatch(src, /\babortRef\b/, `${rel} should not retain legacy abortRef`);
    }

    // ImportJdDrawer aborts when open becomes false
    assert.match(contents["src/components/app/ImportJdDrawer.tsx"], /if \(!open\)\s*\{\s*streams\.abortAll\(\)/);
  });
});
