import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createLiveAnnouncerController,
  createStageAnnouncer,
  LiveAnnouncerProvider,
  POLITE_COALESCE_MS,
  type AnnouncerScheduler,
} from "../components/ui/LiveAnnouncer.tsx";
import {
  isOverlayInertnessExempt,
  syncOverlayInertnessForRoot,
} from "../components/ui/AccessibleDialog.tsx";
import {
  DesigningOverlay,
  GeneratingResumeCanvas,
  M3WavyProgress,
} from "../components/app/ResumeBuilderView.tsx";
import {
  STEP_STATUS_LABELS,
  StepStatusIndicator,
  type StepStatus,
} from "../components/ui/StepStatusIndicator.tsx";
import { AgentTracePanel } from "../components/AgentTracePanel.tsx";
import { AgentStageTimeline } from "../components/ui/AgentStageTimeline.tsx";
import {
  formatHuntCompletionAnnouncement,
  HUNT_STOPPED_ANNOUNCEMENT,
} from "../components/OfferHuntWorkspace.tsx";
import { createAbortableStreamsManager } from "../lib/client/use-abortable-streams.ts";

function createFakeScheduler() {
  let nextId = 1;
  const timeouts = new Map<number, { fn: () => void; ms: number }>();
  const rafs = new Map<number, () => void>();

  const scheduler: AnnouncerScheduler = {
    setTimeout(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      timeouts.delete(id as unknown as number);
    },
    requestAnimationFrame(fn) {
      const id = nextId++;
      rafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
  };

  return {
    scheduler,
    flushTimeouts() {
      const entries = Array.from(timeouts.entries());
      timeouts.clear();
      for (const [, entry] of entries) {
        entry.fn();
      }
    },
    flushAnimationFrames() {
      const entries = Array.from(rafs.entries());
      rafs.clear();
      for (const [, fn] of entries) {
        fn();
      }
    },
    pendingTimeoutCount() {
      return timeouts.size;
    },
    pendingRafCount() {
      return rafs.size;
    },
  };
}

describe("LiveAnnouncerProvider & createLiveAnnouncerController", () => {
  it("renders persistent sr-only polite and assertive live regions at page load", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement("main", null, "内容"),
      ),
    );

    assert.match(html, /<div[^>]*data-live-announcer-root=""/);
    assert.match(
      html,
      /role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*data-live-announcer="polite"[^>]*class="sr-only"/,
    );
    assert.match(
      html,
      /role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"[^>]*data-live-announcer="assertive"[^>]*class="sr-only"/,
    );
  });

  it("re-triggers DOM updates on repeated identical polite announcements via clear-then-rAF", () => {
    const fake = createFakeScheduler();
    const updates: Array<{ politeness: string; text: string }> = [];
    const controller = createLiveAnnouncerController(
      (politeness, text) => updates.push({ politeness, text }),
      { scheduler: fake.scheduler },
    );

    controller.announce("已复制打招呼语", "polite");
    assert.equal(fake.pendingTimeoutCount(), 1);
    fake.flushTimeouts();
    assert.deepEqual(updates, [{ politeness: "polite", text: "" }]);
    fake.flushAnimationFrames();
    assert.deepEqual(updates, [
      { politeness: "polite", text: "" },
      { politeness: "polite", text: "已复制打招呼语" },
    ]);

    // Repeat identical message: must clear to "" then re-inject on next animation frame
    controller.announce("已复制打招呼语", "polite");
    fake.flushTimeouts();
    assert.deepEqual(updates.at(-1), { politeness: "polite", text: "" });
    fake.flushAnimationFrames();
    assert.deepEqual(updates.at(-1), { politeness: "polite", text: "已复制打招呼语" });
    assert.equal(updates.length, 4);

    controller.dispose();
  });

  it("coalesces rapid polite bursts within 250ms so only the latest milestone is spoken", () => {
    const fake = createFakeScheduler();
    const updates: Array<{ politeness: string; text: string }> = [];
    const controller = createLiveAnnouncerController(
      (politeness, text) => updates.push({ politeness, text }),
      { coalesceMs: POLITE_COALESCE_MS, scheduler: fake.scheduler },
    );

    controller.announce("正在扫描岗位", "polite");
    controller.announce("正在匹配要求", "polite");
    controller.announce("正在生成定制简历", "polite");

    assert.equal(fake.pendingTimeoutCount(), 1);
    fake.flushTimeouts();
    fake.flushAnimationFrames();

    assert.deepEqual(updates, [
      { politeness: "polite", text: "" },
      { politeness: "polite", text: "正在生成定制简历" },
    ]);

    controller.dispose();
  });

  it("flushes assertive announcements immediately and re-triggers identical alerts", () => {
    const fake = createFakeScheduler();
    const updates: Array<{ politeness: string; text: string }> = [];
    const controller = createLiveAnnouncerController(
      (politeness, text) => updates.push({ politeness, text }),
      { scheduler: fake.scheduler },
    );

    controller.announce("上传失败，请重试", "assertive");
    assert.equal(fake.pendingTimeoutCount(), 0);
    assert.deepEqual(updates, [{ politeness: "assertive", text: "" }]);
    fake.flushAnimationFrames();
    assert.deepEqual(updates, [
      { politeness: "assertive", text: "" },
      { politeness: "assertive", text: "上传失败，请重试" },
    ]);

    controller.announce("上传失败，请重试", "assertive");
    fake.flushAnimationFrames();
    assert.deepEqual(updates, [
      { politeness: "assertive", text: "" },
      { politeness: "assertive", text: "上传失败，请重试" },
      { politeness: "assertive", text: "" },
      { politeness: "assertive", text: "上传失败，请重试" },
    ]);

    controller.dispose();
  });

  it("ignores blank messages and cleans up pending timers on dispose", () => {
    const fake = createFakeScheduler();
    const updates: Array<{ politeness: string; text: string }> = [];
    const controller = createLiveAnnouncerController(
      (politeness, text) => updates.push({ politeness, text }),
      { scheduler: fake.scheduler },
    );

    controller.announce("   ", "polite");
    assert.equal(fake.pendingTimeoutCount(), 0);
    assert.equal(updates.length, 0);

    controller.announce("准备中", "polite");
    controller.dispose();
    assert.equal(fake.pendingTimeoutCount(), 0);
    assert.equal(fake.pendingRafCount(), 0);
  });
});

