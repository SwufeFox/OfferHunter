#!/usr/bin/env node
/**
 * Lightweight accessibility lint check to prevent focus outline suppression
 * (WCAG 2.2 SC 2.4.7 / Failure F78) and invalid Tailwind v4 ring utilities.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(ROOT, "src");
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".css"]);

const RULES = [
  {
    id: "no-outline-none",
    pattern: /(?:^|[\s"'`])(?:[a-z-]+:)*outline-none(?=$|[\s"'`])/,
    message:
      "Avoid `outline-none` / `focus:outline-none` / `focus-visible:outline-none`; rely on the global `:focus-visible` indicator in src/app/globals.css.",
  },
  {
    id: "no-outline-0",
    pattern: /(?:^|[\s"'`])(?:[a-z-]+:)*outline-0(?=$|[\s"'`])/,
    message:
      "Avoid `outline-0` / `focus:outline-0`; rely on the global `:focus-visible` indicator in src/app/globals.css.",
  },
  {
    id: "no-invalid-focus-ring-1.5",
    pattern: /(?:^|[\s"'`])(?:[a-z-]+:)*focus(?:-visible|-within)?:ring-1\.5(?=$|[\s"'`])/,
    message:
      "Invalid Tailwind v4 utility `focus:ring-1.5` emits no CSS; use the global `:focus-visible` indicator instead.",
  },
  {
    id: "no-css-outline-none",
    pattern: /\boutline\s*:\s*(?:none|0)\b/,
    message:
      "Avoid `outline: none` / `outline: 0` in CSS; preserve visible focus outlines (including in Forced Colors mode).",
  },
];

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      walk(full, files);
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

const violations = [];
for (const file of walk(SRC_DIR)) {
  const rel = path.relative(ROOT, file);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, idx) => {
    for (const rule of RULES) {
      if (rule.pattern.test(line)) {
        violations.push({
          file: rel,
          line: idx + 1,
          rule: rule.id,
          message: rule.message,
          snippet: line.trim(),
        });
      }
    }
  });
}

if (violations.length > 0) {
  console.error(`Focus outline lint failed with ${violations.length} violation(s):\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line} [${v.rule}]`);
    console.error(`    ${v.message}`);
    console.error(`    > ${v.snippet}\n`);
  }
  process.exit(1);
}

console.log("Focus outline lint passed: 0 violations in src/");
