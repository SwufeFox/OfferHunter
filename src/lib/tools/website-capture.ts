import type { existsSync as existsSyncFn } from "node:fs";
import type { lookup as lookupFn } from "node:dns/promises";
import type { createServer as createServerFn, Server as HttpServer } from "node:http";
import type { AddressInfo, connect as connectFn } from "node:net";
import type { Duplex } from "node:stream";
import path from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions } from "playwright-core";

interface SharpPipeline {
  resize(options: { width: number }): {
    jpeg(options: { quality: number }): { toBuffer(): Promise<Buffer> };
  };
}

interface NodeCaptureDeps {
  fs: { existsSync: typeof existsSyncFn };
  lookup: typeof lookupFn;
  createServer: typeof createServerFn;
  connect: typeof connectFn;
  ipaddr: { process(address: string): { range(): string } };
  chromium: {
    executablePath(): string;
    launch(options: {
      executablePath: string;
      chromiumSandbox: boolean;
      timeout: number;
      proxy?: { server: string; bypass: string };
      args: string[];
    }): Promise<Browser>;
  };
  sharp: (input: Buffer) => SharpPipeline;
}

interface SharedProxyHandle {
  server: HttpServer;
  url: string;
  sockets: Set<Duplex>;
}

interface SemaphoreWaiter {
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface WebsiteCapturePoolState {
  deps: NodeCaptureDeps | null;
  cachedBrowserPath: string | null | undefined;
  cachedChromiumPathEnv: string | undefined;
  proxy: SharedProxyHandle | null;
  proxyStartPromise: Promise<SharedProxyHandle> | null;
  browser: Browser | null;
  browserLaunchPromise: Promise<Browser> | null;
  activeCount: number;
  waitQueue: SemaphoreWaiter[];
  idleTimer: ReturnType<typeof setTimeout> | null;
  shutdownHooksRegistered: boolean;
  closing: boolean;
}

const POOL_SYMBOL = Symbol.for("offerhunt.websiteCapturePool");
const GLOBAL_POOL_CLEANUP_KEY = "__offerHuntCloseCapturePool";
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

function getPoolState(): WebsiteCapturePoolState {
  const g = globalThis as Record<PropertyKey, unknown>;
  let state = g[POOL_SYMBOL] as WebsiteCapturePoolState | undefined;
  if (!state) {
    state = {
      deps: null,
      cachedBrowserPath: undefined,
      cachedChromiumPathEnv: undefined,
      proxy: null,
      proxyStartPromise: null,
      browser: null,
      browserLaunchPromise: null,
      activeCount: 0,
      waitQueue: [],
      idleTimer: null,
      shutdownHooksRegistered: false,
      closing: false,
    };
    g[POOL_SYMBOL] = state;
  }
  return state;
}

function getMaxConcurrency(): number {
  const raw = Number(process.env.CAPTURE_MAX_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  return DEFAULT_MAX_CONCURRENCY;
}

function getIdleTimeoutMs(): number {
  const raw = Number(process.env.CAPTURE_IDLE_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return DEFAULT_IDLE_TIMEOUT_MS;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason
        : "The operation was aborted.";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

// Load Node-only capture helpers lazily so the Cloudflare Worker bundle stays lean.
function loadNodeCaptureDeps(): NodeCaptureDeps {
  const pool = getPoolState();
  if (pool.deps) return pool.deps;

  const load = process.getBuiltinModule("module").createRequire(`${process.cwd()}/package.json`);
  const fs = load("node:fs") as { existsSync: typeof existsSyncFn };
  const { lookup } = load("node:dns/promises") as { lookup: typeof lookupFn };
  const { createServer } = load("node:http") as { createServer: typeof createServerFn };
  const { connect } = load("node:net") as { connect: typeof connectFn };
  const ipaddr = load("ipaddr.js") as { process(address: string): { range(): string } };
  const { chromium } = load("playwright-core") as {
    chromium: NodeCaptureDeps["chromium"];
  };
  const sharp = load("sharp") as (input: Buffer) => SharpPipeline;

  pool.deps = { fs, lookup, createServer, connect, ipaddr, chromium, sharp };
  return pool.deps;
}

function resolveBrowserPath(deps: NodeCaptureDeps): string | undefined {
  const pool = getPoolState();
  const currentEnv = process.env.CHROMIUM_PATH;
  if (pool.cachedBrowserPath !== undefined && pool.cachedChromiumPathEnv === currentEnv) {
    return pool.cachedBrowserPath ?? undefined;
  }

  const found = [
    currentEnv,
    ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
      .filter((root): root is string => Boolean(root))
      .flatMap((root) => [
        path.join(root, "Google/Chrome/Application/chrome.exe"),
        path.join(root, "Microsoft/Edge/Application/msedge.exe"),
      ]),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    deps.chromium.executablePath(),
  ].find((file) => file && deps.fs.existsSync(file));

  pool.cachedChromiumPathEnv = currentEnv;
  pool.cachedBrowserPath = found ?? null;
  return found;
}

function clearIdleTimer() {
  const pool = getPoolState();
  if (pool.idleTimer) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = null;
  }
}

function scheduleIdleClose() {
  const pool = getPoolState();
  clearIdleTimer();
  if (pool.activeCount > 0 || pool.waitQueue.length > 0) return;
  if (!pool.browser && !pool.proxy) return;

  const idleMs = getIdleTimeoutMs();
  pool.idleTimer = setTimeout(() => {
    pool.idleTimer = null;
    if (pool.activeCount === 0 && pool.waitQueue.length === 0) {
      void closeWebsiteCapturePool();
    }
  }, idleMs);
  pool.idleTimer.unref?.();
}

function registerShutdownHooks() {
  const pool = getPoolState();
  if (pool.shutdownHooksRegistered) return;
  pool.shutdownHooksRegistered = true;

  (globalThis as Record<string, unknown>)[GLOBAL_POOL_CLEANUP_KEY] = closeWebsiteCapturePool;

  if (typeof process === "undefined" || typeof process.once !== "function") return;

  const attachSignal = (sig: "SIGINT" | "SIGTERM", exitCode: number) => {
    if (process.listenerCount(sig) === 0) {
      process.once(sig, () => {
        void closeWebsiteCapturePool().finally(() => process.exit(exitCode));
      });
    } else {
      process.once(sig, () => {
        void closeWebsiteCapturePool();
      });
    }
  };

  attachSignal("SIGINT", 130);
  attachSignal("SIGTERM", 143);
}

// Pin each TLS tunnel to a public address, including redirects, scripts and frames.
// The browser never uses the user's profile or has direct access to local services.
async function ensureSharedProxy(deps: NodeCaptureDeps): Promise<SharedProxyHandle> {
  const pool = getPoolState();
  if (pool.proxy && pool.proxy.server.listening) {
    return pool.proxy;
  }
  if (pool.proxyStartPromise) {
    return pool.proxyStartPromise;
  }

  pool.proxyStartPromise = (async () => {
    const sockets = new Set<Duplex>();
    const server = deps.createServer((_request, response) => response.writeHead(403).end());
    server.on("connect", async (request, socket, head) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      try {
        const upstreamTarget = new URL(`https://${request.url}`);
        if (upstreamTarget.port || upstreamTarget.username || upstreamTarget.password) {
          return socket.destroy();
        }
        const host = upstreamTarget.hostname.replace(/^\[|\]$/g, "");
        const addresses = await deps.lookup(host, { all: true, order: "ipv4first" });
        const address = addresses.find(({ address }) => deps.ipaddr.process(address).range() === "unicast");
        if (!address || socket.destroyed || !server.listening) return socket.destroy();
        const upstream = deps.connect(443, address.address);
        sockets.add(upstream);
        upstream.setTimeout(15000, () => upstream.destroy());
        socket.on("close", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
        upstream.on("close", () => {
          sockets.delete(upstream);
          socket.destroy();
        });
        upstream.on("connect", () => {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(socket).pipe(upstream);
        });
      } catch {
        socket.destroy();
      }
    });

    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
    await promise;

    const { port } = server.address() as AddressInfo;
    const handle: SharedProxyHandle = {
      server,
      url: `http://127.0.0.1:${port}`,
      sockets,
    };

    server.once("close", () => {
      if (pool.proxy === handle) {
        pool.proxy = null;
      }
    });

    if (pool.closing) {
      server.close();
      throw new Error("Capture pool is shutting down.");
    }

    pool.proxy = handle;
    return handle;
  })();

  try {
    return await pool.proxyStartPromise;
  } finally {
    pool.proxyStartPromise = null;
  }
}

async function ensureSharedBrowser(deps: NodeCaptureDeps): Promise<Browser> {
  const pool = getPoolState();

  // If the proxy died while the browser remained connected, recycle the browser so it binds to the new proxy.
  if (pool.browser && (!pool.browser.isConnected() || !pool.proxy?.server.listening)) {
    const stale = pool.browser;
    pool.browser = null;
    void stale.close().catch(() => {});
  }

  if (pool.browser && pool.browser.isConnected()) {
    return pool.browser;
  }

  if (pool.browserLaunchPromise) {
    return pool.browserLaunchPromise;
  }

  const executablePath = resolveBrowserPath(deps);
  if (!executablePath) {
    throw new Error("未找到可用于截图的 Chrome 或 Edge。");
  }

  registerShutdownHooks();

  pool.browserLaunchPromise = (async () => {
    const proxy = await ensureSharedProxy(deps);
    const browser = await deps.chromium.launch({
      executablePath,
      chromiumSandbox: true,
      timeout: 10000,
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });

    browser.on("disconnected", () => {
      if (pool.browser === browser) {
        pool.browser = null;
        clearIdleTimer();
      }
    });

    if (pool.closing) {
      await browser.close().catch(() => {});
      throw new Error("Capture pool is shutting down.");
    }

    pool.browser = browser;
    return browser;
  })();

  try {
    return await pool.browserLaunchPromise;
  } finally {
    pool.browserLaunchPromise = null;
  }
}

function makeSlotReleaser(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;

    const pool = getPoolState();
    pool.activeCount = Math.max(0, pool.activeCount - 1);

    const maxConcurrency = getMaxConcurrency();
    while (pool.activeCount < maxConcurrency && pool.waitQueue.length > 0) {
      const next = pool.waitQueue.shift()!;
      next.cleanup();
      pool.activeCount += 1;
      next.resolve(makeSlotReleaser());
    }

    if (pool.activeCount === 0 && pool.waitQueue.length === 0) {
      scheduleIdleClose();
    }
  };
}

async function acquireCaptureSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const pool = getPoolState();
  clearIdleTimer();

  if (pool.activeCount < getMaxConcurrency()) {
    pool.activeCount += 1;
    return makeSlotReleaser();
  }

  return new Promise<() => void>((resolve, reject) => {
    const onAbort = () => {
      const idx = pool.waitQueue.indexOf(waiter);
      if (idx >= 0) {
        pool.waitQueue.splice(idx, 1);
      }
      waiter.cleanup();
      reject(createAbortError(signal?.reason));
    };

    const waiter: SemaphoreWaiter = {
      resolve,
      reject,
      cleanup: () => {
        signal?.removeEventListener("abort", onAbort);
      },
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pool.waitQueue.push(waiter);
  });
}

async function runWithPooledContext<T>(params: {
  deps: NodeCaptureDeps;
  signal?: AbortSignal;
  contextOptions: BrowserContextOptions;
  task: (context: BrowserContext) => Promise<T>;
}): Promise<T> {
  const { deps, signal, contextOptions, task } = params;
  const release = await acquireCaptureSlot(signal);

  let context: BrowserContext | undefined;
  let aborted = false;
  let rejectAbort: ((err: unknown) => void) | null = null;

  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
      })
    : null;