describe("StepStatusIndicator", () => {
  const statuses: StepStatus[] = ["pending", "running", "done", "error"];

  it("renders localized Chinese sr-only status labels and marks decorative icons aria-hidden", () => {
    for (const status of statuses) {
      const html = renderToStaticMarkup(
        React.createElement(StepStatusIndicator, { status }),
      );
      assert.match(html, new RegExp(`<span class="sr-only">${STEP_STATUS_LABELS[status]}</span>`));
      assert.match(html, /aria-hidden="true"/);
    }
  });

  it("renders visible text labels when showLabel is true", () => {
    const html = renderToStaticMarkup(
      React.createElement(StepStatusIndicator, { status: "done", showLabel: true }),
    );
    assert.doesNotMatch(html, /class="sr-only"/);
    assert.match(html, /已完成/);
    assert.match(html, /aria-hidden="true"/);
  });

  it("supports compact variant for AgentStageTimeline", () => {
    for (const status of statuses) {
      const html = renderToStaticMarkup(
        React.createElement(StepStatusIndicator, { status, variant: "compact" }),
      );
      assert.match(html, new RegExp(`<span class="sr-only">${STEP_STATUS_LABELS[status]}</span>`));
      if (status !== "pending") {
        assert.match(html, /aria-hidden="true"/);
      }
    }
  });
});

describe("AgentTracePanel & AgentStageTimeline accessibility", () => {
  it("AgentTracePanel exposes role=log, aria-live=polite, aria-relevant=additions, and StepStatusIndicator text states", () => {
    const html = renderToStaticMarkup(
      React.createElement(AgentTracePanel, {
        running: true,
        summary: null,
        steps: [
          { id: "1", timestamp: 1, status: "done", label: "解析素材" },
          { id: "2", timestamp: 2, status: "running", label: "匹配岗位" },
          { id: "3", timestamp: 3, status: "error", label: "抓取超时" },
        ],
      }),
    );

    assert.match(html, /<ol[^>]*role="log"[^>]*aria-live="polite"[^>]*aria-relevant="additions"/);
    assert.match(html, /<span class="sr-only">已完成<\/span>/);
    assert.match(html, /<span class="sr-only">进行中<\/span>/);
    assert.match(html, /<span class="sr-only">出错<\/span>/);
  });

  it("AgentStageTimeline does not place role=status on the outer card containing elapsedSec or stop button, and exposes text state for every stage", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(AgentStageTimeline, {
          elapsedSec: 12,
          onStop: () => {},
          stages: [
            { id: "s1", role: "资料分析", title: "分析档案", status: "done" },
            { id: "s2", role: "岗位检索", title: "检索中", status: "running", detail: "正在检索岗位" },
            { id: "s3", role: "定制生成", title: "等待生成", status: "pending" },
          ],
        }),
      ),
    );

    // Only the root LiveAnnouncerProvider polite region should have role="status"
    const statusMatches = html.match(/role="status"/g) ?? [];
    assert.equal(statusMatches.length, 1);
    assert.match(html, /12s/);
    assert.match(html, /停止/);
    assert.match(html, /<span class="sr-only">已完成<\/span>/);
    assert.match(html, /<span class="sr-only">进行中<\/span>/);
    assert.match(html, /<span class="sr-only">待开始<\/span>/);
  });
});

