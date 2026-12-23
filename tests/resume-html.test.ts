import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildResumeDocumentHtml,
  detectDocumentLanguage,
} from "@/lib/resume-html";
import {
  renderOfferHunterHtml,
  type RenderResumeInput,
} from "@/lib/templates/offerhunter-renderer";

const SAMPLE_AVATAR = `data:image/jpeg;base64,${Buffer.from("fake-avatar-bytes-1234567890").toString("base64")}`;

const ENGLISH_MARKDOWN = `# Alex Chen
- Senior Frontend Engineer focused on web performance and design systems
- alex@example.com | San Francisco, CA | [GitHub](https://github.com/alexchen)

## Experience & Projects
### Acme Cloud · Staff Frontend Engineer (2022 - Present)
#### Realtime Analytics Workspace
- **Architecture**: Rebuilt the dashboard query engine with React 19, TypeScript, and Web Workers.
- **Impact**: Cut p95 interaction latency by 58% across 120K weekly active users.
`;

const CHINESE_MARKDOWN = `# 张明
- 亮点：资深前端架构师，专注性能优化与工程化体系建设
- 联系：zhangming@example.com | 上海
- 链接：[GitHub](https://github.com/zhangming/offerhunter-demo)

## 核心经历
### 星辰科技 · 前端技术负责人 (2022 - 至今)
#### 低代码可视化搭建平台
- **背景**：面向企业内部 30+ 业务线的页面搭建与发布系统。
- **结果**：将页面首屏加载耗时降低 45%，研发交付效率提升 2.3 倍。
`;

const MIXED_TECHNICAL_ZH_MARKDOWN = `# 李华
- 亮点：全栈工程师，精通 TypeScript / React / Next.js / Node.js / PostgreSQL / Redis / Kubernetes / Docker / GraphQL / Cloudflare Workers
- 链接：[GitHub](https://github.com/lihua/nextjs-cloudflare-workers-template)

## 核心经历
### 云端互动 · Senior Full-Stack Engineer (2021 - 2025)
#### Edge SSR & Observability Pipeline
- **行动**：基于 Next.js App Router、OpenTelemetry、Prometheus 与 Grafana 构建全链路监控平台。
- **结果**：将核心 API p99 延迟从 420ms 优化至 110ms，节省年度云资源成本 35%。
`;

function extractHeadingLevels(html: string): number[] {
  return Array.from(html.matchAll(/<h([1-6])\b/gi), (match) => Number(match[1]));
}

function assertContiguousHeadingHierarchy(html: string): void {
  const levels = extractHeadingLevels(html);
  assert.ok(levels.length > 0, "Expected at least one heading in resume HTML");
  assert.equal(levels[0], 1, `Expected first heading to be <h1>, got <h${levels[0]}>`);
  for (let i = 1; i < levels.length; i += 1) {
    const prev = levels[i - 1]!;
    const curr = levels[i]!;
    assert.ok(
      curr <= prev + 1,
      `Heading level skipped from <h${prev}> to <h${curr}> in sequence [${levels.join(", ")}]`,
    );
  }
}

describe("detectDocumentLanguage", () => {
  it("returns 'en' for English resumes", () => {
    assert.equal(detectDocumentLanguage(ENGLISH_MARKDOWN), "en");
  });

  it("returns 'zh-CN' for Chinese resumes", () => {
    assert.equal(detectDocumentLanguage(CHINESE_MARKDOWN), "zh-CN");
  });

  it("returns 'zh-CN' for Chinese technical resumes with many English framework names and URLs", () => {
    assert.equal(detectDocumentLanguage(MIXED_TECHNICAL_ZH_MARKDOWN), "zh-CN");
  });

  it("returns 'en' for English resumes containing a Chinese name or city", () => {
    const englishWithChineseName = `# 张三 (Sam Zhang)
- Staff Software Engineer · Beijing (北京)
## Experience
### Senior Backend Engineer · Global Systems Inc. (2021 - Present)
- Designed distributed event pipelines in Go, Kafka, and ClickHouse handling 10B events per day.
- Reduced p99 query latency by 52% and saved $450K annually in cloud compute costs.`;
    assert.equal(detectDocumentLanguage(englishWithChineseName), "en");
  });

  it("defaults to 'zh-CN' for empty or non-letter text", () => {
    assert.equal(detectDocumentLanguage(""), "zh-CN");
    assert.equal(detectDocumentLanguage("2024 - 2026 | 99.99%"), "zh-CN");
  });

  it("honors explicit lang override parameter", () => {
    assert.equal(detectDocumentLanguage(CHINESE_MARKDOWN, "en"), "en");
    assert.equal(detectDocumentLanguage(ENGLISH_MARKDOWN, "zh-CN"), "zh-CN");
  });
});