  const onAbort = () => {
    aborted = true;
    void context?.close().catch(() => {});
    rejectAbort?.(createAbortError(signal?.reason));
  };

  if (signal) {
    if (signal.aborted) {
      release();
      throw createAbortError(signal.reason);
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const raceAbort = <R>(promise: Promise<R>): Promise<R> =>
    abortPromise ? Promise.race([promise, abortPromise]) : promise;

  try {
    const browser = await raceAbort(ensureSharedBrowser(deps));
    const createdContext = await raceAbort(
      browser.newContext(contextOptions).then((ctx) => {
        if (aborted) {
          void ctx.close().catch(() => {});
        } else {
          context = ctx;
        }
        return ctx;
      }),
    );
    context = createdContext;
    return await raceAbort(task(createdContext));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    const ctxToClose = context;
    context = undefined;
    await ctxToClose?.close().catch(() => {});
    release();
  }
}

/**
 * Closes the shared Chromium browser and local SSRF-pinned CONNECT proxy.
 * Safe to call multiple times or when the pool is already closed.
 */
export async function closeWebsiteCapturePool(): Promise<void> {
  const pool = getPoolState();
  clearIdleTimer();
  pool.closing = true;
  try {
    if (pool.browserLaunchPromise) {
      await pool.browserLaunchPromise.catch(() => {});
    }
    const browser = pool.browser;
    pool.browser = null;
    if (browser) {
      await browser.close().catch(() => {});
    }

    if (pool.proxyStartPromise) {
      await pool.proxyStartPromise.catch(() => {});
    }
    const proxy = pool.proxy;
    pool.proxy = null;
    if (proxy) {
      for (const socket of proxy.sockets) {
        socket.destroy();
      }
      proxy.sockets.clear();
      await new Promise<void>((resolve) => {
        if (!proxy.server.listening) return resolve();
        proxy.server.close(() => resolve());
      });
    }
  } finally {
    pool.closing = false;
  }
}

/**
 * Returns a read-only snapshot of the current capture pool state.
 */
export function getWebsiteCapturePoolStats() {
  const pool = getPoolState();
  const browserConnected = Boolean(pool.browser?.isConnected());
  return {
    hasBrowser: Boolean(pool.browser),
    browserConnected,
    openContexts: browserConnected && pool.browser ? pool.browser.contexts().length : 0,
    hasProxy: Boolean(pool.proxy?.server.listening),
    activeProxySockets: pool.proxy ? pool.proxy.sockets.size : 0,
    activeCount: pool.activeCount,
    queuedCount: pool.waitQueue.length,
    maxConcurrency: getMaxConcurrency(),
  };
}

export async function captureWebsite(url: string, signal?: AbortSignal) {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    throw new Error("当前 Cloudflare 部署未启用浏览器截图，已使用标准排版。");
  }
  const target = new URL(url);
  if (target.protocol !== "https:" || target.port || target.username || target.password) {
    throw new Error("请输入公开的 HTTPS 官网地址。");
  }
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const deps = loadNodeCaptureDeps();
  const executablePath = resolveBrowserPath(deps);
  if (!executablePath) throw new Error("未找到可用于截图的 Chrome 或 Edge。");

  return runWithPooledContext({
    deps,
    signal,
    contextOptions: {
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
      serviceWorkers: "block",
      acceptDownloads: false,
    },
    task: async (context) => {
      const page = await context.newPage();
      page.setDefaultTimeout(4500);
      await context.route("**/*", (route) => {
        const request = route.request();
        if (
          request.method() !== "GET" ||
          request.resourceType() === "media" ||
          (request.isNavigationRequest() && request.frame() !== page.mainFrame())
        )
          return route.abort();
        return route.continue();
      });
      const response = await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 16000 });
      if (!response?.ok()) throw new Error("官网未返回可用页面。");
      await page.waitForFunction(
        () => document.body && (document.body.innerText.trim().length > 35 || document.images.length > 1),
      );
      await page.evaluate(async () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, 2600);
        const images = Array.from(document.images)
          .filter((img) => img.getBoundingClientRect().top < innerHeight)
          .slice(0, 8);
        await Promise.race([
          Promise.all([document.fonts.ready, ...images.map((img) => img.decode().catch(() => undefined))]),
          promise,
        ]);
        clearTimeout(timer);
      });
      const styles = await page.evaluate(() => {
        const visible = Array.from(
          document.querySelectorAll<HTMLElement>("h1,h2,h3,p,a,button,[role=button],article,section,main"),
        ).filter((e) => {
          const rect = e.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.top < innerHeight * 2 &&
            getComputedStyle(e).visibility === "visible"
          );
        });
        const sample = (e: Element) => {
          const css = getComputedStyle(e);
          return {
            font: css.fontFamily.slice(0, 100),
            size: parseFloat(css.fontSize),
            weight: parseInt(css.fontWeight),
            text: css.color,
            bg: css.backgroundColor,
            align: css.textAlign,
            radius: css.borderTopLeftRadius,
          };
        };
        const headings = visible
          .filter((e) => /^H[1-3]$/.test(e.tagName))
          .map(sample)
          .sort((a, b) => b.size - a.size);
        const controls = visible
          .filter(
            (e) =>
              e.matches("a,button,[role=button]") &&
              getComputedStyle(e).backgroundColor !== "rgba(0, 0, 0, 0)",
          )
          .slice(0, 5);
        return {
          title: document.title.slice(0, 100),
          body: sample(document.body),
          heading: headings[0],
          controls: controls.map(sample),
          height: document.documentElement.scrollHeight,
        };
      });
      const options = { type: "jpeg", quality: 80, animations: "disabled", timeout: 6000 } as const;
      const top = await page.screenshot(options);
      const images = [top];
      if (styles.height > 1150) {
        await page.evaluate(() => window.scrollTo({ top: innerHeight * 0.9, behavior: "instant" }));
        await page.evaluate(() => {
          const { promise, resolve } = Promise.withResolvers<void>();
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          return promise;
        });
        images.push(await page.screenshot(options));
      }
      const thumbnail = await deps.sharp(top).resize({ width: 560 }).jpeg({ quality: 72 }).toBuffer();
      return {
        images,
        styles,
        inspectedUrl: page.url(),
        thumbnail: `data:image/jpeg;base64,${thumbnail.toString("base64")}`,
      };
    },
  });
}

