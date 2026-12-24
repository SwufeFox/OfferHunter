import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import module from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  SafeUrlError,
  isBlockedHostname,
  isUnicastIp,
  safeFetch,
  validateSafeUrl,
  type DnsLookupFn,
} from "./safe-fetch.ts";

// Register a minimal @/* path alias hook so Node's native test runner can import src/lib/tools/*.ts
const srcRoot = path.resolve(process.cwd(), "src");
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const basePath = path.join(srcRoot, specifier.slice(2));
      for (const candidate of [`${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
        if (fs.existsSync(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        server,
        port,
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

test("isUnicastIp classifies public vs non-unicast IPv4 and IPv6 addresses", () => {
  assert.equal(isUnicastIp("93.184.216.34"), true);
  assert.equal(isUnicastIp("1.1.1.1"), true);
  assert.equal(isUnicastIp("2606:4700:4700::1111"), true);

  const blockedIps = [
    "127.0.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.254",
    "::1",
    "[::1]",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
  ];
  for (const ip of blockedIps) {
    assert.equal(isUnicastIp(ip), false, `expected ${ip} to be non-unicast`);
  }
});

test("isBlockedHostname blocks localhost, trailing dots, .local, and .internal", () => {
  assert.equal(isBlockedHostname("localhost"), true);
  assert.equal(isBlockedHostname("LOCALHOST."), true);
  assert.equal(isBlockedHostname("sub.localhost"), true);
  assert.equal(isBlockedHostname("printer.local"), true);
  assert.equal(isBlockedHostname("metadata.google.internal"), true);
  assert.equal(isBlockedHostname("1.0.0.127.in-addr.arpa"), true);
  assert.equal(isBlockedHostname("example.com"), false);
});

test("validateSafeUrl blocks loopback, bracketed IPv6, IPv4-mapped IPv6, RFC 1918, link-local, ULA, and CGNAT", async () => {
  const blockedUrls = [
    "http://[::1]/",
    "https://[::1]/secret",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "https://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://127.0.0.1/admin",
    "http://10.0.0.1/",
    "http://172.16.0.5/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://[fc00::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://0.0.0.0/",
    "http://localhost/",
    "http://localhost./",
    "https://metadata.google.internal/",
    "https://service.local/",
  ];

  for (const url of blockedUrls) {
    await assert.rejects(
      () => validateSafeUrl(url, { allowedProtocols: ["https:", "http:"] }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
      `expected ${url} to be rejected as PRIVATE_HOST`,
    );
  }
});

test("validateSafeUrl enforces scheme, credentials, and standard port restrictions", async () => {
  const publicDns: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

  await assert.rejects(
    () => validateSafeUrl("http://example.com/", { dnsLookup: publicDns }),
    (err: unknown) => err instanceof SafeUrlError && err.code === "DISALLOWED_PROTOCOL",
  );

  await assert.rejects(
    () =>
      validateSafeUrl("file:///etc/passwd", {
        allowedProtocols: ["https:", "http:"],
        dnsLookup: publicDns,
      }),
    (err: unknown) => err instanceof SafeUrlError && err.code === "DISALLOWED_PROTOCOL",
  );

  await assert.rejects(
    () => validateSafeUrl("https://user:pass@example.com/", { dnsLookup: publicDns }),
    (err: unknown) => err instanceof SafeUrlError && err.code === "CREDENTIALS_NOT_ALLOWED",
  );

  await assert.rejects(
    () => validateSafeUrl("https://example.com:8443/", { dnsLookup: publicDns }),
    (err: unknown) => err instanceof SafeUrlError && err.code === "PORT_NOT_ALLOWED",
  );

  const ok = await validateSafeUrl("https://example.com/", { dnsLookup: publicDns });
  assert.equal(ok.hostname, "example.com");
  assert.deepEqual(ok.addresses, [{ address: "93.184.216.34", family: 4 }]);
});

test("validateSafeUrl blocks domains resolving to private or mixed public+private IPs", async () => {
  const privateDns: DnsLookupFn = async () => [{ address: "10.0.0.42", family: 4 }];
  await assert.rejects(
    () => validateSafeUrl("https://rebind.example.com/", { dnsLookup: privateDns }),
    (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
  );

  const mappedIpv6Dns: DnsLookupFn = async () => [{ address: "::ffff:127.0.0.1", family: 6 }];
  await assert.rejects(
    () => validateSafeUrl("https://mapped.example.com/", { dnsLookup: mappedIpv6Dns }),
    (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
  );

  const mixedDns: DnsLookupFn = async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "169.254.169.254", family: 4 },
  ];
  await assert.rejects(
    () => validateSafeUrl("https://mixed.example.com/", { dnsLookup: mixedDns }),
    (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
  );
});

test("safeFetch pins DNS lookup in Node.js and rejects 302 redirects to loopback/private targets without connecting", async () => {
  let victimHits = 0;
  const victim = await startLocalServer((_req, res) => {
    victimHits++;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("SECRET_INTERNAL_DATA");
  });

  const redirector = await startLocalServer((req, res) => {
    if (req.url === "/to-loopback") {
      res.writeHead(302, { Location: `http://127.0.0.1:${victim.port}/secret` });
      res.end();
      return;
    }
    if (req.url === "/to-ipv6-loopback") {
      res.writeHead(302, { Location: `http://[::1]:${victim.port}/secret` });
      res.end();
      return;
    }
    if (req.url === "/to-metadata") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (req.url === "/to-file") {
      res.writeHead(302, { Location: "file:///etc/passwd" });
      res.end();
      return;
    }
    if (req.url === "/hop-1") {
      res.writeHead(302, { Location: "/hop-2" });
      res.end();
      return;
    }
    if (req.url === "/hop-2") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("PUBLIC_OK");
      return;
    }
    if (req.url === "/loop") {
      res.writeHead(302, { Location: "/loop" });
      res.end();
      return;
    }
    if (req.url === "/large") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("A".repeat(2048));
      return;
    }
    res.writeHead(404).end();
  });

  // Intercept http.request so we verify the pinned IP passed to lookup() is 93.184.216.34
  // and route ONLY that mocked public IP to our local redirector server.
  const observedPinnedIps: string[] = [];
  const wrappedRequestFactory = () =>
    ((url: URL, opts: http.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
      const originalLookup = opts.lookup as unknown as (
        host: string,
        lookupOpts: { all?: boolean },
        done: (
          err: NodeJS.ErrnoException | null,
          addrs: Array<{ address: string; family: number }>,
        ) => void,
      ) => void;

      const interceptedLookup = (
        host: string,
        lookupOpts: { all?: boolean },
        done: (
          err: NodeJS.ErrnoException | null,
          address: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void,
      ) => {
        originalLookup(host, { all: true }, (err, addrs) => {
          if (err) return done(err, "");
          const pinnedIp = addrs[0]?.address ?? "";
          observedPinnedIps.push(pinnedIp);
          const connectIp = pinnedIp === "93.184.216.34" ? "127.0.0.1" : pinnedIp;
          if (lookupOpts?.all) {
            done(null, [{ address: connectIp, family: 4 }]);
          } else {
            done(null, connectIp, 4);
          }
        });
      };

      return http.request(url, { ...opts, lookup: interceptedLookup as never }, cb);
    }) as typeof http.request;

  const dnsLookup: DnsLookupFn = async (hostname) => {
    if (hostname === "public.example.test") {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    return [{ address: "127.0.0.1", family: 4 }];
  };

  try {
    // 1. 302 redirect to loopback IPv4 must be rejected and never reach victim
    await assert.rejects(
      () =>
        safeFetch(`http://public.example.test:${redirector.port}/to-loopback`, {
          allowedProtocols: ["https:", "http:"],
          allowNonStandardPorts: true,
          dnsLookup,
          _requestFactory: wrappedRequestFactory,
        }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
    );
    assert.equal(victimHits, 0, "victim server must never be contacted via 302 redirect");
    assert.equal(observedPinnedIps.at(-1), "93.184.216.34");

    // 2. 302 redirect to bracketed IPv6 loopback must be rejected
    await assert.rejects(
      () =>
        safeFetch(`http://public.example.test:${redirector.port}/to-ipv6-loopback`, {
          allowedProtocols: ["https:", "http:"],
          allowNonStandardPorts: true,
          dnsLookup,
          _requestFactory: wrappedRequestFactory,
        }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
    );
    assert.equal(victimHits, 0);

    // 3. 302 redirect to link-local cloud metadata must be rejected
    await assert.rejects(
      () =>
        safeFetch(`http://public.example.test:${redirector.port}/to-metadata`, {
          allowedProtocols: ["https:", "http:"],
          allowNonStandardPorts: true,
          dnsLookup,
          _requestFactory: wrappedRequestFactory,
        }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
    );

    // 4. 302 redirect to file:// scheme must be rejected
    await assert.rejects(
      () =>
        safeFetch(`http://public.example.test:${redirector.port}/to-file`, {
          allowedProtocols: ["https:", "http:"],
          allowNonStandardPorts: true,
          dnsLookup,
          _requestFactory: wrappedRequestFactory,
        }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "DISALLOWED_PROTOCOL",
    );

    // 5. Legitimate relative redirect within allowed public host succeeds
    const okRes = await safeFetch(`http://public.example.test:${redirector.port}/hop-1`, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: true,
      dnsLookup,
      _requestFactory: wrappedRequestFactory,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.url, `http://public.example.test:${redirector.port}/hop-2`);
    assert.equal(await okRes.text(), "PUBLIC_OK");

    // 6. Infinite redirect loop is capped at 3 hops
    await assert.rejects(
      () =>
        safeFetch(`http://public.example.test:${redirector.port}/loop`, {
          allowedProtocols: ["https:", "http:"],
          allowNonStandardPorts: true,
          dnsLookup,
          _requestFactory: wrappedRequestFactory,
        }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "TOO_MANY_REDIRECTS",
    );

    // 7. Response size cap rejects oversized responses by default and truncates when truncateBody: true
    await assert.rejects(
      async () => {
        const res = await safeFetch(`http://public.example.test:${redirector.port}/large`, {
          allowedProtocols: ["https:", "http:"],
          allowNonStandardPorts: true,
          maxBytes: 256,
          dnsLookup,
          _requestFactory: wrappedRequestFactory,
        });
        await res.text();
      },
      (err: unknown) => err instanceof SafeUrlError && err.code === "RESPONSE_TOO_LARGE",
    );

    const truncatedRes = await safeFetch(`http://public.example.test:${redirector.port}/large`, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: true,
      maxBytes: 256,
      truncateBody: true,
      dnsLookup,
      _requestFactory: wrappedRequestFactory,
    });
    const truncatedText = await truncatedRes.text();
    assert.equal(truncatedText.length, 256);
  } finally {
    await Promise.all([redirector.close(), victim.close()]);
  }
});

test("safeFetch Cloudflare Workers path enforces redirect: manual and blocks unsafe redirect targets", async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requestedUrls.push(url);
    assert.equal(init?.redirect, "manual");
    return new Response(null, {
      status: 302,
      headers: { Location: "http://127.0.0.1/internal" },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        safeFetch("https://public.example.test/start", {
          allowedProtocols: ["https:", "http:"],
          skipDnsLookup: true,
          _forceWorkersFetch: true,
        }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
    );
    assert.deepEqual(requestedUrls, ["https://public.example.test/start"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auditUrlsAccessibility rejects loopback, bracketed IPv6, IPv4-mapped IPv6, and private URLs without sending requests", async () => {
  const { auditUrlsAccessibility } = await import("../tools/web-tools.ts");

  let serverHits = 0;
  const server = await startLocalServer((_req, res) => {
    serverHits++;
    res.writeHead(200).end("OK");
  });

  try {
    const urls = [
      `http://127.0.0.1:${server.port}/`,
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://10.0.0.1/",
    ];
    const results = await auditUrlsAccessibility(urls);
    assert.equal(serverHits, 0, "no HTTP request should reach internal loopback server");
    assert.equal(results.length, urls.length);
    for (const item of results) {
      assert.equal(item.status, "unreachable");
      assert.equal(item.httpStatus, undefined);
      assert.doesNotMatch(item.note, /127\.0\.0\.1|ECONNREFUSED|::1/i);
    }
  } finally {
    await server.close();
  }
});

test("inspectPublicWork rejects bracketed IPv6 loopback and IPv4-mapped IPv6 before contacting r.jina.ai or target", async () => {
  const { inspectPublicWork } = await import("../tools/public-work-inspector.ts");

  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("should not call fetch");
  }) as typeof fetch;

  try {
    for (const badUrl of [
      "http://[::1]/secret",
      "http://[::ffff:127.0.0.1]/secret",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
    ]) {
      const result = await inspectPublicWork({ url: badUrl });
      assert.match(result, /安全限制/);
    }
    assert.equal(fetchCalled, false, "must not contact r.jina.ai or any external endpoint for unsafe URLs");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inspectEmployerWebsiteWithCss propagates SafeUrlError directly without falling back to HTML fetch", async () => {
  const { inspectEmployerWebsiteWithCss } = await import("../tools/employer-vision.ts");

  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";

  try {
    for (const badUrl of [
      "https://[::1]/",
      "https://[::ffff:127.0.0.1]/",
      "https://169.254.169.254/",
      "http://example.com/",
      "https://user:pass@example.com/",
    ]) {
      await assert.rejects(
        () => inspectEmployerWebsiteWithCss(badUrl, { generateCss: false }),
        (err: unknown) => err instanceof SafeUrlError,
        `expected SafeUrlError for ${badUrl}`,
      );
    }
  } finally {
    if (prevKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = prevKey;
    }
  }
});

test("safeFetch reuses prevalidatedUrl on hop 0 without duplicate dnsLookup while still validating redirect hops", async () => {
  const server = await startLocalServer((req, res) => {
    if (req.url === "/direct") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("DIRECT_OK");
      return;
    }
    if (req.url === "/redirect-safe") {
      res.writeHead(302, { Location: "/direct" });
      res.end();
      return;
    }
    if (req.url === "/redirect-private") {
      res.writeHead(302, { Location: "http://127.0.0.1/secret" });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  const observedPinnedIps: string[] = [];
  const wrappedRequestFactory = () =>
    ((url: URL, opts: http.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
      const originalLookup = opts.lookup as unknown as (
        host: string,
        lookupOpts: { all?: boolean },
        done: (
          err: NodeJS.ErrnoException | null,
          addrs: Array<{ address: string; family: number }>,
        ) => void,
      ) => void;

      const interceptedLookup = (
        host: string,
        lookupOpts: { all?: boolean },
        done: (
          err: NodeJS.ErrnoException | null,
          address: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void,
      ) => {
        originalLookup(host, { all: true }, (err, addrs) => {
          if (err) return done(err, "");
          const pinnedIp = addrs[0]?.address ?? "";
          observedPinnedIps.push(pinnedIp);
          const connectIp = pinnedIp === "93.184.216.34" ? "127.0.0.1" : pinnedIp;
          if (lookupOpts?.all) {
            done(null, [{ address: connectIp, family: 4 }]);
          } else {
            done(null, connectIp, 4);
          }
        });
      };

      return http.request(url, { ...opts, lookup: interceptedLookup as never }, cb);
    }) as typeof http.request;

  let dnsCalls = 0;
  const dnsLookup: DnsLookupFn = async () => {
    dnsCalls++;
    return [{ address: "93.184.216.34", family: 4 }];
  };

  try {
    // 1. Validate once, then fetch with prevalidatedUrl -> zero extra DNS lookups on hop 0
    const directUrl = `http://public.example.test:${server.port}/direct`;
    const validatedDirect = await validateSafeUrl(directUrl, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: true,
      dnsLookup,
    });
    assert.equal(dnsCalls, 1);

    const res = await safeFetch(directUrl, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: true,
      prevalidatedUrl: validatedDirect,
      dnsLookup,
      _requestFactory: wrappedRequestFactory,
    });
    assert.equal(await res.text(), "DIRECT_OK");
    assert.equal(dnsCalls, 1, "hop 0 should reuse prevalidatedUrl without calling dnsLookup again");
    assert.equal(observedPinnedIps.at(-1), "93.184.216.34", "hop 0 must still use pinned IP");

    // 2. Redirect hop (hop > 0) MUST still call validateSafeUrl + dnsLookup
    dnsCalls = 0;
    const redirectUrl = `http://public.example.test:${server.port}/redirect-safe`;
    const validatedRedirect = await validateSafeUrl(redirectUrl, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: true,
      dnsLookup,
    });
    assert.equal(dnsCalls, 1);

    const redirRes = await safeFetch(redirectUrl, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: true,
      prevalidatedUrl: validatedRedirect,
      dnsLookup,
      _requestFactory: wrappedRequestFactory,
    });
    assert.equal(await redirRes.text(), "DIRECT_OK");
    assert.equal(dnsCalls, 2, "hop 1 redirect must still run validateSafeUrl/dnsLookup");

    // 3. Redirect to private IP MUST still be blocked even when hop 0 used prevalidatedUrl
    const privateRedirectUrl = `http://public.example.test:${server.port}/redirect-private`;
    const validatedPrivateRedirect = await validateSafeUrl(privateRedirectUrl, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: true,
      dnsLookup,
    });
    await assert.rejects(
      () =>
        safeFetch(privateRedirectUrl, {
          allowedProtocols: ["https:", "http:"],
          allowNonStandardPorts: true,
          prevalidatedUrl: validatedPrivateRedirect,
          dnsLookup,
          _requestFactory: wrappedRequestFactory,
        }),
      (err: unknown) => err instanceof SafeUrlError && err.code === "PRIVATE_HOST",
    );
  } finally {
    await server.close();
  }
});