describe("buildResumeDocumentHtml", () => {
  it("emits lang='en', localized fallback title, and localized avatar alt for English Markdown", () => {
    const html = buildResumeDocumentHtml(ENGLISH_MARKDOWN, {
      avatarUrl: SAMPLE_AVATAR,
    });
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<title>OfferHunt Tailored Resume<\/title>/);
    assert.match(html, /alt="Alex Chen"/);
    assertContiguousHeadingHierarchy(html);
    assert.match(html, /<ul class="exp-bullets">[\s\S]*?<li class="bullet-row"/);
    assert.equal(html.includes('class="bullet"'), false);

    const unnamedEnglish = buildResumeDocumentHtml(
      "## Experience\n- Built high-throughput TypeScript microservices for global payments.",
      { avatarUrl: SAMPLE_AVATAR },
    );
    assert.match(unnamedEnglish, /<html lang="en">/);
    assert.match(unnamedEnglish, /alt="Avatar"/);
  });

  it("emits lang='zh-CN', Chinese fallback title, and Chinese avatar alt for Chinese and mixed technical Markdown", () => {
    const zhHtml = buildResumeDocumentHtml(CHINESE_MARKDOWN);
    assert.match(zhHtml, /<html lang="zh-CN">/);
    assert.match(zhHtml, /<title>OfferHunt 定制简历<\/title>/);
    assertContiguousHeadingHierarchy(zhHtml);
    assert.match(zhHtml, /<ul class="exp-bullets">[\s\S]*?<li class="bullet-row"/);

    const mixedHtml = buildResumeDocumentHtml(MIXED_TECHNICAL_ZH_MARKDOWN);
    assert.match(mixedHtml, /<html lang="zh-CN">/);

    const unnamedChinese = buildResumeDocumentHtml("## 核心经历\n- 主导前端性能优化项目，首屏提升 40%。", {
      avatarUrl: SAMPLE_AVATAR,
    });
    assert.match(unnamedChinese, /<html lang="zh-CN">/);
    assert.match(unnamedChinese, /alt="头像"/);
  });

  it("respects explicit lang override", () => {
    const html = buildResumeDocumentHtml(CHINESE_MARKDOWN, { lang: "en" });
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<title>OfferHunt Tailored Resume<\/title>/);
  });
});

describe("renderOfferHunterHtml", () => {
  const englishInput: RenderResumeInput = {
    header: {
      name: "Alex Chen",
      contact: "alex@example.com",
      education: "B.S. Computer Science, UC Berkeley",
      targetRole: "Staff Frontend Engineer",
      highlight: "Built resilient web platforms and design systems for 10M+ users",
      oneLineIntro: "Frontend architect specializing in React, TypeScript, and accessibility",
      links: [{ label: "GitHub", url: "https://github.com/alexchen" }],
      avatarUrl: SAMPLE_AVATAR,
    },
    projects: [
      {
        title: "Design System Accessibility Overhaul",
        contextLine: "Acme Corp · 2023 - 2025",
        situation: "Legacy UI primitives lacked WCAG 2.2 AA compliance across 40+ enterprise flows.",
        task: "Led the component library migration and automated accessibility testing strategy.",
        action: [
          "Rebuilt navigation, modal, and form primitives with semantic landmarks and keyboard support.",
          "Integrated axe-core checks into CI pipelines across 12 frontend repositories.",
        ],
        result: "Eliminated 100% of critical accessibility violations and reduced regression rate by 90%.",
      },
    ],
  };

  const chineseMixedInput: RenderResumeInput = {
    header: {
      name: "张明",
      contact: "zhangming@example.com",
      education: "复旦大学 · 计算机科学与技术",
      targetRole: "高级前端工程师",
      highlight: "深耕 React / TypeScript / Next.js 架构与性能优化",
      oneLineIntro: "专注于高可用 Web 应用与前端工程化建设",
      links: [{ label: "GitHub", url: "https://github.com/zhangming" }],
    },
    projects: [
      {
        title: "Cloudflare Workers 边缘渲染平台",
        contextLine: "星辰科技 · 2022 - 2025",
        situation: "原有 SSR 架构在高峰期存在冷启动抖动与跨区域延迟偏高的问题。",
        task: "主导边缘渲染网关与增量静态缓存方案的设计与落地。",
        action: [
          "使用 TypeScript 和 Next.js App Router 重构核心页面渲染链路。",
          "引入自动化性能回归监控与 Bundle 体积门禁。",
        ],
        result: "全球平均 TTFB 降低 62%，核心转化率提升 14%。",
      },
    ],
  };

  it("emits lang='en', localized labels, contiguous h1/h2/h3 headings, and semantic lists for English resumes", () => {
    const html = renderOfferHunterHtml(englishInput);
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<h2 class="section-title">Experience &amp; Projects<\/h2>/);
    assert.match(html, /<h3 class="project-title">Design System Accessibility Overhaul<\/h3>/);
    assert.equal(html.includes("<h4"), false, "Should not skip h3 by emitting h4");
    assert.match(html, /<strong>Result<\/strong>/);
    assert.match(html, /h1,h2,h3,h4,\.project-title/);
    assert.match(html, /<ul class="star">[\s\S]*?<ul class="star-action">[\s\S]*?<li>/);
    assertContiguousHeadingHierarchy(html);
  });

  it("emits lang='zh-CN', Chinese labels, contiguous h1/h2/h3 headings, and semantic lists for Chinese technical resumes", () => {
    const html = renderOfferHunterHtml(chineseMixedInput);
    assert.match(html, /<html lang="zh-CN">/);
    assert.match(html, /<h2 class="section-title">项目与经历<\/h2>/);
    assert.match(html, /<h3 class="project-title">Cloudflare Workers 边缘渲染平台<\/h3>/);
    assert.equal(html.includes("<h4"), false, "Should not skip h3 by emitting h4");
    assert.match(html, /<strong>结果<\/strong>/);
    assertContiguousHeadingHierarchy(html);
  });

  it("respects explicit lang override", () => {
    const html = renderOfferHunterHtml({ ...chineseMixedInput, lang: "en" });
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<strong>Result<\/strong>/);
  });
});
