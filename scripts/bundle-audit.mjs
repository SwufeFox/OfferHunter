#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const rootDir = process.cwd();
const nextDir = path.join(rootDir, ".next");
const appManifestPath = path.join(nextDir, "app-build-manifest.json");
const buildManifestPath = path.join(nextDir, "build-manifest.json");

if (!fs.existsSync(appManifestPath) || !fs.existsSync(buildManifestPath)) {
  console.error("Missing .next build manifests. Run `npm run build` first.");
  process.exit(1);
}

const appManifest = JSON.parse(fs.readFileSync(appManifestPath, "utf8"));
const buildManifest = JSON.parse(fs.readFileSync(buildManifestPath, "utf8"));

const initialFiles = Array.from(
  new Set([
    ...(buildManifest.rootMainFiles ?? []),
    ...(appManifest.pages?.["/layout"] ?? []),
    ...(appManifest.pages?.["/page"] ?? []),
  ]),
);

const initialSet = new Set(initialFiles);

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function measureFile(relPath) {
  const fullPath = path.join(nextDir, relPath);
  const content = fs.readFileSync(fullPath);
  const gzBytes = zlib.gzipSync(content).length;
  return {
    file: relPath,
    rawBytes: content.length,
    gzBytes,
  };
}

const cssEntries = [];
const jsEntries = [];

for (const relPath of initialFiles) {
  const stats = measureFile(relPath);
  if (relPath.endsWith(".css")) {
    cssEntries.push(stats);
  } else if (relPath.endsWith(".js")) {
    jsEntries.push(stats);
  }
}

const cssTotalRaw = cssEntries.reduce((sum, item) => sum + item.rawBytes, 0);
const cssTotalGz = cssEntries.reduce((sum, item) => sum + item.gzBytes, 0);
const jsTotalRaw = jsEntries.reduce((sum, item) => sum + item.rawBytes, 0);
const jsTotalGz = jsEntries.reduce((sum, item) => sum + item.gzBytes, 0);

const pageChunk = jsEntries.find((item) => item.file.includes("/app/page-"));

// List async JS chunks emitted under .next/static/chunks that are not in the initial / set
const chunksDir = path.join(nextDir, "static", "chunks");
const asyncJsEntries = [];
if (fs.existsSync(chunksDir)) {
  for (const name of fs.readdirSync(chunksDir)) {
    if (!name.endsWith(".js") || name.startsWith("polyfills-")) continue;
    const relPath = `static/chunks/${name}`;
    if (!initialSet.has(relPath)) {
      asyncJsEntries.push(measureFile(relPath));
    }
  }
}
asyncJsEntries.sort((a, b) => b.rawBytes - a.rawBytes);

console.log("=== OfferHunt Production Bundle Audit (/) ===");
console.log("\nInitial CSS chunks:");
for (const entry of cssEntries) {
  console.log(`  - ${entry.file}: ${formatKb(entry.rawBytes)} raw (${formatKb(entry.gzBytes)} gzip)`);
}
console.log(`Initial CSS total: ${formatKb(cssTotalRaw)} raw (${formatKb(cssTotalGz)} gzip)`);

console.log("\nInitial JS chunks:");
for (const entry of jsEntries) {
  console.log(`  - ${entry.file}: ${formatKb(entry.rawBytes)} raw (${formatKb(entry.gzBytes)} gzip)`);
}
console.log(`Initial JS total: ${formatKb(jsTotalRaw)} raw (${formatKb(jsTotalGz)} gzip)`);

if (pageChunk) {
  console.log(
    `app/page chunk: ${pageChunk.file} (${formatKb(pageChunk.rawBytes)} raw, ${formatKb(pageChunk.gzBytes)} gzip)`,
  );
}

console.log(`\nDeferred / async JS chunks (${asyncJsEntries.length} total, top 10 by raw size):`);
for (const entry of asyncJsEntries.slice(0, 10)) {
  console.log(`  - ${entry.file}: ${formatKb(entry.rawBytes)} raw (${formatKb(entry.gzBytes)} gzip)`);
}
