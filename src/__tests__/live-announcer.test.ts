import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createLiveAnnouncerController,
  LiveAnnouncerProvider,
  POLITE_COALESCE_MS,
  type AnnouncerScheduler,
} from "../components/ui/LiveAnnouncer.tsx";
import {
  STEP_STATUS_LABELS,
  StepStatusIndicator,
  type StepStatus,
} from "../components/ui/StepStatusIndicator.tsx";
import { AgentTracePanel } from "../components/AgentTracePanel.tsx";
import { AgentStageTimeline } from "../components/ui/AgentStageTimeline.tsx";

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
