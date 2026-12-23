import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  argbFromHex,
  hexFromArgb,
  themeFromSourceColor,
  applyTheme,
} from "@material/material-color-utilities";
import type { MaterialElementTag } from "@/components/material/MaterialProvider";

const ROOT = path.resolve(import.meta.dirname, "..");

interface MaterialProviderModule {
  DEFAULT_MATERIAL_SEED: string;
  applyMaterialDynamicSeed: (seedHex?: string) => Promise<void>;
  ensureMaterialElements: (
    tags: readonly MaterialElementTag[],
    loaders?: Record<MaterialElementTag, () => Promise<unknown>>,
  ) => Promise<void>;
}

let cachedModule: MaterialProviderModule | null = null;

async function loadMaterialProviderModule(): Promise<MaterialProviderModule> {
  if (cachedModule) return cachedModule;
  const outDir = path.join(ROOT, "node_modules/.cache/material-provider-test");
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync(
    path.join(ROOT, "node_modules/.bin/esbuild"),
    [
      path.join(ROOT, "src/components/material/MaterialProvider.tsx"),
      "--bundle",
      "--splitting",
      "--platform=node",
      "--format=esm",
      "--external:react",
      "--external:@material/web/*",
      `--outdir=${outDir}`,
    ],
    { cwd: ROOT, stdio: "pipe" },
  );
  const outFile = path.join(outDir, "MaterialProvider.js");
  cachedModule = (await import(pathToFileURL(outFile).href)) as MaterialProviderModule;
  return cachedModule;
}

function createFakeDocument() {
  const properties = new Map<string, string>();
  const style = {
    setProperty(name: string, value: string) {
      properties.set(name, value);
    },
    removeProperty(name: string) {
      properties.delete(name);
      return "";
    },
    getPropertyValue(name: string) {
      return properties.get(name) ?? "";
    },
  };
  return {
    properties,
    documentElement: { style },
  };
}