describe("AccessibleDialog overlay inertness exemption", () => {
  class FakeElement {
    tagName: string;
    inert = false;
    private attrs = new Map<string, string>();

    constructor(tagName: string, attrs?: Record<string, string>) {
      this.tagName = tagName.toUpperCase();
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          this.attrs.set(k, v);
        }
      }
    }

    hasAttribute(name: string) {
      return this.attrs.has(name);
    }

    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }

    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }

    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
  }

  it("exempts data-live-announcer-root, data-live-announcer, and ignored tags while inerting background siblings", () => {
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;

    const appWrapper = new FakeElement("div", { id: "app-root" });
    const liveRoot = new FakeElement("div", { "data-live-announcer-root": "" });
    const directLive = new FakeElement("div", { "data-live-announcer": "polite" });
    const routeAnnouncer = new FakeElement("next-route-announcer");
    const dialogRoot = new FakeElement("div", { "data-accessible-dialog-root": "" });

    assert.equal(isOverlayInertnessExempt(liveRoot), true);
    assert.equal(isOverlayInertnessExempt(directLive), true);
    assert.equal(isOverlayInertnessExempt(routeAnnouncer), true);
    assert.equal(isOverlayInertnessExempt(appWrapper), false);

    try {
      (globalThis as unknown as { HTMLElement: typeof FakeElement }).HTMLElement = FakeElement;
      (globalThis as unknown as { document: { body: { children: FakeElement[] } } }).document = {
        body: {
          children: [appWrapper, liveRoot, directLive, routeAnnouncer, dialogRoot],
        },
      };

      // Opening dialog: background appWrapper becomes inert + aria-hidden, live announcer stays active
      syncOverlayInertnessForRoot(dialogRoot as unknown as HTMLElement);

      assert.equal(appWrapper.inert, true);
      assert.equal(appWrapper.getAttribute("inert"), "");
      assert.equal(appWrapper.getAttribute("aria-hidden"), "true");

      assert.equal(liveRoot.inert, false);
      assert.equal(liveRoot.getAttribute("inert"), null);
      assert.equal(liveRoot.getAttribute("aria-hidden"), null);

      assert.equal(directLive.inert, false);
      assert.equal(directLive.getAttribute("inert"), null);
      assert.equal(directLive.getAttribute("aria-hidden"), null);

      assert.equal(dialogRoot.inert, false);
      assert.equal(dialogRoot.getAttribute("aria-hidden"), null);

      // Closing dialog restores appWrapper cleanly
      syncOverlayInertnessForRoot(null);

      assert.equal(appWrapper.inert, false);
      assert.equal(appWrapper.getAttribute("inert"), null);
      assert.equal(appWrapper.getAttribute("aria-hidden"), null);
    } finally {
      (globalThis as unknown as { document: typeof prevDocument }).document = prevDocument;
      (globalThis as unknown as { HTMLElement: typeof prevHTMLElement }).HTMLElement = prevHTMLElement;
    }
  });
});

describe("createStageAnnouncer duplicate stage suppression", () => {
  it("suppresses repeated announcements for the same stage key and announces distinct transitions", () => {
    const messages: string[] = [];
    const stageAnnouncer = createStageAnnouncer((msg) => messages.push(msg));

    // Simulate per-second ticks within stage 0
    assert.equal(stageAnnouncer.announceStage("0:筛选经历", "筛选经历：挑选与目标岗位最相关的项目…"), true);
    assert.equal(stageAnnouncer.announceStage("0:筛选经历", "筛选经历：挑选与目标岗位最相关的项目…"), false);
    assert.equal(stageAnnouncer.announceStage("0:筛选经历", "筛选经历：挑选与目标岗位最相关的项目…"), false);

    // Transition to stage 1
    assert.equal(stageAnnouncer.announceStage("1:拆解 STAR", "拆解 STAR：厘清个人职责与工程取舍…"), true);
    assert.equal(stageAnnouncer.announceStage("1:拆解 STAR", "拆解 STAR：厘清个人职责与工程取舍…"), false);

    // Blank message ignored
    assert.equal(stageAnnouncer.announceStage("2:空", "   "), false);

    assert.deepEqual(messages, [
      "筛选经历：挑选与目标岗位最相关的项目…",
      "拆解 STAR：厘清个人职责与工程取舍…",
    ]);

    // Reset allows announcing same key in a subsequent run
    stageAnnouncer.reset();
    assert.equal(stageAnnouncer.announceStage("0:筛选经历", "筛选经历：挑选与目标岗位最相关的项目…"), true);
    assert.equal(messages.length, 3);
  });
});

