import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FeedbackAndPrivacyBar } from "../components/app/FeedbackAndPrivacyBar.tsx";
import { MaterialVaultPanel } from "../components/app/MaterialVaultPanel.tsx";

const repoRoot = process.cwd();

function readSource(relPath: string): string {
  return readFileSync(path.join(repoRoot, relPath), "utf8");
}

describe("FeedbackAndPrivacyBar accessible name and compact target size", () => {
  it("renders motion toggle with visible label as accessible name, aria-pressed, and compact-target-tight", () => {
    const html = renderToStaticMarkup(
      React.createElement(FeedbackAndPrivacyBar, { currentView: "mentor" }),
    );

    const motionButtonMatch = html.match(/<button[^>]*aria-pressed="false"[^>]*>[\s\S]*?<\/button>/);
    assert.ok(motionButtonMatch, "Expected motion toggle button with aria-pressed=\"false\"");

    const motionButtonHtml = motionButtonMatch[0];
    assert.doesNotMatch(
      motionButtonHtml,
      /\baria-label=/,
      "Motion toggle must not override visible text with a mismatched aria-label (WCAG 2.5.3 / G211)",
    );
    assert.match(
      motionButtonHtml,
      /class="[^"]*\bcompact-target-tight\b[^"]*"/,
      "Motion toggle must apply compact-target-tight for >= 24x24px target size (WCAG 2.5.8 / C42)",
    );
    assert.match(
      motionButtonHtml,
      /<span>暂停动画<\/span>/,
      "Motion toggle must render visible label 暂停动画",
    );

    // Adjacent feedback button should remain aligned with compact-target-tight
    assert.match(
      html,
      /<button[^>]*class="[^"]*\bcompact-target-tight\b[^"]*"[^>]*>[\s\S]*?反馈<\/button>/,
    );
  });

  it("keeps reducedMotion=true state free of aria-label mismatch", () => {
    const source = readSource("src/components/app/FeedbackAndPrivacyBar.tsx");
    const buttonBlock = source.match(/<button[\s\S]*?aria-pressed=\{reducedMotion\}[\s\S]*?<\/button>/);
    assert.ok(buttonBlock, "Expected motion toggle button in FeedbackAndPrivacyBar.tsx");
    assert.doesNotMatch(buttonBlock[0], /\baria-label=/);
    assert.match(buttonBlock[0], /reducedMotion \? "已暂停动画" : "暂停动画"/);
    assert.match(buttonBlock[0], /\bcompact-target-tight\b/);
  });
});