describe("Material lazy-loading static guardrails", () => {
  it("keeps RootLayout free of MaterialProvider and @material imports", () => {
    const layoutSrc = fs.readFileSync(path.join(ROOT, "src/app/layout.tsx"), "utf8");
    assert.doesNotMatch(layoutSrc, /MaterialProvider/);
    assert.doesNotMatch(layoutSrc, /@material\/material-color-utilities/);
    assert.doesNotMatch(layoutSrc, /@material\/web/);
  });

  it("keeps MaterialProvider.tsx free of static @material/material-color-utilities imports and eager 9-element root registration", () => {
    const providerSrc = fs.readFileSync(
      path.join(ROOT, "src/components/material/MaterialProvider.tsx"),
      "utf8",
    );
    // No static import from @material/material-color-utilities
    assert.doesNotMatch(
      providerSrc,
      /^\s*import\s+(?!type\b)[\s\S]*?from\s+["']@material\/material-color-utilities["']/m,
    );
    // Uses dynamic import for @material/material-color-utilities
    assert.match(providerSrc, /import\(\s*["']@material\/material-color-utilities["']\s*\)/);
    // No eager root MaterialProvider wrapper
    assert.doesNotMatch(providerSrc, /export\s+function\s+MaterialProvider\b/);
    // No eager Promise.all([...import("@material/web/...")])
    assert.doesNotMatch(providerSrc, /Promise\.all\(\s*\[\s*import\(["']@material\/web/);
  });

  it("defines every #1A73E8 baseline --md-sys-color-* and --app-color-* token in globals.css", () => {
    const css = fs.readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");
    const theme = themeFromSourceColor(argbFromHex("#1A73E8"));
    const expected = new Map<string, string>();
    const fakeTarget = {
      style: {
        setProperty(name: string, value: string) {
          expected.set(name, value);
        },
      },
    };
    applyTheme(theme, { target: fakeTarget as unknown as HTMLElement, dark: false });
    const mutedColor = hexFromArgb(theme.palettes.neutralVariant.tone(35));
    const inputBorderColor = hexFromArgb(theme.palettes.neutralVariant.tone(45));
    const inputBorderFocusColor = hexFromArgb(theme.palettes.primary.tone(40));
    expected.set("--app-color-text-muted", mutedColor);
    expected.set("--app-color-icon-muted", mutedColor);
    expected.set("--app-color-placeholder", mutedColor);
    expected.set("--app-color-input-border", inputBorderColor);
    expected.set("--app-color-input-border-focus", inputBorderFocusColor);

    for (const [token, hex] of expected.entries()) {
      const re = new RegExp(`${token}:\\s*${hex}\\s*;`, "i");
      assert.match(css, re, `Expected ${token}: ${hex}; in src/app/globals.css`);
    }
  });
});

describe("applyMaterialDynamicSeed and ensureMaterialElements runtime behavior", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalCustomElements = globalThis.customElements;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      globalThis.window = originalWindow;
    }
    if (originalCustomElements === undefined) {
      delete (globalThis as Record<string, unknown>).customElements;
    } else {
      globalThis.customElements = originalCustomElements;
    }
  });

  it("applies dynamic seed tokens on non-default colors and clears inline overrides on default reset", async () => {
    const { applyMaterialDynamicSeed } = await loadMaterialProviderModule();
    const fakeDoc = createFakeDocument();
    globalThis.document = fakeDoc as unknown as Document;

    await applyMaterialDynamicSeed("#0f766e");

    const expectedTheme = themeFromSourceColor(argbFromHex("#0f766e"));
    assert.equal(
      fakeDoc.properties.get("--md-sys-color-primary"),
      hexFromArgb(expectedTheme.schemes.light.primary),
    );
    assert.equal(
      fakeDoc.properties.get("--app-color-placeholder"),
      hexFromArgb(expectedTheme.palettes.neutralVariant.tone(35)),
    );
    assert.equal(
      fakeDoc.properties.get("--app-color-input-border"),
      hexFromArgb(expectedTheme.palettes.neutralVariant.tone(45)),
    );
    assert.equal(
      fakeDoc.properties.get("--app-color-input-border-focus"),
      hexFromArgb(expectedTheme.palettes.primary.tone(40)),
    );

    // Resetting with default seed clears all inline overrides synchronously
    await applyMaterialDynamicSeed();
    assert.equal(fakeDoc.properties.size, 0, "Expected all inline overrides to be cleared");

    // Resetting with lowercase #1a73e8 also clears overrides
    await applyMaterialDynamicSeed("#7c3aed");
    assert.ok(fakeDoc.properties.get("--md-sys-color-primary"));
    await applyMaterialDynamicSeed("#1a73e8");
    assert.equal(fakeDoc.properties.size, 0);
  });

  it("prevents stale rapid seed changes from overwriting the latest request", async () => {
    const { applyMaterialDynamicSeed } = await loadMaterialProviderModule();
    const fakeDoc = createFakeDocument();
    globalThis.document = fakeDoc as unknown as Document;

    const first = applyMaterialDynamicSeed("#0f766e");
    const second = applyMaterialDynamicSeed("#7c3aed");
    await Promise.all([first, second]);

    const expectedSecond = themeFromSourceColor(argbFromHex("#7c3aed"));
    assert.equal(
      fakeDoc.properties.get("--md-sys-color-primary"),
      hexFromArgb(expectedSecond.schemes.light.primary),
    );

    // Non-default followed immediately by reset to default leaves no inline overrides
    const third = applyMaterialDynamicSeed("#b91c1c");
    const reset = applyMaterialDynamicSeed();
    await Promise.all([third, reset]);
    assert.equal(fakeDoc.properties.size, 0);
  });

  it("silently ignores invalid hex strings", async () => {
    const { applyMaterialDynamicSeed } = await loadMaterialProviderModule();
    const fakeDoc = createFakeDocument();
    globalThis.document = fakeDoc as unknown as Document;

    await assert.doesNotReject(() => applyMaterialDynamicSeed("not-a-valid-hex"));
    assert.equal(fakeDoc.properties.size, 0);
  });

  it("deduplicates element loads, skips already-defined tags, and retries after failures", async () => {
    const { ensureMaterialElements } = await loadMaterialProviderModule();
    globalThis.window = {} as Window & typeof globalThis;
    const defined = new Set<string>(["md-divider"]);
    globalThis.customElements = {
      get(name: string) {
        return defined.has(name) ? (class {} as CustomElementConstructor) : undefined;
      },
    } as CustomElementRegistry;

    const counts = new Map<MaterialElementTag, number>();
    let failOnce = true;

    const makeLoader = (tag: MaterialElementTag) => async () => {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
      if (tag === "md-text-button" && failOnce) {
        failOnce = false;
        throw new Error("transient load failure");
      }
    };

    const loaders: Record<MaterialElementTag, () => Promise<unknown>> = {
      "md-filled-button": makeLoader("md-filled-button"),
      "md-filled-tonal-button": makeLoader("md-filled-tonal-button"),
      "md-outlined-button": makeLoader("md-outlined-button"),
      "md-text-button": makeLoader("md-text-button"),
      "md-icon-button": makeLoader("md-icon-button"),
      "md-linear-progress": makeLoader("md-linear-progress"),
      "md-circular-progress": makeLoader("md-circular-progress"),
      "md-ripple": makeLoader("md-ripple"),
      "md-divider": makeLoader("md-divider"),
    };

    // Concurrent calls for the same tag invoke the loader only once, and skip already-defined tags
    await Promise.all([
      ensureMaterialElements(["md-ripple", "md-divider"], loaders),
      ensureMaterialElements(["md-ripple"], loaders),
    ]);
    assert.equal(counts.get("md-ripple"), 1);
    assert.equal(counts.get("md-divider") ?? 0, 0);

    // Subsequent call after completion stays deduplicated
    await ensureMaterialElements(["md-ripple"], loaders);
    assert.equal(counts.get("md-ripple"), 1);

    // Failed load clears cache so subsequent retry succeeds
    await assert.rejects(() => ensureMaterialElements(["md-text-button"], loaders));
    assert.equal(counts.get("md-text-button"), 1);
    await ensureMaterialElements(["md-text-button"], loaders);
    assert.equal(counts.get("md-text-button"), 2);
  });
});
