/**
 * PostCSS plugin that scopes Tailwind `@layer utilities` rules inside lazy-loaded
 * view stylesheets to `[data-css-scope="<name>"]` when the stylesheet contains a
 * `/* @lazy-scope <name> *\/` directive.
 *
 * This prevents deferred CSS chunks (appended to <head> after globals.css) from
 * overriding responsive or state utilities in the root stylesheet (for example,
 * a lazy chunk's `.hidden` or `.grid` overriding root `.sm:flex` or `.sm:hidden`).
 */

const path = require("node:path");

const FILE_SCOPE_MAP = {
  "ResumeBuilderView.css": "builder",
  "OfferHuntWorkspace.css": "radar",
  "AccountTierModal.css": "account-modal",
  "InviteGateModal.css": "invite-gate",
  "MaterialVaultPanel.css": "material-vault",
  "TactileStepSlider.css": "tone-slider",
  "FeedbackDialog.css": "feedback-dialog",
};

function splitSelectors(selectorText) {
  const parts = [];
  let current = "";
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);

    if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

module.exports = () => ({
  postcssPlugin: "postcss-scope-lazy-css",
  OnceExit(root) {
    const inputFile = root.source?.input?.file;
    let scopeName = inputFile ? FILE_SCOPE_MAP[path.basename(inputFile)] ?? null : null;

    if (!scopeName) {
      root.walkComments((comment) => {
        if (scopeName) return;
        const match = comment.text.match(/@lazy-scope\s+([a-zA-Z0-9_-]+)/);
        if (match) {
          scopeName = match[1];
        }
      });
    }

    if (!scopeName) return;

    const prefix = `[data-css-scope="${scopeName}"]`;

    root.walkAtRules("layer", (layerRule) => {
      if (layerRule.params.trim() !== "utilities") return;
      layerRule.walkRules((rule) => {
        // Skip nested rules (their parent rule is already prefixed)
        if (rule.parent && rule.parent.type === "rule") return;
        // Skip @keyframes stops if any appear inside @layer utilities
        if (rule.parent && rule.parent.type === "atrule" && rule.parent.name.endsWith("keyframes")) {
          return;
        }

        const selectors = splitSelectors(rule.selector);
        rule.selector = selectors
          .map((sel) => {
            if (!sel || sel.startsWith(prefix)) return sel;
            return `${prefix} ${sel}`;
          })
          .join(", ");
      });
    });
  },
});

module.exports.postcss = true;
