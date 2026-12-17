import { createServer } from "node:http";
import { parse } from "node:url";

const args = process.argv.slice(2);
const dev = args.includes("--dev");
process.env.NODE_ENV = dev ? "development" : "production";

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
const { getStorePayload } = await import("./src/lib/storage/store-http.ts");
const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();
await app.prepare();

async function handleStoreGet(req, res) {
  try {
    const payload = await getStorePayload({
      request: { method: req.method, headers: req.headers },
      allowCompression: true,
    });
    res.statusCode = payload.status;
    for (const [name, value] of Object.entries(payload.headers)) res.setHeader(name, value);
    if (req.method === "HEAD" || payload.body === null) {
      res.end();
      return;
    }
    res.end(payload.body);
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify({ error: "档案文件读取失败，原文件已保留。" }));
  }
}

const server = createServer((req, res) => {
  const parsedUrl = parse(req.url ?? "/", true);
  if (parsedUrl.pathname === "/api/store" && (req.method === "GET" || req.method === "HEAD")) {
    void handleStoreGet(req, res);
    return;
  }
  void handle(req, res, parsedUrl).catch((err) => {
    console.error("Request handler failed:", err);
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
});

server.listen(port, hostname, () => {
  console.log(`> OfferHunt ready on http://${hostname}:${port}`);
});