describe("TierUpgradeCeremony dismiss button label-in-name", () => {
  it("starts dismiss button aria-label with visible text 跳过 (WCAG 2.5.3 / G208)", () => {
    const source = readSource("src/components/app/TierUpgradeCeremony.tsx");
    const dismissButtonMatch = source.match(
      /<button[\s\S]*?aria-label=\{`([^`]+)`\}[\s\S]*?<span>跳过<\/span>[\s\S]*?<\/button>/,
    );
    assert.ok(dismissButtonMatch, "Expected dismiss button with 跳过 visible label");
    const ariaLabelTemplate = dismissButtonMatch[1];
    assert.ok(
      ariaLabelTemplate.startsWith("跳过"),
      `Expected dismiss button aria-label to start with "跳过", got: ${ariaLabelTemplate}`,
    );
  });
});

describe("OfferHuntWorkspace outreach links target size and label-in-name", () => {
  const source = readSource("src/components/OfferHuntWorkspace.tsx");
  const anchors = Array.from(source.matchAll(/<a\b[\s\S]*?<\/a>/g), (m) => m[0]);

  function findAnchor(pattern: RegExp, label: string): string {
    const found = anchors.find((anchor) => pattern.test(anchor));
    assert.ok(found, `Expected anchor matching ${label}`);
    return found;
  }

  it("applies compact-target-tight to Boss tab mailto, 原岗位页, and 公司官网 links", () => {
    const mailtoAnchor = findAnchor(/📧 \{email\}/, "Boss tab mailto link");
    assert.match(mailtoAnchor, /className="[^"]*\bcompact-target-tight\b[^"]*"/);

    const sourceAnchor = findAnchor(/原岗位页 <span aria-hidden="true">↗<\/span>/, "原岗位页 link");
    assert.match(sourceAnchor, /className="[^"]*\bcompact-target-tight\b[^"]*"/);
    const sourceAriaLabel = sourceAnchor.match(/aria-label=\{`([^`]+)`\}/)?.[1] ?? "";
    assert.ok(sourceAriaLabel.includes("原岗位页"), `aria-label must include 原岗位页, got: ${sourceAriaLabel}`);
    assert.match(sourceAnchor, /target="_blank"/);
    assert.match(sourceAnchor, /rel="noreferrer"/);

    const companyAnchor = findAnchor(/公司官网 <span aria-hidden="true">↗<\/span>/, "公司官网 link");
    assert.match(companyAnchor, /className="[^"]*\bcompact-target-tight\b[^"]*"/);
    const companyAriaLabel = companyAnchor.match(/aria-label=\{`([^`]+)`\}/)?.[1] ?? "";
    assert.ok(companyAriaLabel.includes("公司官网"), `aria-label must include 公司官网, got: ${companyAriaLabel}`);
    assert.match(companyAnchor, /target="_blank"/);
    assert.match(companyAnchor, /rel="noreferrer"/);
  });

  it("applies compact-target-tight and aligns aria-label on Resume tab 打开投递页 link", () => {
    const applyAnchor = findAnchor(/打开投递页 <span aria-hidden="true">↗<\/span>/, "打开投递页 link");
    assert.match(applyAnchor, /className="[^"]*\bcompact-target-tight\b[^"]*"/);
    const applyAriaLabel = applyAnchor.match(/aria-label=\{`([^`]+)`\}/)?.[1] ?? "";
    assert.ok(
      applyAriaLabel.startsWith("打开投递页"),
      `Expected aria-label to start with "打开投递页", got: ${applyAriaLabel}`,
    );
    assert.match(applyAnchor, /target="_blank"/);
    assert.match(applyAnchor, /rel="noreferrer"/);
  });

  it("applies compact-target-tight and aligns aria-label on Email tab 打开官网 / 招聘页 link", () => {
    const applyAnchor = findAnchor(/打开官网 \/ 招聘页 <span aria-hidden="true">↗<\/span>/, "打开官网 / 招聘页 link");
    assert.match(applyAnchor, /className="[^"]*\bcompact-target-tight\b[^"]*"/);
    const applyAriaLabel = applyAnchor.match(/aria-label=\{`([^`]+)`\}/)?.[1] ?? "";
    assert.ok(
      applyAriaLabel.startsWith("打开官网 / 招聘页"),
      `Expected aria-label to start with "打开官网 / 招聘页", got: ${applyAriaLabel}`,
    );
    assert.match(applyAnchor, /target="_blank"/);
    assert.match(applyAnchor, /rel="noreferrer"/);
  });
});

describe("ResumeEvidence line-edit button label-in-name", () => {
  it("starts line-edit button aria-label with visible text 编辑这一行 (WCAG 2.5.3 / G208)", () => {
    const source = readSource("src/components/app/ResumeEvidence.tsx");
    const buttons = Array.from(source.matchAll(/<button\b[\s\S]*?<\/button>/g), (m) => m[0]);
    const editButton = buttons.find((button) => />\s*编辑这一行\s*<\/button>/.test(button));
    assert.ok(editButton, "Expected line-edit button with 编辑这一行 visible label");
    const ariaLabelTemplate = editButton.match(/aria-label=\{`([^`]+)`\}/)?.[1] ?? "";
    assert.ok(
      ariaLabelTemplate.startsWith("编辑这一行"),
      `Expected line-edit button aria-label to start with "编辑这一行", got: ${ariaLabelTemplate}`,
    );
  });
});

