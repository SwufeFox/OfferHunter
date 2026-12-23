"use client";

import { useEffect } from "react";

export const DEFAULT_MATERIAL_SEED = "#1A73E8";

export type MaterialElementTag =
  | "md-filled-button"
  | "md-filled-tonal-button"
  | "md-outlined-button"
  | "md-text-button"
  | "md-icon-button"
  | "md-linear-progress"
  | "md-circular-progress"
  | "md-ripple"
  | "md-divider";

const MATERIAL_ELEMENT_LOADERS: Record<MaterialElementTag, () => Promise<unknown>> = {
  "md-filled-button": () => import("@material/web/button/filled-button.js"),
  "md-filled-tonal-button": () => import("@material/web/button/filled-tonal-button.js"),
  "md-outlined-button": () => import("@material/web/button/outlined-button.js"),
  "md-text-button": () => import("@material/web/button/text-button.js"),
  "md-icon-button": () => import("@material/web/iconbutton/icon-button.js"),
  "md-linear-progress": () => import("@material/web/progress/linear-progress.js"),
  "md-circular-progress": () => import("@material/web/progress/circular-progress.js"),
  "md-ripple": () => import("@material/web/ripple/ripple.js"),
  "md-divider": () => import("@material/web/divider/divider.js"),
};

type ColorUtilitiesModule = typeof import("@material/material-color-utilities");

let colorUtilitiesPromise: Promise<ColorUtilitiesModule> | null = null;
let seedRequestId = 0;
const appliedThemeProps = new Set<string>();
const loadedElementPromises = new Map<MaterialElementTag, Promise<unknown>>();

function loadColorUtilities(): Promise<ColorUtilitiesModule> {
  if (!colorUtilitiesPromise) {
    colorUtilitiesPromise = import("@material/material-color-utilities").catch((err) => {
      colorUtilitiesPromise = null;
      throw err;
    });
  }
  return colorUtilitiesPromise;
}

function isDefaultSeed(seedHex: string | undefined): boolean {
  if (!seedHex) return true;
  const trimmed = seedHex.trim();
  if (!trimmed) return true;
  const normalized = trimmed.startsWith("#") ? trimmed.toUpperCase() : `#${trimmed.toUpperCase()}`;
  return normalized === DEFAULT_MATERIAL_SEED;
}

export async function applyMaterialDynamicSeed(seedHex = DEFAULT_MATERIAL_SEED): Promise<void> {
  if (typeof document === "undefined") return;
  const requestId = ++seedRequestId;
  const rootStyle = document.documentElement.style;

  if (isDefaultSeed(seedHex)) {
    for (const prop of appliedThemeProps) {
      rootStyle.removeProperty(prop);
    }
    appliedThemeProps.clear();
    return;
  }

  try {
    const { argbFromHex, hexFromArgb, themeFromSourceColor, applyTheme } =
      await loadColorUtilities();
    if (requestId !== seedRequestId) return;
    const theme = themeFromSourceColor(argbFromHex(seedHex.trim()));
    const trackingTarget = {
      style: {
        setProperty(name: string, value: string) {
          appliedThemeProps.add(name);
          rootStyle.setProperty(name, value);
        },
      },
    } as HTMLElement;
    applyTheme(theme, { target: trackingTarget, dark: false });
    const mutedColor = hexFromArgb(theme.palettes.neutralVariant.tone(35));
    const inputBorderColor = hexFromArgb(theme.palettes.neutralVariant.tone(45));
    const inputBorderFocusColor = hexFromArgb(theme.palettes.primary.tone(40));
    for (const prop of [
      "--app-color-text-muted",
      "--app-color-icon-muted",
      "--app-color-placeholder",
      "--app-color-input-border",
      "--app-color-input-border-focus",
    ]) {
      appliedThemeProps.add(prop);
    }
    rootStyle.setProperty("--app-color-text-muted", mutedColor);
    rootStyle.setProperty("--app-color-icon-muted", mutedColor);
    rootStyle.setProperty("--app-color-placeholder", mutedColor);
    rootStyle.setProperty("--app-color-input-border", inputBorderColor);
    rootStyle.setProperty("--app-color-input-border-focus", inputBorderFocusColor);
  } catch {
    // ignore invalid hex
  }
}

export function ensureMaterialElements(
  tags: readonly MaterialElementTag[],
  loaders: Record<MaterialElementTag, () => Promise<unknown>> = MATERIAL_ELEMENT_LOADERS,
): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  const pending: Promise<unknown>[] = [];

  for (const tag of tags) {
    if (typeof customElements !== "undefined" && customElements.get(tag)) {
      continue;
    }
    let promise = loadedElementPromises.get(tag);
    if (!promise) {
      const loader = loaders[tag];
      if (!loader) continue;
      promise = loader().catch((err) => {
        loadedElementPromises.delete(tag);
        throw err;
      });
      loadedElementPromises.set(tag, promise);
    }
    pending.push(promise);
  }

  if (pending.length === 0) return Promise.resolve();
  return Promise.all(pending).then(() => undefined);
}

export function useMaterialElements(
  tags: readonly MaterialElementTag[],
  enabled = true,
): void {
  const key = tags.join(",");
  useEffect(() => {
    if (!enabled || !key) return;
    void ensureMaterialElements(key.split(",") as MaterialElementTag[]).catch(() => {
      // ignore dynamic import failures
    });
  }, [enabled, key]);
}
