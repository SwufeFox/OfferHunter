import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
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
  OfferCard,
  OfferHuntWorkspace,
  OfferSearchBar,
  ORDERED_STAGE_OPTIONS,
  extractOfferEmail,
  sortOffersByOrderAndTime,
  type OfferCardProps,
} from "../components/OfferHuntWorkspace.tsx";
import { ElapsedTimer } from "../components/ui/ElapsedTimer.tsx";
import { LiveAnnouncerProvider } from "../components/ui/LiveAnnouncer.tsx";
import { MotionPreferenceProvider } from "../components/app/MotionPreferenceProvider.tsx";
import type {
  ClientOfferHuntDatabase,
  ClientOfferRecord,
} from "../lib/storage/db.ts";

const REACT_MEMO_TYPE = Symbol.for("react.memo");

function createSampleOffer(overrides: Partial<ClientOfferRecord> = {}): ClientOfferRecord {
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
    tier: "A",
    jdHighlights: ["React 19", "TypeScript"],
    missingGaps: ["WebGL"],
    stage: overrides.stage ?? "saved",
    notes: "",
    savedAt: overrides.savedAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    huntQuery: "前端开发工程师",
    sortOrder: overrides.sortOrder,
    packageReady: overrides.packageReady ?? true,
    detailLoaded: true,
    aestheticDna: {
      vibe: "clean editorial",
      primaryColor: "#0b57d0",
      secondaryColor: "#1f2937",
      backgroundColor: "#f8fafc",
      inkColor: "#0f172a",
      fontStyle: "sans",
      fontDetected: "Inter",
      copyTone: "clean",
      visualSignals: ["minimal"],
      inspectedUrl: "https://acme.example.com",
      liveInspected: false,
    },
    tailoredResume: {
      html: "<html><body>Resume</body></html>",
      markdown: "# Resume\n- Built apps",
      adaptationNotes: ["Highlighted React"],
      highlight: "React 19 架构与性能优化经验高度契合",
      oneLineIntro: "专注高性能前端工程与 AI 应用交付",
      projects: [],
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
      facts: [
        {
          id: "fact-1",
          question: "最擅长的工程方向？",
          answer: "熟悉前端性能优化",
          addedAt: 1_700_000_000_000,
        },
      ],
      preferences: ["精简一页"],
      completeness: 78,
      missingSlots: [],
      updatedAt: 1_700_000_000_000,
    },
    materials: [
      {
        id: "mat-1",
        name: "resume.pdf",
        format: "pdf",
        sizeBytes: 1024,
        extractedTextLength: 512,
        hasImage: false,
        addedAt: 1_700_000_000_000,
        enabled: true,
      },
      {
        id: "mat-2",
        name: "draft.txt",
        format: "txt",
        sizeBytes: 256,
        extractedTextLength: 128,
        hasImage: false,
        addedAt: 1_700_000_000_000,
        enabled: false,
      },
    ],
    dialog: [
      {
        id: "msg-1",
        role: "mentor",
        content: "你的项目经历很扎实。",
        timestamp: 1_700_000_000_000,
      },
    ],
    generatedResumes: [
      {
        id: "res-1",
        targetRole: "前端开发工程师",
        style: "offerhunter",
        highlight: "渲染管线优化 60%",
        markdown: "# 林清\n\n## 经历\n- 性能优化",
        html: "<html><body>v1</body></html>",
        createdAt: 1_700_000_000_000,
        detailLoaded: true,
      },
      {
        id: "res-2",
        targetRole: "全栈工程师",
        style: "minimal",
        highlight: "端到端全栈交付",
        markdown: "# 林清\n\n## 经历\n- 全栈交付",
        html: "<html><body>v2</body></html>",
        createdAt: 1_700_003_600_000,
        detailLoaded: true,
      },
    ],
    offers: [
      createSampleOffer({ id: "o-1", company: "Beta", stage: "saved", sortOrder: 1, packageReady: false }),
      createSampleOffer({ id: "o-2", company: "Alpha", stage: "saved", sortOrder: 0, packageReady: false }),
      createSampleOffer({ id: "o-3", company: "Gamma", stage: "interview", updatedAt: 1_700_005_000_000, packageReady: true }),
    ],
    latestPlaybook: null,
    counts: {
      offers: 3,
      generatedResumes: 2,
    },
  };
}

