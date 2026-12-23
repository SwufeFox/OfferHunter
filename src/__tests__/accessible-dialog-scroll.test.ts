import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ACCESSIBLE_DIALOG_DEFAULT_BACKDROP_CLASS,
  ACCESSIBLE_DIALOG_DEFAULT_PANEL_CLASS,
  composeAccessibleDialogBackdropClassName,
  composeAccessibleDialogPanelClassName,
} from "../components/ui/AccessibleDialog.tsx";

const repoRoot = process.cwd();

function readSource(relPath: string): string {
  return readFileSync(path.join(repoRoot, relPath), "utf8");
}

function tokenizeClasses(className: string): string[] {
  return className.trim().split(/\s+/).filter(Boolean);
}

describe("AccessibleDialog viewport-safe scroll defaults (WCAG 1.4.10 / C31 / F102)", () => {
  it("always emits viewport height caps and vertical overflow scrolling on the panel", () => {
    const cases = [
      undefined,
      "",
      "w-full max-w-sm rounded-2xl bg-white p-4",
      "w-full max-w-3xl rounded-[28px] bg-white p-5 shadow-2xl",
    ];

    for (const customPanel of cases) {
      const classes = composeAccessibleDialogPanelClassName(customPanel);
      const tokens = tokenizeClasses(classes);

      assert.ok(tokens.includes("max-h-[90vh]"), `Expected max-h-[90vh] in: ${classes}`);
      assert.ok(tokens.includes("max-h-[90dvh]"), `Expected max-h-[90dvh] in: ${classes}`);
      assert.ok(
        tokens.includes("supports-[max-height:90dvh]:max-h-[90dvh]"),
        `Expected supports-[max-height:90dvh]:max-h-[90dvh] in: ${classes}`,
      );
      assert.ok(
        tokens.indexOf("max-h-[90vh]") < tokens.indexOf("max-h-[90dvh]"),
        `Expected max-h-[90vh] before max-h-[90dvh] in: ${classes}`,
      );
      assert.ok(tokens.includes("overflow-y-auto"), `Expected overflow-y-auto in: ${classes}`);
      assert.ok(tokens.includes("overscroll-contain"), `Expected overscroll-contain in: ${classes}`);
      assert.ok(tokens.includes("my-auto"), `Expected my-auto in: ${classes}`);

      if (customPanel && customPanel.trim()) {
        for (const token of tokenizeClasses(customPanel)) {
          assert.ok(tokens.includes(token), `Expected consumer token ${token} in: ${classes}`);
        }
      }
    }
  });

  it("always emits fixed scrollable flexbox layout on the backdrop and compact default padding", () => {
    const defaultBackdrop = composeAccessibleDialogBackdropClassName();
    const defaultTokens = tokenizeClasses(defaultBackdrop);

    for (const required of [
      "fixed",
      "inset-0",
      "z-50",
      "flex",
      "items-center",
      "justify-center",
      "overflow-y-auto",
      "overscroll-contain",
      "p-2",
      "sm:p-4",
    ]) {
      assert.ok(
        defaultTokens.includes(required),
        `Expected ${required} in default backdrop: ${defaultBackdrop}`,
      );
    }

    assert.match(ACCESSIBLE_DIALOG_DEFAULT_BACKDROP_CLASS, /\bp-2\b/);
    assert.match(ACCESSIBLE_DIALOG_DEFAULT_BACKDROP_CLASS, /\bsm:p-4\b/);
    assert.match(ACCESSIBLE_DIALOG_DEFAULT_PANEL_CLASS, /\bp-[456]\b/);

    for (const customBackdrop of ["", "bg-black/45 p-2 backdrop-blur-[3px] sm:p-5"]) {
      const classes = composeAccessibleDialogBackdropClassName(customBackdrop);
      const tokens = tokenizeClasses(classes);
      for (const required of [
        "fixed",
        "inset-0",
        "z-50",
        "flex",
        "items-center",
        "justify-center",
        "overflow-y-auto",
        "overscroll-contain",
      ]) {
        assert.ok(
          tokens.includes(required),
          `Expected ${required} in custom backdrop: ${classes}`,
        );
      }
    }
  });

  it("keeps tabIndex={-1} on the scrollable dialog panel for keyboard scrolling", () => {
    const source = readSource("src/components/ui/AccessibleDialog.tsx");
    const panelBlock = source.match(
      /<div[\s\S]*?ref=\{panelRef\}[\s\S]*?className=\{composeAccessibleDialogPanelClassName\(panelClassName\)\}[\s\S]*?>/,
    );
    assert.ok(panelBlock, "Expected AccessibleDialog panel element using composeAccessibleDialogPanelClassName");
    assert.match(panelBlock[0], /tabIndex=\{-1\}/);
  });

  it("refactors FeedbackAndPrivacyBar, ConfirmDialog, and AccountTierModal to pass visual overrides only", () => {
    const consumers = [
      "src/components/app/FeedbackAndPrivacyBar.tsx",
      "src/components/ui/ConfirmDialog.tsx",
      "src/components/app/AccountTierModal.tsx",
    ];

    for (const relPath of consumers) {
      const source = readSource(relPath);
      const dialogTag = source.match(/<AccessibleDialog[\s\S]*?>/);
      assert.ok(dialogTag, `Expected <AccessibleDialog ...> in ${relPath}`);

      assert.doesNotMatch(
        dialogTag[0],
        /\bfixed\b|\binset-0\b/,
        `${relPath} should not duplicate fixed backdrop layout classes on AccessibleDialog`,
      );
      assert.doesNotMatch(
        dialogTag[0],
        /\boverflow-y-auto\b|\bmax-h-\[90d?vh\]/,
        `${relPath} should not duplicate overflow/max-h classes on AccessibleDialog`,
      );
      assert.match(
        dialogTag[0],
        /panelClassName="[^"]*\bp-[456]\b/,
        `${relPath} should preserve at least p-4/p-5 internal panel padding for focus rings`,
      );
    }
  });
});
