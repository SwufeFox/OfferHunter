import { spawnSync } from "node:child_process";
import path from "node:path";

const cli = path.resolve("node_modules/@opennextjs/cloudflare/dist/cli/index.js");

for (const command of process.argv.slice(2)) {
  const result = spawnSync(process.execPath, [cli, command], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
