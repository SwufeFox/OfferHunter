import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(REPO_ROOT, "src", specifier.slice(2));
      for (const candidate of [target, `${target}.ts`, path.join(target, "index.ts")]) {
        try {
          return nextResolve(pathToFileURL(candidate).href, context);
        } catch {
          // try next candidate
        }
      }
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file://")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const target = path.resolve(parentDir, specifier);
      for (const candidate of [`${target}.ts`, path.join(target, "index.ts")]) {
        try {
          return nextResolve(pathToFileURL(candidate).href, context);
        } catch {
          // try next candidate
        }
      }
    }
    return nextResolve(specifier, context);
  },
});
