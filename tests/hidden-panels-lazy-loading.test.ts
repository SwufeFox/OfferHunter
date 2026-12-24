import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("Hidden panels lazy-loading and scoped CSS guardrails", () => {
  it("keeps ProfileMentorView free of static value imports for MaterialVaultPanel and TactileStepSlider", () => {
    const src = readSource("src/components/app/ProfileMentorView.tsx");

    // No static value import for MaterialVaultPanel
    assert.doesNotMatch(
      src,
      /^\s*import\s+(?!type\b)[^;]*?from\s+["']@\/components\/app\/MaterialVaultPanel["']/m,
      "ProfileMentorView.tsx must not statically import MaterialVaultPanel",
    );

    // No static value import for TactileStepSlider (import type is allowed)
    assert.doesNotMatch(
      src,
      /^\s*import\s+(?!type\b)[^;]*?from\s+["']@\/components\/ui\/TactileStepSlider["']/m,
      "ProfileMentorView.tsx must not statically import TactileStepSlider as a runtime value",
    );

    // Uses next/dynamic + Promise.all with scoped CSS files
    assert.match(src, /import\s+dynamic\s+from\s+["']next\/dynamic["']/);
    assert.match(src, /import\(["']@\/components\/app\/MaterialVaultPanel["']\)/);
    assert.match(src, /import\(["']@\/components\/app\/MaterialVaultPanel\.css["']\)/);
    assert.match(src, /import\(["']@\/components\/ui\/TactileStepSlider["']\)/);
    assert.match(src, /import\(["']@\/components\/ui\/TactileStepSlider\.css["']\)/);

    // Mounts inside matching data-css-scope wrappers
    assert.match(src, /data-css-scope="material-vault"/);
    assert.match(src, /data-css-scope="tone-slider"/);
  });

  it("keeps FeedbackAndPrivacyBar free of eager dialog, form, and dialog-only icon imports", () => {
    const src = readSource("src/components/app/FeedbackAndPrivacyBar.tsx");

    assert.doesNotMatch(
      src,
      /from\s+["']@\/components\/ui\/AccessibleDialog["']/,
      "FeedbackAndPrivacyBar.tsx must not statically import AccessibleDialog",
    );
    assert.doesNotMatch(
      src,
      /from\s+["']@\/components\/ui\/FormField["']/,
      "FeedbackAndPrivacyBar.tsx must not statically import FormField",
    );
    assert.doesNotMatch(
      src,
      /^\s*import\s+(?!type\b)[^;]*?from\s+["']@\/components\/app\/FeedbackDialog["']/m,
      "FeedbackAndPrivacyBar.tsx must not statically import FeedbackDialog",
    );
    assert.doesNotMatch(
      src,
      /\b(?:ThumbsUp|ThumbsDown|X)\b/,
      "FeedbackAndPrivacyBar.tsx must not import dialog-only icons",
    );

    // Uses next/dynamic + Promise.all with FeedbackDialog.css
    assert.match(src, /import\s+dynamic\s+from\s+["']next\/dynamic["']/);
    assert.match(src, /import\(["']@\/components\/app\/FeedbackDialog["']\)/);
    assert.match(src, /import\(["']@\/components\/app\/FeedbackDialog\.css["']\)/);
  });

  it("removes the five hidden-panel @source directives from src/app/globals.css", () => {
    const css = readSource("src/app/globals.css");

    const forbiddenSources = [
      "MaterialVaultPanel.tsx",
      "AccessibleDialog.tsx",
      "ConfirmDialog.tsx",
      "FormField.tsx",
      "TactileStepSlider.tsx",
    ];

    for (const file of forbiddenSources) {
      assert.doesNotMatch(
        css,
        new RegExp(`@source\\s+["'][^"']*${file.replace(".", "\\.")}["']`),
        `src/app/globals.css must not scan hidden module ${file}`,
      );
    }
  });

  it("registers all three new @lazy-scope stylesheets in postcss-scope-lazy-css.cjs and uses no-Preflight structure", () => {
    const postcssSrc = readSource("scripts/postcss-scope-lazy-css.cjs");

    const expectedScopes = [
      {
        file: "src/components/app/MaterialVaultPanel.css",
        basename: "MaterialVaultPanel.css",
        scope: "material-vault",
      },
      {
        file: "src/components/ui/TactileStepSlider.css",
        basename: "TactileStepSlider.css",
        scope: "tone-slider",
      },
      {
        file: "src/components/app/FeedbackDialog.css",
        basename: "FeedbackDialog.css",
        scope: "feedback-dialog",
      },
    ];

    for (const { file, basename, scope } of expectedScopes) {
      assert.match(
        postcssSrc,
        new RegExp(`["']${basename.replace(".", "\\.")}["']:\\s*["']${scope}["']`),
        `FILE_SCOPE_MAP in postcss-scope-lazy-css.cjs must map ${basename} -> ${scope}`,
      );

      const css = readSource(file);
      assert.match(
        css,
        new RegExp(`/\\*\\s*@lazy-scope\\s+${scope}\\s*\\*/`),
        `${file} must declare /* @lazy-scope ${scope} */`,
      );
      assert.match(
        css,
        /@import\s+["']tailwindcss\/utilities\.css["']\s+layer\(utilities\)\s+source\(none\);/,
        `${file} must import tailwindcss/utilities.css without Preflight`,
      );
      assert.doesNotMatch(
        css,
        /@import\s+["']tailwindcss["']/,
        `${file} must not import full tailwindcss with Preflight`,
      );
    }
  });

  it("forwards cssScope through ConfirmDialog and declares dialog @source coverage in all consumers", () => {
    const confirmSrc = readSource("src/components/ui/ConfirmDialog.tsx");
    assert.match(confirmSrc, /cssScope\?:\s*string/);
    assert.match(confirmSrc, /cssScope=\{cssScope\}/);

    const feedbackDialogSrc = readSource("src/components/app/FeedbackDialog.tsx");
    assert.match(feedbackDialogSrc, /cssScope="feedback-dialog"/);

    const materialVaultSrc = readSource("src/components/app/MaterialVaultPanel.tsx");
    assert.match(materialVaultSrc, /cssScope="material-vault"/);

    const builderSrc = readSource("src/components/app/ResumeBuilderView.tsx");
    assert.match(builderSrc, /cssScope="builder"/);
    const builderCss = readSource("src/components/app/ResumeBuilderView.css");
    assert.match(builderCss, /@source\s+["']\.\.\/ui\/AccessibleDialog\.tsx["'];/);
    assert.match(builderCss, /@source\s+["']\.\.\/ui\/ConfirmDialog\.tsx["'];/);

    const radarSrc = readSource("src/components/OfferHuntWorkspace.tsx");
    assert.match(radarSrc, /cssScope="radar"/);
    const radarCss = readSource("src/components/OfferHuntWorkspace.css");
    assert.match(radarCss, /@source\s+["']\.\/ui\/AccessibleDialog\.tsx["'];/);
    assert.match(radarCss, /@source\s+["']\.\/ui\/ConfirmDialog\.tsx["'];/);
  });
});