export interface ResumeVisualCheckResult {
  screenshotBase64: string;
  diagnostics: {
    pageHeightPx: number;
    horizontalOverflow: boolean;
    crushedElements: Array<{ tag: string; width: number; sample: string }>;
  };
}

/**
 * Renders generated A4 resume HTML completely offline in headless Chromium,
 * captures a full-page JPEG screenshot, and detects layout defects (horizontal overflow,
 * narrow crushed text columns) so the AI designer can visually inspect and auto-repair its own output.
 */
export async function renderResumeForVisualCheck(
  html: string,
  signal?: AbortSignal,
): Promise<ResumeVisualCheckResult | null> {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return null;
  }
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const deps = loadNodeCaptureDeps();
  const executablePath = resolveBrowserPath(deps);
  if (!executablePath) return null;

  try {
    return await runWithPooledContext({
      deps,
      signal,
      contextOptions: {
        viewport: { width: 794, height: 1123 },
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
        serviceWorkers: "block",
        acceptDownloads: false,
      },
      task: async (context) => {
        const page = await context.newPage();
        await context.route("**/*", (route) => route.abort());
        await page.setContent(html, { waitUntil: "load", timeout: 4000 });

        const diagnostics = await page.evaluate(() => {
          const root = document.documentElement;
          const horizontalOverflow = root.scrollWidth > root.clientWidth + 6;
          const pageHeightPx = Math.round(document.body.scrollHeight);
          const crushedElements: Array<{ tag: string; width: number; sample: string }> = [];

          for (const el of Array.from(document.querySelectorAll("li, p"))) {
            const text = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (text.length < 18) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.width < 175 && rect.height > 70) {
              crushedElements.push({
                tag: el.tagName.toLowerCase(),
                width: Math.round(rect.width),
                sample: text.slice(0, 36),
              });
              if (crushedElements.length >= 4) break;
            }
          }

          return { pageHeightPx, horizontalOverflow, crushedElements };
        });

        const rawShot = await page.screenshot({
          type: "jpeg",
          quality: 80,
          fullPage: true,
          timeout: 5000,
        });
        const resized = await deps.sharp(rawShot)
          .resize({ width: 900 })
          .jpeg({ quality: 76 })
          .toBuffer();

        return {
          screenshotBase64: resized.toString("base64"),
          diagnostics,
        };
      },
    });
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw err;
    }
    return null;
  }
}
