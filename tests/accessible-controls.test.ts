import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { argbFromHex, hexFromArgb, themeFromSourceColor } from "@material/material-color-utilities";

const ROOT = path.resolve(import.meta.dirname, "..");

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("WCAG 2.2 AA contrast tokens & MaterialProvider hydration", () => {
  it("defines --app-color-placeholder and updates .gemini-spark-box in globals.css", () => {
    const css = fs.readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");

    const placeholderMatch = css.match(/--app-color-placeholder:\s*(#[0-9a-fA-F]{6})\s*;/);
    const iconMutedMatch = css.match(/--app-color-icon-muted:\s*(#[0-9a-fA-F]{6})\s*;/);
    const borderMatch = css.match(/--app-color-input-border:\s*(#[0-9a-fA-F]{6})\s*;/);
    assert.ok(placeholderMatch, "Expected --app-color-placeholder token in globals.css");
    assert.ok(iconMutedMatch, "Expected --app-color-icon-muted token in globals.css");
    assert.ok(borderMatch, "Expected --app-color-input-border token in globals.css");

    const placeholderHex = placeholderMatch[1];
    const iconMutedHex = iconMutedMatch[1];
    const borderHex = borderMatch[1];

    // SC 1.4.3 (>= 4.5:1) for placeholder text on both white and surface-container-low
    assert.ok(
      contrastRatio(placeholderHex, "#ffffff") >= 4.5,
      `Expected ${placeholderHex} on #ffffff >= 4.5:1`,
    );
    assert.ok(
      contrastRatio(placeholderHex, "#f0f4f9") >= 4.5,
      `Expected ${placeholderHex} on #f0f4f9 >= 4.5:1`,
    );

    // SC 1.4.11 (>= 3.0:1) for muted icons on white and bg-slate-50/60 (#fbfcfd) / slate-50 (#f8fafc)
    assert.ok(
      contrastRatio(iconMutedHex, "#ffffff") >= 3.0,
      `Expected ${iconMutedHex} on #ffffff >= 3:1`,
    );
    assert.ok(
      contrastRatio(iconMutedHex, "#f8fafc") >= 3.0,
      `Expected ${iconMutedHex} on #f8fafc >= 3:1`,
    );

    // SC 1.4.11 (>= 3.0:1) for input/slider borders on white, surface-container-low, and surface-container
    assert.ok(
      contrastRatio(borderHex, "#ffffff") >= 3.0,
      `Expected ${borderHex} on #ffffff >= 3:1`,
    );
    assert.ok(
      contrastRatio(borderHex, "#f0f4f9") >= 3.0,
      `Expected ${borderHex} on #f0f4f9 >= 3:1`,
    );
    assert.ok(
      contrastRatio(borderHex, "#e9eef6") >= 3.0,
      `Expected ${borderHex} on #e9eef6 >= 3:1`,
    );

    // .gemini-spark-box uses --app-color-input-border at rest and keeps :focus-within
    assert.match(
      css,
      /\.gemini-spark-box\s*\{[^}]*background:\s*var\(--app-color-input-border\)\s*;/,
    );
    assert.match(css, /\.gemini-spark-box:focus-within\s*\{[^}]*outline:\s*2px solid/);
  });

  it("hydrates --app-color-placeholder in MaterialProvider with >= 4.5:1 contrast across seeds", () => {
    const providerSrc = fs.readFileSync(
      path.join(ROOT, "src/components/material/MaterialProvider.tsx"),
      "utf8",
    );
    assert.match(providerSrc, /setProperty\("--app-color-icon-muted",\s*mutedColor\)/);
    assert.match(providerSrc, /setProperty\("--app-color-placeholder",\s*mutedColor\)/);
    assert.match(providerSrc, /setProperty\("--app-color-input-border",\s*inputBorderColor\)/);
    assert.match(
      providerSrc,
      /setProperty\("--app-color-input-border-focus",\s*inputBorderFocusColor\)/,
    );

    for (const seed of ["#1A73E8", "#0f766e", "#7c3aed", "#b91c1c", "#d97706"]) {
      const theme = themeFromSourceColor(argbFromHex(seed));
      const placeholderHex = hexFromArgb(theme.palettes.neutralVariant.tone(35));
      const borderHex = hexFromArgb(theme.palettes.neutralVariant.tone(45));
      const focusHex = hexFromArgb(theme.palettes.primary.tone(40));

      assert.ok(
        contrastRatio(placeholderHex, "#ffffff") >= 4.5 &&
          contrastRatio(placeholderHex, "#f0f4f9") >= 4.5 &&
          contrastRatio(placeholderHex, "#f8fafc") >= 3.0,
        `Seed ${seed}: placeholder/icon-muted ${placeholderHex} must meet contrast requirements`,
      );
      assert.ok(
        contrastRatio(borderHex, "#ffffff") >= 3.0 &&
          contrastRatio(borderHex, "#f0f4f9") >= 3.0 &&
          contrastRatio(borderHex, "#e9eef6") >= 3.0,
        `Seed ${seed}: border ${borderHex} must be >= 3:1 on #ffffff, #f0f4f9, and #e9eef6`,
      );
      assert.ok(
        contrastRatio(focusHex, "#ffffff") >= 3.0 &&
          contrastRatio(focusHex, "#e9eef6") >= 3.0,
        `Seed ${seed}: focus border ${focusHex} must be >= 3:1`,
      );
    }
  });
});

describe("AccessibleInput, AccessibleTextarea, and AccessibleSelect primitives", () => {
  it("renders WCAG-compliant border, focus, placeholder, and ARIA attributes via FormField", () => {
    const outFile = path.join(ROOT, "node_modules/.cache/accessible-controls-render-check.mjs");
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const entryFile = path.join(ROOT, "node_modules/.cache/accessible-controls-entry.tsx");
    fs.writeFileSync(
      entryFile,
      `
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FormField,
  AccessibleInput,
  AccessibleTextarea,
  AccessibleSelect,
} from "../../src/components/ui/FormField.tsx";
import { TierBadgeButton } from "../../src/components/app/TierBadgeButton.tsx";
import { TactileStepSlider } from "../../src/components/ui/TactileStepSlider.tsx";
import { StepStatusIndicator } from "../../src/components/ui/StepStatusIndicator.tsx";

const outlinedHtml = renderToStaticMarkup(
  <FormField label="邮箱" error="格式不正确" id="email-field">
    {(controlProps) => (
      <AccessibleInput
        {...controlProps}
        type="email"
        placeholder="name@example.com"
        className="w-full rounded-xl px-3 py-2"
      />
    )}
  </FormField>
);

const embeddedHtml = renderToStaticMarkup(
  <AccessibleInput variant="embedded" placeholder="告诉 AI" className="bg-transparent" />
);

const textareaHtml = renderToStaticMarkup(
  <AccessibleTextarea rows={3} placeholder="粘贴 JD" className="w-full" />
);

const selectHtml = renderToStaticMarkup(
  <AccessibleSelect aria-label="阶段" className="h-7">
    <option value="saved">已收藏</option>
  </AccessibleSelect>
);

const proBadgeHtml = renderToStaticMarkup(
  <TierBadgeButton
    snapshot={{
      account: null,
      tier: "pro",
      tierConfig: { id: "pro", label: "Pro", dailyLimit: 50, limit10m: 20, maxOffers: 50, maxResumes: 50, description: "" } as never,
      usage: { usedToday: 0, dailyLimit: 50, used10m: 0, limit10m: 20 },
      canSwitchTier: false,
      allTiers: {} as never,
    }}
    showNewTag
    onClick={() => {}}
  />
);

const sliderHtml = renderToStaticMarkup(
  <TactileStepSlider
    label="面试官风格"
    options={[
      { id: "mild", label: "温和引导" },
      { id: "sharp", label: "犀利面试官" },
      { id: "roast", label: "魔鬼压面" },
    ]}
    value="mild"
    onChange={() => {}}
  />
);

const pendingStepHtml = renderToStaticMarkup(
  <StepStatusIndicator status="pending" />
);

console.log(JSON.stringify({ outlinedHtml, embeddedHtml, textareaHtml, selectHtml, proBadgeHtml, sliderHtml, pendingStepHtml }));
`,
      "utf8",
    );

    execFileSync(
      path.join(ROOT, "node_modules/.bin/esbuild"),
      [
        entryFile,
        "--bundle",
        "--platform=node",
        "--format=esm",
        "--packages=external",
        "--jsx=automatic",
        `--outfile=${outFile}`,
      ],
      { cwd: ROOT, stdio: "pipe" },
    );

    const stdout = execFileSync(process.execPath, [outFile], { cwd: ROOT, encoding: "utf8" });
    const {
      outlinedHtml,
      embeddedHtml,
      textareaHtml,
      selectHtml,
      proBadgeHtml,
      sliderHtml,
      pendingStepHtml,
    } = JSON.parse(stdout) as Record<string, string>;

    // Outlined input preserves FormField ARIA contract + border/focus/placeholder tokens
    assert.match(outlinedHtml, /id="email-field"/);
    assert.match(outlinedHtml, /aria-invalid="true"/);
    assert.match(outlinedHtml, /aria-describedby="[^"]+-error"/);
    assert.match(outlinedHtml, /border-\[var\(--app-color-input-border\)\]/);
    assert.match(outlinedHtml, /focus:border-\[var\(--app-color-input-border-focus\)\]/);
    assert.match(outlinedHtml, /placeholder:text-\[var\(--app-color-placeholder\)\]/);
    assert.match(outlinedHtml, /placeholder:opacity-100/);

    // Embedded input uses border-0 while keeping 100% opacity placeholder token
    assert.match(embeddedHtml, /\bborder-0\b/);
    assert.match(embeddedHtml, /placeholder:text-\[var\(--app-color-placeholder\)\]/);
    assert.match(embeddedHtml, /placeholder:opacity-100/);

    // Textarea & Select primitives
    assert.match(textareaHtml, /<textarea[^>]*border-\[var\(--app-color-input-border\)\]/);
    assert.match(textareaHtml, /placeholder:text-\[var\(--app-color-placeholder\)\]/);
    assert.match(selectHtml, /<select[^>]*border-\[var\(--app-color-input-border\)\]/);
    assert.match(selectHtml, /focus:border-\[var\(--app-color-input-border-focus\)\]/);

    // PRO NEW badge uses solid dark #0b0d17 background with white text (19.37:1)
    assert.match(proBadgeHtml, /bg-\[#0b0d17\][^"]*text-white[^>]*>NEW</);
    assert.doesNotMatch(proBadgeHtml, /bg-white\/20[^>]*>NEW</);
    assert.ok(contrastRatio("#ffffff", "#0b0d17") >= 19.0);

    // TactileStepSlider binds pill rail (1px) and white thumb (2px) to semantic contrast border tokens
    assert.match(
      sliderHtml,
      /rounded-full border border-\[var\(--app-color-input-border\)\] bg-\[var\(--md-sys-color-surface-container\)\]/,
    );
    assert.match(
      sliderHtml,
      /slider-thumb-transition[^>]*rounded-full border-2 bg-white border-\[var\(--app-color-input-border\)\]/,
    );
    const sliderSrc = fs.readFileSync(
      path.join(ROOT, "src/components/ui/TactileStepSlider.tsx"),
      "utf8",
    );
    assert.match(
      sliderSrc,
      /dragging\s*\?\s*"border-\[var\(--app-color-input-border-focus\)\]"\s*:\s*"border-\[var\(--app-color-input-border\)\]"/,
    );

    // StepStatusIndicator pending icon uses --app-color-icon-muted instead of text-slate-400
    assert.match(pendingStepHtml, /text-\[var\(--app-color-icon-muted\)\]/);
    assert.doesNotMatch(pendingStepHtml, /\btext-slate-400\b/);
    const stepIndicatorSrc = fs.readFileSync(
      path.join(ROOT, "src/components/ui/StepStatusIndicator.tsx"),
      "utf8",
    );
    assert.doesNotMatch(stepIndicatorSrc, /\btext-slate-400\b/);
  });

  it("migrates all nine audited components to shared accessible primitives without raw text inputs or dimmed placeholders", () => {
    const auditedFiles = [
      "src/components/app/ProfileMentorView.tsx",
      "src/components/app/ResumeBuilderView.tsx",
      "src/components/OfferHuntWorkspace.tsx",
      "src/components/app/ImportJdDrawer.tsx",
      "src/components/app/WebsiteStyle.tsx",
      "src/components/app/MaterialVaultPanel.tsx",
      "src/components/app/FeedbackAndPrivacyBar.tsx",
      "src/components/app/AccountTierModal.tsx",
      "src/components/app/InviteGateModal.tsx",
    ];

    for (const relPath of auditedFiles) {
      const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
      assert.match(
        src,
        /Accessible(?:Input|Textarea|Select)/,
        `${relPath} must use shared Accessible* primitives`,
      );
      assert.doesNotMatch(
        src,
        /<textarea\b/,
        `${relPath} should not contain raw <textarea> elements`,
      );
      assert.doesNotMatch(
        src,
        /<select\b/,
        `${relPath} should not contain raw <select> elements`,
      );
      // Only hidden file inputs and checkboxes may remain raw <input>
      const rawInputs = src.match(/<input\b[\s\S]*?\/>/g) ?? [];
      for (const tag of rawInputs) {
        assert.match(
          tag,
          /type="(?:file|checkbox)"/,
          `${relPath} contains unmigrated raw <input>: ${tag.slice(0, 80)}`,
        );
      }
      assert.doesNotMatch(
        src,
        /placeholder:text-\[[^\]]+\]\/(?:60|65)\b/,
        `${relPath} should not dim placeholder text opacity`,
      );
    }
  });
});