describe("MaterialVaultPanel note disclosure state (WCAG 4.1.2 / G108)", () => {
  it("renders collapsed 零散笔记 button with aria-expanded=\"false\" and no aria-controls", () => {
    const html = renderToStaticMarkup(
      React.createElement(MaterialVaultPanel, {
        materials: [],
        onStoreUpdated: () => {},
      }),
    );

    const noteButtonMatch = html.match(
      /<md-outlined-button[^>]*>[\s\S]*?零散笔记[\s\S]*?<\/md-outlined-button>/,
    );
    assert.ok(noteButtonMatch, "Expected 零散笔记 <md-outlined-button> in rendered HTML");
    assert.match(
      noteButtonMatch[0],
      /\baria-expanded="false"/,
      "Collapsed note toggle button must serialize aria-expanded=\"false\"",
    );
    assert.doesNotMatch(
      noteButtonMatch[0],
      /\baria-controls=/,
      "Collapsed note toggle button must omit aria-controls when the form is unmounted",
    );
  });

  it("wires useId, aria-expanded, conditional aria-controls, and matching form id in source", () => {
    const source = readSource("src/components/app/MaterialVaultPanel.tsx");
    assert.match(source, /import\s*\{[^}]*\buseId\b[^}]*\}\s*from\s*"react"/);
    assert.match(source, /const\s+noteFormId\s*=\s*useId\(\)/);

    const noteButtonBlock = source.match(
      /<md-outlined-button[\s\S]*?\{addingNote \? "收起笔记" : "零散笔记"\}[\s\S]*?<\/md-outlined-button>/,
    );
    assert.ok(noteButtonBlock, "Expected 零散笔记 <md-outlined-button> in MaterialVaultPanel.tsx");
    assert.match(noteButtonBlock[0], /aria-expanded=\{addingNote \? "true" : "false"\}/);
    assert.match(
      noteButtonBlock[0],
      /aria-controls=\{addingNote \? noteFormId : undefined\}/,
    );

    const noteFormBlock = source.match(/\{addingNote && \(\s*<div[\s\S]*?记一条零散素材/);
    assert.ok(noteFormBlock, "Expected inline note form container in MaterialVaultPanel.tsx");
    assert.match(noteFormBlock[0], /id=\{noteFormId\}/);
  });
});

describe("InviteGateModal loading fallback landmark (WCAG 1.3.1 & 4.1.2 / H101, ARIA11)", () => {
  it("preserves native <main> landmark and nests <div role=\"status\" aria-live=\"polite\">", () => {
    const source = readSource("src/app/page.tsx");
    const inviteGateBlock = source.match(
      /const InviteGateModal = dynamic\([\s\S]*?\);\n/,
    );
    assert.ok(inviteGateBlock, "Expected InviteGateModal dynamic import in src/app/page.tsx");
    assert.match(
      inviteGateBlock[0],
      /loading:\s*\(\)\s*=>\s*<InviteGateLoadingFallback\s*\/>/,
      "Expected InviteGateModal to render InviteGateLoadingFallback",
    );

    const fallbackBlock = source.match(
      /function InviteGateLoadingFallback\(\)\s*\{[\s\S]*?\n\}\n/,
    );
    assert.ok(fallbackBlock, "Expected InviteGateLoadingFallback in src/app/page.tsx");

    const mainOpenTag = fallbackBlock[0].match(/<main\b[^>]*>/);
    assert.ok(mainOpenTag, "Expected <main> in InviteGateLoadingFallback");
    assert.doesNotMatch(
      mainOpenTag[0],
      /\brole=/,
      "<main> must not have role=\"status\" overriding its native main landmark",
    );

    assert.match(
      fallbackBlock[0],
      /<div\b[^>]*role="status"[^>]*aria-live="polite"[^>]*>[\s\S]*?<md-circular-progress\b[\s\S]*?<\/div>/,
      "Expected nested <div role=\"status\" aria-live=\"polite\"> wrapping <md-circular-progress>",
    );
  });
});

describe("ResumeBuilderView renderOutlineLine heading levels (WCAG 1.3.1 & F43 / G115)", () => {
  it("maps Markdown # through #### headings to h2 through h5 with no h1", () => {
    const source = readSource("src/components/app/ResumeBuilderView.tsx");
    const fnMatch = source.match(
      /function renderOutlineLine\([\s\S]*?\n\}\n/,
    );
    assert.ok(fnMatch, "Expected renderOutlineLine in ResumeBuilderView.tsx");
    const fnBody = fnMatch[0];

    assert.doesNotMatch(
      fnBody,
      /<h1\b/,
      "renderOutlineLine must not render <h1> inside <main> where page.tsx already renders <h1>",
    );
    assert.match(
      fnBody,
      /if \(line\.startsWith\("# "\) && !line\.startsWith\("##"\)\)[\s\S]*?<h2\b[\s\S]*?<\/h2>/,
      "Expected # line to render <h2>",
    );
    assert.match(
      fnBody,
      /if \(line\.startsWith\("## "\)\)[\s\S]*?<h3\b[\s\S]*?<\/h3>/,
      "Expected ## line to render <h3>",
    );
    assert.match(
      fnBody,
      /if \(line\.startsWith\("### "\)\)[\s\S]*?<h4\b[\s\S]*?<\/h4>/,
      "Expected ### line to render <h4>",
    );
    assert.match(
      fnBody,
      /if \(line\.startsWith\("#### "\)\)[\s\S]*?<h5\b[\s\S]*?<\/h5>/,
      "Expected #### line to render <h5>",
    );
  });
});
