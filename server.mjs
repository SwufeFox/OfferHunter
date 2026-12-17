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
const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();
await app.prepare();

const server = createServer((req, res) => {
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
