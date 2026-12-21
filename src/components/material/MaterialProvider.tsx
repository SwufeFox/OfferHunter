"use client";

import { useEffect, type ReactNode } from "react";
import {
  argbFromHex,
  hexFromArgb,
  themeFromSourceColor,
  applyTheme,
} from "@material/material-color-utilities";

let registered = false;

export function applyMaterialDynamicSeed(seedHex = "#1A73E8") {
  if (typeof document === "undefined") return;
  try {
    const theme = themeFromSourceColor(argbFromHex(seedHex));
    applyTheme(theme, { target: document.documentElement, dark: false });
    const rootStyle = document.documentElement.style;
    const mutedColor = hexFromArgb(theme.palettes.neutralVariant.tone(35));
    const inputBorderColor = hexFromArgb(theme.palettes.neutralVariant.tone(45));
    const inputBorderFocusColor = hexFromArgb(theme.palettes.primary.tone(40));
    rootStyle.setProperty("--app-color-text-muted", mutedColor);
    rootStyle.setProperty("--app-color-icon-muted", mutedColor);
    rootStyle.setProperty("--app-color-input-border", inputBorderColor);
    rootStyle.setProperty("--app-color-input-border-focus", inputBorderFocusColor);
  } catch {
    // ignore invalid hex
  }
}

export function MaterialProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    applyMaterialDynamicSeed("#1A73E8");

    if (!registered) {
      registered = true;
      void Promise.all([
        import("@material/web/button/filled-button.js"),
        import("@material/web/button/filled-tonal-button.js"),
        import("@material/web/button/outlined-button.js"),
        import("@material/web/button/text-button.js"),
        import("@material/web/iconbutton/icon-button.js"),
        import("@material/web/iconbutton/filled-icon-button.js"),
        import("@material/web/progress/linear-progress.js"),
        import("@material/web/progress/circular-progress.js"),
        import("@material/web/chips/chip-set.js"),
        import("@material/web/chips/assist-chip.js"),
        import("@material/web/ripple/ripple.js"),
        import("@material/web/divider/divider.js"),
        import("@material/web/elevation/elevation.js"),
      ]);
    }
  }, []);

  return <>{children}</>;
}
