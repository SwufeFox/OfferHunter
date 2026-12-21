import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { parse } from "node:url";

const INTERNAL_PEER_IP_HEADER = "x-offerhunt-peer-ip";
const INTERNAL_PEER_TOKEN_HEADER = "x-offerhunt-peer-token";
const peerIpSecret = randomBytes(24).toString("hex");
process.env.__OFFERHUNT_PEER_IP_SECRET = peerIpSecret;

const args = process.argv.slice(2);
const dev = args.includes("--dev");
process.env.NODE_ENV = dev ? "development" : "production";

if (!dev) {
  const authSecret = process.env.OFFERHUNT_AUTH_SECRET?.trim() ?? "";
  if (authSecret.length < 32) {
    console.error(
      "[security] OFFERHUNT_AUTH_SECRET is required and must be at least 32 characters in production. Refusing to start.",
    );
    process.exit(1);
  }
}

function readArg(names) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf("=");
    if (eq > 0 && names.includes(arg.slice(0, eq))) return arg.slice(eq + 1);
    if (names.includes(arg) && args[i + 1] !== undefined) return args[i + 1];
  }
}

const port = Number(readArg(["--port", "-p"]) ?? process.env.PORT ?? 3000);
const hostname = readArg(["--hostname", "-H"]) ?? process.env.HOSTNAME ?? "0.0.0.0";

const next = (await import("next")).default;
const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();
await app.prepare();

const server = createServer((req, res) => {
  delete req.headers[INTERNAL_PEER_IP_HEADER];
  delete req.headers[INTERNAL_PEER_TOKEN_HEADER];
  const remoteAddress = req.socket?.remoteAddress?.trim();
  if (remoteAddress) {
    req.headers[INTERNAL_PEER_IP_HEADER] = remoteAddress;
    req.headers[INTERNAL_PEER_TOKEN_HEADER] = peerIpSecret;
  }
  const parsedUrl = parse(req.url ?? "/", true);
  void handle(req, res, parsedUrl).catch((err) => {
    console.error("Request handler failed:", err);
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
});

server.listen(port, hostname, () => {
  console.log(`> OfferHunt ready on http://${hostname}:${port}`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref?.();
  try {
    await new Promise((resolve) => server.close(() => resolve()));
  } catch {
    // ignore server close errors during shutdown
  }
  try {
    const closePool = globalThis.__offerHuntCloseCapturePool;
    if (typeof closePool === "function") {
      await closePool();
    }
  } catch {
    // ignore browser pool cleanup errors during shutdown
  }
  process.exit(signal === "SIGINT" ? 130 : 0);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});
