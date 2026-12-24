import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const rootDir = process.cwd();

function resolveWithExt(absPath) {
  for (const candidate of [absPath, absPath + ".ts", absPath + ".tsx", absPath + ".js", path.join(absPath, "index.ts")]) {
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") {
    return nextResolve("next/server.js", context);
  }
  if (specifier === "next/dynamic") {
    return nextResolve("next/dynamic.js", context);
  }
  if (specifier.startsWith("@/")) {
    const abs = path.join(rootDir, "src", specifier.slice(2));
    const resolved = resolveWithExt(abs);
    if (resolved) return { url: resolved, shortCircuit: true };
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file://")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const abs = path.resolve(parentDir, specifier);
    const resolved = resolveWithExt(abs);
    if (resolved) return { url: resolved, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`),
);
