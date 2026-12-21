import type { existsSync as existsSyncFn } from "node:fs";
import type { lookup as lookupFn } from "node:dns/promises";
import type { createServer as createServerFn } from "node:http";
import type { AddressInfo, connect as connectFn } from "node:net";
import path from "node:path";
import type { Browser } from "playwright-core";
import { validateSafeUrl } from "@/lib/security/safe-fetch";

interface SharpPipeline {
  resize(options: { width: number }): {
    jpeg(options: { quality: number }): { toBuffer(): Promise<Buffer> };
  };
}

export async function captureWebsite(url: string) {
  const { url: target } = await validateSafeUrl(url, {
    allowedProtocols: ["https:"],
    allowNonStandardPorts: false,
  });
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    throw new Error("当前 Cloudflare 部署未启用浏览器截图，已使用标准排版。");
  }

  // Load Node-only capture helpers lazily so the Cloudflare Worker bundle stays lean.
  const load = process.getBuiltinModule("module").createRequire(`${process.cwd()}/package.json`);
  const fs = load("node:fs") as { existsSync: typeof existsSyncFn };
  const { lookup } = load("node:dns/promises") as { lookup: typeof lookupFn };
  const { createServer } = load("node:http") as { createServer: typeof createServerFn };
  const { connect } = load("node:net") as { connect: typeof connectFn };
  const ipaddr = load("ipaddr.js") as { process(address: string): { range(): string } };
  const { chromium } = load("playwright-core") as {
    chromium: {
      executablePath(): string;
      launch(options: {
        executablePath: string;
        chromiumSandbox: boolean;
        timeout: number;
        proxy: { server: string; bypass: string };
        args: string[];
      }): Promise<Browser>;
    };
  };
  const sharp = load("sharp") as (input: Buffer) => SharpPipeline;

  function browserPath() {
    return [
      process.env.CHROMIUM_PATH,
      ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
        .filter((root): root is string => Boolean(root))
        .flatMap((root) => [
          path.join(root, "Google/Chrome/Application/chrome.exe"),
          path.join(root, "Microsoft/Edge/Application/msedge.exe"),
        ]),
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      chromium.executablePath(),
    ].find((file) => file && fs.existsSync(file));
  }

  // Pin each TLS tunnel to a public address, including redirects, scripts and frames.
  // The browser never uses the user's profile or has direct access to local services.
  async function publicProxy() {
    const server = createServer((_request, response) => response.writeHead(403).end());
    server.on("connect", async (request, socket, head) => {
      socket.on("error", () => socket.destroy());
      try {
        const upstreamTarget = new URL(`https://${request.url}`);
        if (upstreamTarget.port || upstreamTarget.username || upstreamTarget.password) {
          return socket.destroy();
        }
        const host = upstreamTarget.hostname.replace(/^\[|\]$/g, "");
        const addresses = await lookup(host, { all: true, order: "ipv4first" });
        const address = addresses.find(({ address }) => ipaddr.process(address).range() === "unicast");
        if (!address || socket.destroyed || !server.listening) return socket.destroy();
        const upstream = connect(443, address.address);
        upstream.setTimeout(15000, () => upstream.destroy());
        socket.on("close", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
        upstream.on("close", () => socket.destroy());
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
    return { server, url: `http://127.0.0.1:${port}` };
  }

  const executablePath = browserPath();
  if (!executablePath) throw new Error("未找到可用于截图的 Chrome 或 Edge。");
  const proxy = await publicProxy();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      executablePath,
      chromiumSandbox: true,
      timeout: 10000,
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
      serviceWorkers: "block",
      acceptDownloads: false,
    });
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
    const thumbnail = await sharp(top).resize({ width: 560 }).jpeg({ quality: 72 }).toBuffer();
    return {
      images,
      styles,
      inspectedUrl: page.url(),
      thumbnail: `data:image/jpeg;base64,${thumbnail.toString("base64")}`,
    };
  } finally {
    proxy.server.close();
    await browser?.close();
  }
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
): Promise<ResumeVisualCheckResult | null> {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return null;
  }

  const load = process.getBuiltinModule("module").createRequire(`${process.cwd()}/package.json`);
  const fs = load("node:fs") as { existsSync: typeof existsSyncFn };
  const { chromium } = load("playwright-core") as {
    chromium: {
      executablePath(): string;
      launch(options: {
        executablePath: string;
        chromiumSandbox: boolean;
        timeout: number;
        args: string[];
      }): Promise<Browser>;
    };
  };
  const sharp = load("sharp") as (input: Buffer) => SharpPipeline;

  const executablePath = [
    process.env.CHROMIUM_PATH,
    ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
      .filter((root): root is string => Boolean(root))
      .flatMap((root) => [
        path.join(root, "Google/Chrome/Application/chrome.exe"),
        path.join(root, "Microsoft/Edge/Application/msedge.exe"),
      ]),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    chromium.executablePath(),
  ].find((file) => file && fs.existsSync(file));

  if (!executablePath) return null;

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      executablePath,
      chromiumSandbox: true,
      timeout: 8000,
      args: ["--disable-quic"],
    });
    const context = await browser.newContext({
      viewport: { width: 794, height: 1123 },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
      serviceWorkers: "block",
      acceptDownloads: false,
    });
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
    const resized = await sharp(rawShot)
      .resize({ width: 900 })
      .jpeg({ quality: 76 })
      .toBuffer();

    return {
      screenshotBase64: resized.toString("base64"),
      diagnostics,
    };
  } catch {
    return null;
  } finally {
    await browser?.close().catch(() => {});
  }
}
