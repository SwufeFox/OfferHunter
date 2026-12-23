import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrandCharmButton, DesktopNavBar } from "../components/app/AppHeaderIslands.tsx";
import {
  ProfileMentorView,
  cleanContactText,
  formatLinkChip,
} from "../components/app/ProfileMentorView.tsx";
import {
  ResumeBuilderView,
  HISTORY_TIME_FORMATTER,
  formatHistoryTime,
} from "../components/app/ResumeBuilderView.tsx";
import {
  OfferHuntWorkspace,
  sortOffersByOrderAndTime,
} from "../components/OfferHuntWorkspace.tsx";
import { ElapsedTimer } from "../components/ui/ElapsedTimer.tsx";
import { LiveAnnouncerProvider } from "../components/ui/LiveAnnouncer.tsx";
import { MotionPreferenceProvider } from "../components/app/MotionPreferenceProvider.tsx";
import type { ClientOfferHuntDatabase, StoredOfferRecord } from "../lib/storage/db.ts";

const REACT_MEMO_TYPE = Symbol.for("react.memo");

function createSampleOffer(overrides: Partial<StoredOfferRecord> = {}): StoredOfferRecord {
  return {
    id: overrides.id ?? "offer-1",
    company: overrides.company ?? "Acme AI",
    companyUrl: "https://acme.example.com",
    role: overrides.role ?? "Frontend Engineer",
    location: "上海",
    salary: "30k-45k",
    sector: "AI",
    region: "CN",
    source: "Greenhouse 官方招聘板",
    sourceKind: "posting",
    sourceUrl: "https://acme.example.com/jobs/1",
    matchScore: 88,
    jdHighlights: ["React 19", "TypeScript"],
    missingGaps: ["WebGL"],
    stage: overrides.stage ?? "saved",
    notes: "",
    savedAt: overrides.savedAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    sortOrder: overrides.sortOrder,
    packageReady: overrides.packageReady ?? true,
    aestheticDna: {
      companyName: overrides.company ?? "Acme AI",
      companyUrl: "https://acme.example.com",
      primaryColor: "#0b57d0",
      secondaryColor: "#1f2937",
      surfaceTint: "#f8fafc",
      fontVibe: "editorial",
      brandTone: "clean",
      visualKeywords: ["minimal"],
      layoutPhilosophy: "grid",
      capturedFromWebsite: false,
    },
    tailoredResume: {
      html: "<html><body>Resume</body></html>",
      markdown: "# Resume\n- Built apps",
      adaptationNotes: ["Highlighted React"],
    },
    outreach: {
      bossGreeting: "Hello",
      coldEmailSubject: "Frontend Role",
      coldEmailBody: "Hi team",
      applyChannel: "https://acme.example.com/jobs/1",
      applySteps: ["Submit resume"],
      greetingSteps: ["Send intro"],
    },
  };
}

function createSampleStore(): ClientOfferHuntDatabase {
  return {
    profile: {
      name: "林清",
      contact: "linqing@example.com（公开可访问）",
      education: "复旦大学 · 计算机科学",
      targetRoles: ["前端开发工程师"],
      skills: ["TypeScript", "React", "Next.js"],
      experiences: [
        {
          id: "exp-1",
          company: "星云科技",
          role: "前端实习生",
          projectName: "实时协作编辑器",
          period: "2025.06 - 2025.09",
          situation: "多人编辑延迟高",
          task: "优化渲染管线",
          action: ["拆分状态岛并引入 memo"],
          result: "输入延迟降低 60%",
          gaps: ["补充压测数据"],
        },
      ],
      links: [
        { label: "https://github.com/linqing/offer-demo", url: "https://github.com/linqing/offer-demo", reachable: true },
        { label: "个人主页", url: "linqing.dev", reachable: true },
      ],
      facts: ["熟悉前端性能优化"],
      preferences: ["精简一页"],
      completeness: 78,
      missingSlots: [],
      updatedAt: 1_700_000_000_000,
    },
    materials: [
      {
        id: "mat-1",
        filename: "resume.pdf",
        format: "pdf",
        kind: "resume",
        sizeBytes: 1024,
        uploadedAt: 1_700_000_000_000,
        enabled: true,
        summary: "主简历",
      },
      {
        id: "mat-2",
        filename: "draft.txt",
        format: "text",
        kind: "notes",
        sizeBytes: 256,
        uploadedAt: 1_700_000_000_000,
        enabled: false,
        summary: "草稿",
      },
    ],
    dialog: [
      {
        id: "msg-1",
        role: "assistant",
        content: "你的项目经历很扎实。",
        createdAt: 1_700_000_000_000,
      },
    ],
    generatedResumes: [
      {
        id: "res-1",
        targetRole: "前端开发工程师",
        markdown: "# 林清\n\n## 经历\n- 性能优化",
        html: "<html><body>v1</body></html>",
        createdAt: 1_700_000_000_000,
      },
      {
        id: "res-2",
        targetRole: "全栈工程师",
        markdown: "# 林清\n\n## 经历\n- 全栈交付",
        html: "<html><body>v2</body></html>",
        createdAt: 1_700_003_600_000,
      },
    ],
    offers: [
      createSampleOffer({ id: "o-1", company: "Beta", stage: "saved", sortOrder: 1, packageReady: false }),
      createSampleOffer({ id: "o-2", company: "Alpha", stage: "saved", sortOrder: 0, packageReady: false }),
      createSampleOffer({ id: "o-3", company: "Gamma", stage: "interview", updatedAt: 1_700_005_000_000, packageReady: true }),
    ],
    updatedAt: 1_700_000_000_000,
  };
}

