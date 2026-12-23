import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FeedbackAndPrivacyBar } from "../components/app/FeedbackAndPrivacyBar.tsx";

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