describe("ResumeBuilderView progress bar accessible labels", () => {
  it("M3WavyProgress exposes role=progressbar with the provided aria-label", () => {
    const html = renderToStaticMarkup(
      React.createElement(M3WavyProgress, {
        progress: 42,
        color: "#2563eb",
        label: "自定义进度",
      }),
    );

    assert.match(html, /role="progressbar"[^>]*aria-label="自定义进度"/);
  });

  it("GeneratingResumeCanvas renders progressbar with aria-label='简历生成进度'", () => {
    const html = renderToStaticMarkup(
      React.createElement(GeneratingResumeCanvas, {
        targetRole: "前端工程师",
        elapsedSec: 4,
        theme: "offerhunter",
        experienceTitles: ["核心项目 A"],
      }),
    );

    assert.match(html, /role="progressbar"[^>]*aria-label="简历生成进度"/);
  });

  it("DesigningOverlay renders progressbar with aria-label='简历视觉定制进度'", () => {
    const html = renderToStaticMarkup(
      React.createElement(DesigningOverlay, {
        elapsedSec: 3,
        prompt: "极简科技蓝",
        aiStages: ["分析版式结构", "优化排版留白"],
      }),
    );

    assert.match(html, /role="progressbar"[^>]*aria-label="简历视觉定制进度"/);
    assert.doesNotMatch(html, /aria-label="简历生成进度"/);
  });
});

describe("OfferHuntWorkspace hunt live announcements", () => {
  it("formats non-zero hunt completion messages with the discovered count", () => {
    const message = formatHuntCompletionAnnouncement(5);
    assert.match(message, /5/);
    assert.match(message, /岗位搜索已完成/);
    assert.notEqual(message, formatHuntCompletionAnnouncement(0));
  });

  it("formats zero-result and non-positive hunt completion messages consistently", () => {
    const zeroMessage = formatHuntCompletionAnnouncement(0);
    assert.match(zeroMessage, /未找到匹配岗位/);
    assert.equal(formatHuntCompletionAnnouncement(-2), zeroMessage);
    assert.equal(formatHuntCompletionAnnouncement(Number.NaN), zeroMessage);
  });

  it("announces hunt stop only when an active 'hunt' stream controller exists", () => {
    const streams = createAbortableStreamsManager();
    const announcements: string[] = [];

    const stopHunt = () => {
      const hadActiveController = streams.has("hunt");
      streams.abort("hunt");
      if (hadActiveController) {
        announcements.push(HUNT_STOPPED_ANNOUNCEMENT);
      }
    };

    // Inactive stream: stopping must not emit an announcement
    stopHunt();
    assert.deepEqual(announcements, []);

    // Active stream: stopping aborts controller and emits stop announcement once
    const controller = streams.start("hunt");
    assert.equal(controller.signal.aborted, false);
    stopHunt();
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(announcements, [HUNT_STOPPED_ANNOUNCEMENT]);

    // Subsequent stop after abort: no duplicate announcement
    stopHunt();
    assert.deepEqual(announcements, [HUNT_STOPPED_ANNOUNCEMENT]);
  });

  it("coalesces final SSE trace and hunt completion announcement within POLITE_COALESCE_MS", () => {
    const fake = createFakeScheduler();
    const updates: Array<{ politeness: string; text: string }> = [];
    const controller = createLiveAnnouncerController(
      (politeness, text) => updates.push({ politeness, text }),
      { coalesceMs: POLITE_COALESCE_MS, scheduler: fake.scheduler },
    );

    const completionMessage = formatHuntCompletionAnnouncement(3);

    // /api/hunt emits a final '完成' trace immediately before the 'result' event
    controller.announce("已发现 3 个机会，点选公司逐家生成", "polite");
    controller.announce(completionMessage, "polite");

    assert.equal(fake.pendingTimeoutCount(), 1);
    fake.flushTimeouts();
    fake.flushAnimationFrames();

    assert.deepEqual(updates, [
      { politeness: "polite", text: "" },
      { politeness: "polite", text: completionMessage },
    ]);

    // Consecutive hunt returning the same count still clears and re-announces
    controller.announce(completionMessage, "polite");
    fake.flushTimeouts();
    fake.flushAnimationFrames();

    assert.deepEqual(updates, [
      { politeness: "polite", text: "" },
      { politeness: "polite", text: completionMessage },
      { politeness: "polite", text: "" },
      { politeness: "polite", text: completionMessage },
    ]);

    controller.dispose();
  });
});