describe("State island memoization & derived data helpers", () => {
  it("wraps all three view roots and header/timer leaf islands in React.memo", () => {
    for (const [name, comp] of [
      ["ProfileMentorView", ProfileMentorView],
      ["ResumeBuilderView", ResumeBuilderView],
      ["OfferHuntWorkspace", OfferHuntWorkspace],
      ["BrandCharmButton", BrandCharmButton],
      ["DesktopNavBar", DesktopNavBar],
      ["ElapsedTimer", ElapsedTimer],
    ] as const) {
      assert.equal(
        (comp as unknown as { $$typeof?: symbol }).$$typeof,
        REACT_MEMO_TYPE,
        `${name} should be wrapped in React.memo`,
      );
    }
  });

  it("formats link chips, contact text, sorted offers, and history timestamps accurately", () => {
    assert.equal(cleanContactText("linqing@example.com（公开可访问）", false), "linqing@example.com");

    const ghChip = formatLinkChip({
      label: "https://github.com/linqing/offer-demo/tree/main",
      url: "https://github.com/linqing/offer-demo/tree/main",
      reachable: true,
    });
    assert.equal(ghChip.label, "github.com/linqing/offer-demo");
    assert.equal(ghChip.href, "https://github.com/linqing/offer-demo/tree/main");

    const siteChip = formatLinkChip({ label: "个人主页", url: "linqing.dev", reachable: true });
    assert.equal(siteChip.label, "个人主页");
    assert.equal(siteChip.href, "https://linqing.dev");

    const sorted = sortOffersByOrderAndTime([
      createSampleOffer({ id: "b", sortOrder: 2 }),
      createSampleOffer({ id: "a", sortOrder: 0 }),
      createSampleOffer({ id: "new-unranked", updatedAt: 1_700_009_000_000 }),
    ]);
    assert.deepEqual(
      sorted.map((o) => o.id),
      ["new-unranked", "a", "b"],
    );

    const ts = 1_700_000_000_000;
    assert.equal(formatHistoryTime(ts), HISTORY_TIME_FORMATTER.format(ts));
  });

  it("renders header islands and all three view roots cleanly with populated store data", () => {
    const store = createSampleStore();
    const noop = () => {};
    const asyncNoop = async () => {};

    const headerHtml = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(BrandCharmButton),
        React.createElement(DesktopNavBar, {
          activeView: "mentor",
          offerCount: store.offers.length,
          onNavigate: noop,
        }),
      ),
    );
    assert.match(headerHtml, /Offer/);
    assert.match(headerHtml, /aria-label="求职工作台"/);
    assert.match(headerHtml, />3</);

    const mentorHtml = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ProfileMentorView, {
          store,
          onStoreUpdated: noop,
          onGoToBuilder: noop,
        }),
      ),
    );
    assert.match(mentorHtml, /github\.com\/linqing\/offer-demo/);
    assert.match(mentorHtml, /aria-label="和 AI 对话补全档案"/);

    const builderHtml = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(
          MotionPreferenceProvider,
          null,
          React.createElement(ResumeBuilderView, {
            store,
            onStoreUpdated: noop,
            onGoToProfile: noop,
          }),
        ),
      ),
    );
    assert.match(builderHtml, /已生成版本/);
    assert.match(builderHtml, /前端开发工程师/);
    assert.match(builderHtml, /全栈工程师/);

    const radarHtml = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(OfferHuntWorkspace, {
          active: true,
          store,
          onStoreUpdated: noop,
          userTier: "pro",
          onOpenAccountModal: noop,
          onUpdateOffer: asyncNoop,
          onDeleteOffer: asyncNoop,
        }),
      ),
    );
    assert.match(radarHtml, /2 家待定制 · Ultra 可一键并发/);
    assert.match(radarHtml, /aria-label="搜索岗位"/);
    assert.ok(radarHtml.indexOf("Alpha") < radarHtml.indexOf("Beta"), "Alpha (sortOrder 0) should precede Beta (sortOrder 1)");
  });
});