describe("State island memoization & derived data helpers", () => {
  it("wraps all three view roots and header/timer leaf islands in React.memo", () => {
    for (const [name, comp] of [
      ["ProfileMentorView", ProfileMentorView],
      ["ResumeBuilderView", ResumeBuilderView],
      ["OfferHuntWorkspace", OfferHuntWorkspace],
      ["OfferSearchBar", OfferSearchBar],
      ["OfferCard", OfferCard],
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

interface ReactInternalsWithDispatcher {
  H: Record<string, unknown> | null;
}

function getReactInternals(): ReactInternalsWithDispatcher {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: ReactInternalsWithDispatcher;
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals, "Expected React 19 client internals dispatcher");
  return internals;
}

function shallowPropsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

function createComponentHarness<P>(
  component: React.ComponentType<P>,
): {
  render(props: P): React.ReactNode;
  setStateAt(stateIndex: number, updater: unknown): void;
  getStateAt<T>(stateIndex: number): T;
} {
  const renderFn = (
    (component as unknown as { $$typeof?: symbol; type?: (props: P) => React.ReactNode })
      .$$typeof === REACT_MEMO_TYPE
      ? (component as unknown as { type: (props: P) => React.ReactNode }).type
      : (component as (props: P) => React.ReactNode)
  );
  const hooks: unknown[] = [];
  const stateSlotIndices: number[] = [];
  let hookCursor = 0;
  let idCounter = 0;

  function depsEqual(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
    if (!prev || !next || prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return false;
    }
    return true;
  }

  const dispatcher = {
    useState<T>(initial: T | (() => T)) {
      const idx = hookCursor++;
      if (idx >= hooks.length) {
        const value = typeof initial === "function" ? (initial as () => T)() : initial;
        const setter = (next: T | ((prev: T) => T)) => {
          const entry = hooks[idx] as { value: T };
          entry.value = typeof next === "function" ? (next as (prev: T) => T)(entry.value) : next;
        };
        hooks[idx] = { value, setter };
        stateSlotIndices.push(idx);
      }
      const slot = hooks[idx] as { value: T; setter: (next: T | ((prev: T) => T)) => void };
      return [slot.value, slot.setter] as const;
    },
    useReducer<S, A>(reducer: (s: S, a: A) => S, initialArg: S, init?: (arg: S) => S) {
      const idx = hookCursor++;
      if (idx >= hooks.length) {
        const value = init ? init(initialArg) : initialArg;
        const dispatch = (action: A) => {
          const entry = hooks[idx] as { value: S };
          entry.value = reducer(entry.value, action);
        };
        hooks[idx] = { value, dispatch };
      }
      const slot = hooks[idx] as { value: S; dispatch: (action: A) => void };
      return [slot.value, slot.dispatch] as const;
    },
    useRef<T>(initial: T) {
      const idx = hookCursor++;
      if (idx >= hooks.length) {
        hooks[idx] = { current: initial };
      }
      return hooks[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const idx = hookCursor++;
      const prev = hooks[idx] as { value: T; deps?: readonly unknown[] } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        const value = factory();
        hooks[idx] = { value, deps };
        return value;
      }
      return prev.value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const idx = hookCursor++;
      const prev = hooks[idx] as { fn: T; deps?: readonly unknown[] } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        hooks[idx] = { fn, deps };
        return fn;
      }
      return prev.fn;
    },
    useEffect(_effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = hookCursor++;
      hooks[idx] = { deps };
    },
    useLayoutEffect(_effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = hookCursor++;
      hooks[idx] = { deps };
    },
    useId() {
      const idx = hookCursor++;
      if (idx >= hooks.length) {
        hooks[idx] = `:test-id-${++idCounter}:`;
      }
      return hooks[idx] as string;
    },
    useContext<T>(ctx: { _currentValue: T }) {
      return ctx._currentValue;
    },
    useTransition() {
      return [false, (fn: () => void) => fn()] as const;
    },
    useDeferredValue<T>(v: T) {
      return v;
    },
    useSyncExternalStore<T>(_sub: unknown, getSnapshot: () => T) {
      return getSnapshot();
    },
  };

  return {
    render(props: P) {
      const internals = getReactInternals();
      const prevDispatcher = internals.H;
      hookCursor = 0;
      internals.H = dispatcher;
      try {
        return renderFn(props);
      } finally {
        internals.H = prevDispatcher;
      }
    },
    setStateAt(stateIndex: number, updater: unknown) {
      const hookIdx = stateSlotIndices[stateIndex];
      assert.notEqual(hookIdx, undefined, `No useState slot at index ${stateIndex}`);
      const slot = hooks[hookIdx] as { setter: (next: unknown) => void };
      slot.setter(updater);
    },
    getStateAt<T>(stateIndex: number): T {
      const hookIdx = stateSlotIndices[stateIndex];
      assert.notEqual(hookIdx, undefined, `No useState slot at index ${stateIndex}`);
      return (hooks[hookIdx] as { value: T }).value;
    },
  };
}

function collectElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement) => boolean,
  out: React.ReactElement[] = [],
): React.ReactElement[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (React.isValidElement(node)) {
    if (predicate(node)) out.push(node);
    const props = node.props as { children?: React.ReactNode } | null;
    if (props?.children) collectElements(props.children, predicate, out);
  }
  return out;
}

function createStoreWithOfferCount(count: number): ClientOfferHuntDatabase {
  const base = createSampleStore();
  const stages = ["offer", "interview", "applied", "greeted", "saved"] as const;
  const offers: ClientOfferRecord[] = Array.from({ length: count }, (_, idx) =>
    createSampleOffer({
      id: `offer-${idx + 1}`,
      company: `Company ${idx + 1}`,
      role: `Engineer ${idx + 1}`,
      stage: stages[idx % stages.length],
      sortOrder: idx,
      packageReady: idx % 2 === 0,
      updatedAt: 1_700_000_000_000 + idx * 1000,
    }),
  );
  // Ensure offer-1 has a contact email for boss/email tab checks
  offers[0] = {
    ...offers[0],
    jdHighlights: ["Contact recruiting@company1.example.com for fast track"],
  };
  return {
    ...base,
    offers,
    counts: { offers: offers.length, generatedResumes: base.generatedResumes.length },
  };
}

describe("OfferCard memoization, ref stability, and workspace scaling", () => {
  it("skips OfferCard rerenders and causes zero offerControlRefs mutations across 30 SSE ticks for 20, 50, and 100 offers", () => {
    const noop = () => {};
    const asyncNoop = async () => {};

    for (const offerCount of [20, 50, 100]) {
      const store = createStoreWithOfferCount(offerCount);
      const workspaceProps = {
        active: true,
        store,
        onStoreUpdated: noop,
        userTier: "pro" as const,
        onOpenAccountModal: noop,
        onUpdateOffer: asyncNoop,
        onDeleteOffer: asyncNoop,
      };
      const workspace = createComponentHarness(OfferHuntWorkspace);
      const initialTree = workspace.render(workspaceProps);

      const initialCardElements = collectElements(
        initialTree,
        (el) => el.type === OfferCard,
      );
      assert.equal(initialCardElements.length, offerCount);

      // Mount an OfferCard harness per offer and track simulated offerControlRefs mutations
      const cardHarnesses = new Map<
        string,
        {
          harness: ReturnType<typeof createComponentHarness<OfferCardProps>>;
          lastProps: OfferCardProps;
          lastRefs: Record<string, ((el: unknown) => void) | undefined>;
          rerenderCount: number;
        }
      >();
      let refDetachCount = 0;
      let refAttachCount = 0;

      function extractCardControlRefs(cardTree: React.ReactNode) {
        const refs: Record<string, ((el: unknown) => void) | undefined> = {};
        const els = collectElements(
          cardTree,
          (el) => Boolean((el.props as { ref?: unknown } | null)?.ref),
        );
        els.forEach((el, i) => {
          const props = el.props as {
            ref?: (el: unknown) => void;
            "aria-label"?: string;
            "aria-pressed"?: boolean;
          };
          const label = props["aria-label"] ?? `card-${i}`;
          refs[label] = props.ref;
        });
        return refs;
      }

      for (const el of initialCardElements) {
        const props = el.props as OfferCardProps;
        const harness = createComponentHarness(OfferCard);
        const cardTree = harness.render(props);
        const refs = extractCardControlRefs(cardTree);
        assert.equal(
          Object.keys(refs).length,
          4,
          "Each OfferCard should attach exactly 4 control refs (card, stage, up, down)",
        );
        cardHarnesses.set(props.offer.id, {
          harness,
          lastProps: props,
          lastRefs: refs,
          rerenderCount: 0,
        });
      }

      // OfferHuntWorkspace useState slots:
      // 0: running, 1: tailoringIds, 2: tailorProgress, 3: tailorStartedAtById, 4: traceSteps,
      // 5: error, 6: selectedOfferId, 7: mobileDetailOpen, 8: draggingOfferId,
      // 9: dragOverOfferId, 10: dragOverStage, 11: reorderAnnouncement, 12: detailTab, 13: copiedKey
      for (let tick = 1; tick <= 30; tick += 1) {
        // Simulate SSE hunt traceSteps tick
        workspace.setStateAt(4, (prev: unknown[]) => [
          ...prev,
          { badge: "抓岗", label: `Tick ${tick}`, detail: `query-${tick}` },
        ]);
        // Simulate SSE tailorProgress tick
        workspace.setStateAt(2, (prev: Record<string, string>) => ({
          ...prev,
          "offer-1": `Step ${tick}`,
        }));
        // Also alternate detailTab and copiedKey on ticks
        workspace.setStateAt(12, tick % 3 === 0 ? "email" : tick % 3 === 1 ? "boss" : "resume");
        workspace.setStateAt(13, tick % 2 === 0 ? `boss-offer-1` : null);

        const nextTree = workspace.render(workspaceProps);
        const nextCardElements = collectElements(
          nextTree,
          (el) => el.type === OfferCard,
        );
        assert.equal(nextCardElements.length, offerCount);

        for (const el of nextCardElements) {
          const nextProps = el.props as OfferCardProps;
          const entry = cardHarnesses.get(nextProps.offer.id)!;
          if (!shallowPropsEqual(
            entry.lastProps as unknown as Record<string, unknown>,
            nextProps as unknown as Record<string, unknown>,
          )) {
            entry.rerenderCount += 1;
            const nextCardTree = entry.harness.render(nextProps);
            const nextRefs = extractCardControlRefs(nextCardTree);
            for (const key of Object.keys(nextRefs)) {
              if (entry.lastRefs[key] !== nextRefs[key]) {
                refDetachCount += 1;
                refAttachCount += 1;
              }
            }
            entry.lastRefs = nextRefs;
            entry.lastProps = nextProps;
          }
        }
      }

      const totalUnchangedCardRerenders = Array.from(cardHarnesses.values()).reduce(
        (sum, entry) => sum + entry.rerenderCount,
        0,
      );
      assert.equal(
        totalUnchangedCardRerenders,
        0,
        `Expected 0 OfferCard rerenders across 30 SSE ticks for ${offerCount} offers`,
      );
      assert.equal(
        refDetachCount,
        0,
        `Expected 0 offerControlRefs detach mutations across 30 SSE ticks for ${offerCount} offers`,
      );
      assert.equal(
        refAttachCount,
        0,
        `Expected 0 offerControlRefs attach mutations across 30 SSE ticks for ${offerCount} offers`,
      );

      // Even when a single OfferCard DOES re-render (e.g. active flips true -> false),
      // its 4 per-card useCallback ref functions must remain identical (0 detach/attach mutations)
      const firstEntry = cardHarnesses.get("offer-1")!;
      const toggledProps: OfferCardProps = {
        ...firstEntry.lastProps,
        active: !firstEntry.lastProps.active,
      };
      const rerenderedCardTree = firstEntry.harness.render(toggledProps);
      const rerenderedRefs = extractCardControlRefs(rerenderedCardTree);
      for (const [key, prevRefFn] of Object.entries(firstEntry.lastRefs)) {
        assert.equal(
          rerenderedRefs[key],
          prevRefFn,
          `Control ref "${key}" must retain identical function identity across OfferCard rerenders`,
        );
      }
    }
  });

  it("keeps OfferSearchBar onSubmit function identity stable when store.offers updates", () => {
    const noop = () => {};
    const asyncNoop = async () => {};
    const storeV1 = createStoreWithOfferCount(5);
    const workspace = createComponentHarness(OfferHuntWorkspace);

    const tree1 = workspace.render({
      active: true,
      store: storeV1,
      onStoreUpdated: noop,
      userTier: "pro",
      onOpenAccountModal: noop,
      onUpdateOffer: asyncNoop,
      onDeleteOffer: asyncNoop,
    });
    const searchBar1 = collectElements(tree1, (el) => el.type === OfferSearchBar)[0];
    assert.ok(searchBar1, "Expected OfferSearchBar element in workspace tree");
    const onSubmit1 = (searchBar1.props as { onSubmit: unknown }).onSubmit;

    // Mutate store.offers (add a new offer and reorder)
    const storeV2: ClientOfferHuntDatabase = {
      ...storeV1,
      offers: [
        createSampleOffer({ id: "offer-new", company: "New Co", stage: "saved" }),
        ...storeV1.offers,
      ],
      counts: {
        offers: storeV1.offers.length + 1,
        generatedResumes: storeV1.generatedResumes.length,
      },
    };
    const tree2 = workspace.render({
      active: true,
      store: storeV2,
      onStoreUpdated: noop,
      userTier: "pro",
      onOpenAccountModal: noop,
      onUpdateOffer: asyncNoop,
      onDeleteOffer: asyncNoop,
    });
    const searchBar2 = collectElements(tree2, (el) => el.type === OfferSearchBar)[0];
    assert.ok(searchBar2, "Expected OfferSearchBar element after store.offers update");
    const onSubmit2 = (searchBar2.props as { onSubmit: unknown }).onSubmit;

    assert.equal(
      onSubmit2,
      onSubmit1,
      "OfferSearchBar onSubmit must keep the same function identity when store.offers changes",
    );
  });

  it("renders stage <option> items from precomputed ORDERED_STAGE_OPTIONS with zero STAGES.find() calls", () => {
    assert.deepEqual(
      ORDERED_STAGE_OPTIONS.map((s) => s.id),
      ["offer", "interview", "applied", "greeted", "saved"],
    );

    const noop = () => {};
    const offer = createSampleOffer({ id: "o-stage", company: "StageCo", stage: "applied" });
    const html = renderToStaticMarkup(
      React.createElement(OfferCard, {
        offer,
        active: false,
        isDragging: false,
        isDragOver: false,
        isTailoring: false,
        isFirst: true,
        isLast: true,
        prevOfferId: null,
        nextAfterOfferId: null,
        onRegisterControlRef: noop,
        onSelect: noop,
        onDragStart: noop,
        onDragOver: noop,
        onDrop: noop,
        onDragEnd: noop,
        onStageChange: noop,
        onMoveUp: noop,
        onMoveDown: noop,
      }),
    );

    const optionMatches = Array.from(
      html.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g),
      (m) => ({ id: m[1], label: m[2] }),
    );
    assert.deepEqual(
      optionMatches,
      ORDERED_STAGE_OPTIONS.map((s) => ({ id: s.id, label: s.label })),
    );

    const source = readFileSync(
      path.join(process.cwd(), "src/components/OfferHuntWorkspace.tsx"),
      "utf8",
    );
    const offerCardBlock = source.match(
      /export const OfferCard = memo\([\s\S]*?\n\}\);/,
    );
    assert.ok(offerCardBlock, "Expected exported memoized OfferCard definition");
    assert.doesNotMatch(
      offerCardBlock[0],
      /STAGES\.find\(/,
      "OfferCard must not call STAGES.find() during render",
    );
  });

  it("memoizes selectedOfferEmail once per selectedOffer across boss and email tabs", () => {
    const offerWithEmail = createSampleOffer({
      id: "email-offer",
      company: "MailCo",
      stage: "saved",
    });
    offerWithEmail.jdHighlights = ["Send CV to talent@mailco.example.com"];
    assert.equal(extractOfferEmail(offerWithEmail), "talent@mailco.example.com");

    const source = readFileSync(
      path.join(process.cwd(), "src/components/OfferHuntWorkspace.tsx"),
      "utf8",
    );
    const workspaceBody = source.slice(source.indexOf("export const OfferHuntWorkspace"));
    const extractCalls = workspaceBody.match(/extractOfferEmail\(/g) ?? [];
    assert.equal(
      extractCalls.length,
      1,
      "OfferHuntWorkspace should invoke extractOfferEmail only once inside useMemo",
    );
    assert.match(
      workspaceBody,
      /const selectedOfferEmail = useMemo\(\s*\(\) => \(selectedOffer \? extractOfferEmail\(selectedOffer\) : null\),\s*\[selectedOffer\],\s*\);/,
    );

    const store = createStoreWithOfferCount(2);
    const noop = () => {};
    const asyncNoop = async () => {};
    const workspace = createComponentHarness(OfferHuntWorkspace);
    const workspaceProps = {
      active: true,
      store,
      onStoreUpdated: noop,
      userTier: "pro" as const,
      onOpenAccountModal: noop,
      onUpdateOffer: asyncNoop,
      onDeleteOffer: asyncNoop,
    };

    // Initial render + switch to boss tab and email tab without changing selectedOffer
    const tree = workspace.render(workspaceProps);
    const mailtoLinks = collectElements(
      tree,
      (el) =>
        el.type === "a" &&
        typeof (el.props as { href?: unknown }).href === "string" &&
        ((el.props as { href: string }).href).startsWith("mailto:"),
    );
    assert.equal(mailtoLinks.length, 2, "Expected both boss and email tabs to render mailto links");
    for (const link of mailtoLinks) {
      assert.match(
        (link.props as { href: string }).href,
        /^mailto:recruiting(?:@|%40)company1\.example\.com\?/,
      );
    }
    const emailTabLinkText = JSON.stringify((mailtoLinks[1].props as { children?: unknown }).children);
    assert.match(emailTabLinkText, /发给 recruiting@company1\.example\.com/);
  });
});

