"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { AnimatePresence, motion } from "framer-motion";
import { FeedbackAndPrivacyBar } from "@/components/app/FeedbackAndPrivacyBar";
import { ProfileMentorView, type MentorExternalTopic } from "@/components/app/ProfileMentorView";
import { TierBadgeButton, type AccountSnapshot } from "@/components/app/TierBadgeButton";
import { applyMaterialDynamicSeed } from "@/components/material/MaterialProvider";
import { BriefcaseIcon, ProfileBookIcon, ResumeDocIcon } from "@/components/ui/DynamicNavIcons";
import { GeminiSpark } from "@/components/ui/GeminiSpark";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import type {
  BootstrapStoreSlice,
  ClientOfferHuntDatabase,
  OffersStoreSlice,
  ResumesStoreSlice,
} from "@/lib/storage/db";
import { applyStoreMutation, type StoreMutationResult, type StoreUpdater } from "@/lib/store-mutations";
import { trackEvent } from "@/lib/telemetry/client";

function ViewLoadingFallback({ label }: { label: string }) {
  return (
    <div role="status" className="flex min-h-[40dvh] items-center justify-center py-12">
      <md-circular-progress indeterminate four-color aria-label={label} />
    </div>
  );
}

const loadResumeBuilderView = () =>
  import("@/components/app/ResumeBuilderView").then((m) => m.ResumeBuilderView);

const loadOfferHuntWorkspace = () =>
  import("@/components/OfferHuntWorkspace").then((m) => m.OfferHuntWorkspace);

const ResumeBuilderView = dynamic(loadResumeBuilderView, {
  loading: () => <ViewLoadingFallback label="正在加载简历工作台" />,
});

const OfferHuntWorkspace = dynamic(loadOfferHuntWorkspace, {
  loading: () => <ViewLoadingFallback label="正在加载投递工作台" />,
});

const AccountTierModal = dynamic(
  () => import("@/components/app/AccountTierModal").then((m) => m.AccountTierModal),
  { loading: () => null },
);

const InviteGateModal = dynamic(
  () => import("@/components/app/InviteGateModal").then((m) => m.InviteGateModal),
  {
    loading: () => (
      <main role="status" className="flex h-dvh items-center justify-center">
        <md-circular-progress indeterminate four-color aria-label="正在加载访问验证" />
      </main>
    ),
  },
);

const views = [
  { id: "mentor", label: "建档", Icon: ProfileBookIcon },
  { id: "builder", label: "简历", Icon: ResumeDocIcon },
  { id: "radar", label: "投递", Icon: BriefcaseIcon },
] as const;

type AppView = (typeof views)[number]["id"];

const VIEW_HEADINGS: Record<AppView, string> = {
  mentor: "建档 — 个人档案与 AI 简历点评",
  builder: "简历 — AI 简历生成与精修",
  radar: "投递 — 全网猎 Offer 与投递看板",
};

const LUCKY_CHARMS = [
  "Offer +1 ✨",
  "简历直通二面 🚀",
  "HR 秒回你 🎯",
  "面试官频频点头 💡",
  "薪资超预期 🎉",
  "算法题秒出最优解 ⚡",
  "系统设计正中下怀 🧠",
  "一投就约面 📬",
  "免笔试直通终面 🪪",
  "SP Offer 正在路上 🏆",
  "手握三家随便挑 🃏",
  "总监面聊成老朋友 ☕",
  "今日投递已读必回 💌",
  "八股刚好全背过 📖",
  "反问环节直接封神 🎤",
  "内推直达业务老大 🔑",
  "冷邮件意外收获回复 ✉️",
  "代码 Review 零槽点 ✅",
  "谈薪稳稳多加 20% 💰",
  "心仪团队正好扩招 🌱",
  "简历 6 秒一眼锁定 👁️",
  "转正名额提前锁定 🔒",
  "PR 刚好在面试前合入 🔀",
  "拒绝泡池子，当晚出结果 ⏱️",
  "技术面聊到超时不舍得挂 📞",
  "今日宜投递，忌内耗 🧭",
  "上上签：双选皆大欢喜 🏮",
  "隐藏签：Dream Company 向你招手 🌟",
] as const;

export default function OfferHuntApp() {
  const [view, setView] = useState<AppView>("mentor");
  const [mountedViews, setMountedViews] = useState<Record<AppView, boolean>>({
    mentor: true,
    builder: false,
    radar: false,
  });
  const [hoveredView, setHoveredView] = useState<AppView | null>(null);
  const [isShortViewport, setIsShortViewport] = useState(false);
  const [luckyCharm, setLuckyCharm] = useState<{ id: number; text: string } | null>(null);
  const [sparkSpin, setSparkSpin] = useState(0);
  const announcePolite = useAnnounce("polite");
  const charmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [store, setStore] = useState<ClientOfferHuntDatabase | null>(null);
  type ScopeStatus = "idle" | "loading" | "loaded" | "error";
  type LazyScope = "resumes" | "offers";
  const [scopeStatus, setScopeStatus] = useState<{
    bootstrap: ScopeStatus;
    resumes: ScopeStatus;
    offers: ScopeStatus;
  }>({
    bootstrap: "idle",
    resumes: "idle",
    offers: "idle",
  });
  const scopeStatusRef = useRef(scopeStatus);
  scopeStatusRef.current = scopeStatus;
  const inFlightScopesRef = useRef<Partial<Record<LazyScope, Promise<void>>>>({});
  const updateStoreState: StoreUpdater = useCallback((next) => {
    setStore((current) => {
      if (typeof next === "function") return current ? next(current) : current;
      return next;
    });
  }, []);
  const [loadFailed, setLoadFailed] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const workspaceEnteredRef = useRef(false);
  const [websiteCaptureSupported, setWebsiteCaptureSupported] = useState(true);
  const [accountSnapshot, setAccountSnapshot] = useState<AccountSnapshot | null>(null);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalMounted, setAccountModalMounted] = useState(false);
  const [showNewTierTag, setShowNewTierTag] = useState(false);
  const [mentorTopic, setMentorTopic] = useState<MentorExternalTopic | null>(null);
  const [builderResumeId, setBuilderResumeId] = useState<string | null>(null);
  const [workspaceResetSignal, setWorkspaceResetSignal] = useState(0);
  const [focusOfferRequest, setFocusOfferRequest] = useState<{
    id: string;
    autoRetailor?: boolean;
    ts: number;
  } | null>(null);

  const bootstrap = useCallback(async () => {
    setLoadFailed(false);
    setScopeStatus({ bootstrap: "loading", resumes: "idle", offers: "idle" });
    inFlightScopesRef.current = {};
    try {
      // Parallelize auth, scoped bootstrap store, and account fetch to cut initial load from 3 RTTs to 1 RTT
      const [authRes, storeRes, acctRes] = await Promise.all([
        fetch("/api/auth"),
        fetch("/api/store?scope=bootstrap"),
        fetch("/api/account").catch(() => null),
      ]);

      if (authRes.ok) {
        const authData = (await authRes.json()) as {
          gateEnabled?: boolean;
          authenticated?: boolean;
          features?: { websiteCapture?: boolean };
        };
        if (typeof authData.features?.websiteCapture === "boolean") {
          setWebsiteCaptureSupported(authData.features.websiteCapture);
        }
        if (authData.gateEnabled && !authData.authenticated) {
          setAuthRequired(true);
          return;
        }
      }
      setAuthRequired(false);

      if (storeRes.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!storeRes.ok) throw new Error();
      const slice = (await storeRes.json()) as BootstrapStoreSlice;
      setStore({
        profile: slice.profile,
        materials: slice.materials,
        dialog: slice.dialog,
        generatedResumes: [],
        offers: [],
        latestPlaybook: null,
        counts: slice.counts,
      });
      setScopeStatus({ bootstrap: "loaded", resumes: "idle", offers: "idle" });
      let acctData: AccountSnapshot | null = null;
      if (acctRes?.ok) {
        acctData = (await acctRes.json()) as AccountSnapshot;
        setAccountSnapshot(acctData);
      }
      if (typeof window !== "undefined") {
        const url = new URL(window.location.href);
        const refParam = (url.searchParams.get("ref") ?? "").trim();
        const chParam = (url.searchParams.get("ch") ?? url.searchParams.get("utm_source") ?? "").trim();
        try {
          if (refParam) window.sessionStorage.setItem("oh_pending_ref", refParam);
          if (chParam) window.sessionStorage.setItem("oh_pending_ch", chParam);
        } catch {
          // ignore
        }
        if (refParam || chParam) {
          url.searchParams.delete("ref");
          url.searchParams.delete("ch");
          window.history.replaceState({}, "", url.pathname + url.search + url.hash);
        }
        const storedRef = (() => {
          try {
            return window.sessionStorage.getItem("oh_pending_ref") ?? "";
          } catch {
            return "";
          }
        })();
        const storedCh = (() => {
          try {
            return window.sessionStorage.getItem("oh_pending_ch") ?? "";
          } catch {
            return "";
          }
        })();
        const effectiveRef = refParam || storedRef;
        const effectiveCh = chParam || storedCh;
        // Keep oh_pending_ref in sessionStorage until the invitee registers or signs in
        if (effectiveRef && acctData?.account) {
          void fetch("/api/account", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "claim_referral",
              refCode: effectiveRef,
              channel: effectiveCh || undefined,
            }),
          })
            .then((claimRes) => {
              if (claimRes.ok || claimRes.status === 403) {
                try {
                  window.sessionStorage.removeItem("oh_pending_ref");
                  window.sessionStorage.removeItem("oh_pending_ch");
                } catch {
                  // ignore
                }
              }
            })
            .catch(() => {
              // preserve pending ref for next retry
            });
        }
      }
      trackEvent("app_loaded");
    } catch {
      setScopeStatus((prev) => ({ ...prev, bootstrap: "error" }));
      setLoadFailed(true);
    }
  }, []);

  const ensureScopeLoaded = useCallback(async (scope: LazyScope, selectedId?: string) => {
    const currentStatus = scopeStatusRef.current[scope];
    if (currentStatus === "loaded") return;
    const existing = inFlightScopesRef.current[scope];
    if (existing) return existing;

    setScopeStatus((prev) => ({ ...prev, [scope]: "loading" }));
    const query = selectedId
      ? `/api/store?scope=${scope}&selectedId=${encodeURIComponent(selectedId)}`
      : `/api/store?scope=${scope}`;

    let task!: Promise<void>;
    task = (async () => {
      try {
        const res = await fetch(query);
        if (res.status === 401) {
          setAuthRequired(true);
          return;
        }
        if (!res.ok) throw new Error(`Failed to load scope ${scope}`);
        if (scope === "resumes") {
          const data = (await res.json()) as ResumesStoreSlice;
          setStore((current) =>
            current
              ? {
                  ...current,
                  generatedResumes: data.generatedResumes,
                  counts: data.counts ?? {
                    offers: current.counts?.offers ?? current.offers.length,
                    generatedResumes: data.generatedResumes.length,
                  },
                }
              : current,
          );
        } else {
          const data = (await res.json()) as OffersStoreSlice;
          setStore((current) =>
            current
              ? {
                  ...current,
                  offers: data.offers,
                  latestPlaybook: data.latestPlaybook ?? null,
                  counts: data.counts ?? {
                    offers: data.offers.length,
                    generatedResumes:
                      current.counts?.generatedResumes ?? current.generatedResumes.length,
                  },
                }
              : current,
          );
        }
        setScopeStatus((prev) => ({ ...prev, [scope]: "loaded" }));
      } catch {
        setScopeStatus((prev) => ({ ...prev, [scope]: "error" }));
      } finally {
        if (inFlightScopesRef.current[scope] === task) {
          delete inFlightScopesRef.current[scope];
        }
      }
    })();

    inFlightScopesRef.current[scope] = task;
    return task;
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-height: 520px)");
    const sync = () => setIsShortViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (!store || authRequired || workspaceEnteredRef.current) return;
    workspaceEnteredRef.current = true;
    const isWebView =
      typeof window !== "undefined" &&
      (window.location.search.includes("_wv=") ||
        /MicroMessenger|QQ\/|Weibo|DingTalk|wv\)/i.test(navigator.userAgent));
    const isEmptyProfile =
      !store.profile.name &&
      store.profile.experiences.length === 0 &&
      store.materials.length === 0;
    trackEvent("workspace_entered", {
      view,
      isEmptyProfile,
      dialogCount: store.dialog.length,
      materialsCount: store.materials.length,
      isWebView,
    });
  }, [store, authRequired, view]);

  async function mutateStore(payload: Record<string, unknown>) {
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      setAuthRequired(true);
      return;
    }
    if (!res.ok) return;
    const result = (await res.json()) as StoreMutationResult;
    setStore((current) => (current ? applyStoreMutation(current, result) : current));
  }

  async function handleResetAllData() {
    setWorkspaceResetSignal((n) => n + 1);
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reset_all" }),
    });
    if (res.ok) {
      setStore((await res.json()) as ClientOfferHuntDatabase);
      inFlightScopesRef.current = {};
      setScopeStatus({ bootstrap: "loaded", resumes: "loaded", offers: "loaded" });
      applyMaterialDynamicSeed();
      setView("mentor");
    }
  }

  const handleWorkspaceReload = useCallback(async () => {
    setWorkspaceResetSignal((n) => n + 1);
    await bootstrap();
  }, [bootstrap]);

  function navigate(next: AppView, opts?: { selectedResumeId?: string; selectedOfferId?: string }) {
    if (view === "radar") applyMaterialDynamicSeed();
    if (next !== view) {
      trackEvent("view_changed", { from: view, to: next });
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "instant" });
      }
    }
    if (next === "builder") {
      void loadResumeBuilderView();
      void ensureScopeLoaded("resumes", opts?.selectedResumeId ?? builderResumeId ?? undefined);
    } else if (next === "radar") {
      void loadOfferHuntWorkspace();
      void ensureScopeLoaded("offers", opts?.selectedOfferId ?? focusOfferRequest?.id ?? undefined);
    }
    setMountedViews((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
    setView(next);
  }

  async function openAccountModal(source = "header") {
    setShowNewTierTag(false);
    trackEvent("tier_modal_opened", { source, tier: accountSnapshot?.tier ?? "pro" });
    setAccountModalMounted(true);
    setAccountModalOpen(true);
    const res = await fetch("/api/account");
    if (res.ok) setAccountSnapshot((await res.json()) as AccountSnapshot);
  }

  if (authRequired) {
    return (
      <InviteGateModal
        onUnlocked={() => {
          setAuthRequired(false);
          void bootstrap();
        }}
      />
    );
  }

  if (!store) {
    return (
      <main id="main-content" tabIndex={-1} className="flex min-h-dvh flex-wrap items-center justify-center gap-3 px-4 py-8 text-sm">
        <h1 className="sr-only">OfferHunt 求职工作台</h1>
        <div role="status" aria-live="polite" className="flex flex-wrap items-center justify-center gap-3">
          {loadFailed ? (
            <>
              档案加载失败。
              <md-outlined-button onClick={() => void bootstrap()}>重新加载</md-outlined-button>
            </>
          ) : (
            <md-circular-progress indeterminate four-color aria-label="正在读取档案" />
          )}
        </div>
      </main>
    );
  }

  const offerCount = store.counts?.offers ?? store.offers.length;

  return (
    <div className="short-vh-shell fixed inset-0 flex flex-col overflow-hidden bg-[var(--md-sys-color-surface)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-50 focus:rounded-full focus:bg-[var(--md-sys-color-primary)] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-[var(--md-sys-color-on-primary)] focus:shadow-md"
      >
        跳转到主内容
      </a>
        <header className="short-vh-chrome shrink-0 [scrollbar-gutter:stable]">
          <div className="short-vh-header-inner mx-auto flex h-14 max-w-7xl items-center justify-between gap-1.5 px-2.5 sm:h-16 sm:gap-3 sm:px-6">
            <div className="relative flex min-w-0 items-center">
              <button
                type="button"
                onClick={() => {
                  setSparkSpin((n) => n + 180);
                  const pool = LUCKY_CHARMS.filter((c) => c !== luckyCharm?.text);
                  const text = pool[Math.floor(Math.random() * pool.length)] ?? LUCKY_CHARMS[0];
                  const id = Date.now();
                  setLuckyCharm({ id, text });
                  announcePolite(`抽中求职好运签：${text}`);
                  if (charmTimerRef.current) clearTimeout(charmTimerRef.current);
                  charmTimerRef.current = setTimeout(() => {
                    setLuckyCharm(null);
                  }, 1800);
                }}
                title="点一下抽求职好运签"
                className="compact-target group -ml-1 flex items-center gap-1.5 rounded-xl px-1 py-1 transition-colors hover:bg-zinc-900/[0.04] sm:-ml-1.5 sm:gap-2 sm:px-1.5"
              >
                <motion.span
                  animate={{ rotate: sparkSpin }}
                  whileHover={{ scale: 1.06 }}
                  whileTap={{ scale: 0.94 }}
                  transition={{ type: "spring", stiffness: 420, damping: 24 }}
                  className="inline-flex shrink-0 rounded-[9px] shadow-[0_2px_8px_rgba(9,9,11,0.16)]"
                >
                  <GeminiSpark className="size-6 sm:size-[30px]" />
                </motion.span>
                <span className="flex items-baseline gap-1.5" translate="no">
                  <span className="text-[15px] tracking-[-0.04em] text-zinc-950 sm:text-[18px]">
                    <span className="font-bold">Offer</span>
                    <span className="font-medium text-zinc-600">Hunt</span>
                  </span>
                  <span className="hidden rounded-[5px] border border-zinc-200/90 bg-zinc-50 px-1.5 py-[1px] text-[9px] font-semibold tracking-[0.12em] text-zinc-500 uppercase sm:inline-block">
                    BETA
                  </span>
                </span>
              </button>
              <AnimatePresence mode="popLayout">
                {luckyCharm && (
                  <motion.span
                    key={luckyCharm.id}
                    initial={{ opacity: 0, y: 6, scale: 0.92 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -8, scale: 0.92 }}
                    transition={{ type: "spring", stiffness: 460, damping: 28 }}
                    className="pointer-events-none absolute left-full top-1/2 ml-2 hidden -translate-y-1/2 whitespace-nowrap rounded-full bg-[var(--md-sys-color-primary-container)] px-2.5 py-0.5 text-xs font-medium text-[var(--md-sys-color-on-primary-container)] shadow-xs sm:inline-block"
                  >
                    {luckyCharm.text}
                  </motion.span>
                )}
              </AnimatePresence>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
              <nav aria-label="求职工作台" className="hidden gap-1 sm:flex">
                {views.map((item) => {
                  const isActive = view === item.id;
                  const isHovered = hoveredView === item.id;
                  const Icon = item.Icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => navigate(item.id)}
                      onMouseEnter={() => setHoveredView(item.id)}
                      onMouseLeave={() => setHoveredView((cur) => (cur === item.id ? null : cur))}
                      className={`relative flex h-9 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium transition-colors sm:h-10 sm:gap-2 sm:px-5 sm:text-sm ${
                        isActive
                          ? "text-[var(--md-sys-color-on-primary-container)]"
                          : "text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container)]/70"
                      }`}
                    >
                      {isActive && (
                        <motion.span
                          layoutId="offerhunt-nav-pill"
                          transition={{ type: "spring", stiffness: 420, damping: 32 }}
                          className="absolute inset-0 rounded-full bg-[var(--md-sys-color-primary-container)]"
                        />
                      )}
                      <span className="relative z-10 flex items-center gap-2">
                        <Icon active={isActive} hovered={isHovered} className="hidden size-[18px] sm:inline-block" />
                        {item.label}
                        {item.id === "radar" && offerCount > 0 && (
                          <span className="hidden text-xs tabular-nums sm:inline">{offerCount}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </nav>
              <TierBadgeButton
                snapshot={accountSnapshot}
                showNewTag={showNewTierTag}
                onClick={() => void openAccountModal("header")}
              />
            </div>
          </div>
        </header>
        <main id="main-content" tabIndex={-1} className="short-vh-main relative min-h-0 flex-1 overflow-hidden">
          <h1 className="sr-only">{VIEW_HEADINGS[view]}</h1>
          {(() => {
            const activeIndex = views.findIndex((v) => v.id === view);
            const tabMotion = (idx: number) => {
              const isCurrent = idx === activeIndex;
              const offsetX = isShortViewport || isCurrent ? 0 : idx < activeIndex ? -26 : 26;
              return {
                animate: {
                  opacity: isCurrent ? 1 : 0,
                  x: offsetX,
                  scale: isShortViewport || isCurrent ? 1 : 0.992,
                },
                transition: isShortViewport
                  ? { duration: 0.12, ease: "easeOut" as const }
                  : {
                      type: "spring" as const,
                      stiffness: 380,
                      damping: 36,
                      mass: 0.82,
                      opacity: { duration: 0.2, ease: "easeOut" as const },
                    },
                className: `short-vh-tab-panel absolute inset-0 h-full overflow-y-auto overscroll-contain px-3 [scrollbar-gutter:stable] sm:px-6 ${
                  isCurrent ? "z-10 pointer-events-auto" : "z-0 pointer-events-none select-none"
                }`,
                "data-active": isCurrent,
                "aria-hidden": !isCurrent,
                inert: !isCurrent,
              };
            };

            return (
              <>
                <motion.div
                  {...tabMotion(0)}
                  className={`short-vh-tab-panel absolute inset-0 h-full overflow-hidden px-0 pb-0 sm:px-6 sm:pb-4 ${
                    activeIndex === 0
                      ? "z-10 pointer-events-auto"
                      : "z-0 pointer-events-none select-none"
                  }`}
                >
                  <div className="short-vh-flow mx-auto h-full max-w-7xl">
                    <ProfileMentorView
                      store={store}
                      onStoreUpdated={updateStoreState}
                      onGoToBuilder={() => navigate("builder")}
                      resetSignal={workspaceResetSignal}
                      externalTopic={mentorTopic}
                      onExternalTopicConsumed={() => setMentorTopic(null)}
                      onReturnToOffer={(offerId, autoRetailor) => {
                        setFocusOfferRequest({ id: offerId, autoRetailor, ts: Date.now() });
                        navigate("radar", { selectedOfferId: offerId });
                      }}
                    />
                  </div>
                </motion.div>

                <motion.div {...tabMotion(1)} className={`${tabMotion(1).className} pb-6`}>
                  {mountedViews.builder && (
                    <div className="mx-auto max-w-7xl">
                      {scopeStatus.resumes === "loaded" ? (
                        <ResumeBuilderView
                          store={store}
                          onStoreUpdated={updateStoreState}
                          onGoToProfile={() => navigate("mentor")}
                          resetSignal={workspaceResetSignal}
                          focusResumeId={builderResumeId}
                          onFocusResumeConsumed={() => setBuilderResumeId(null)}
                        />
                      ) : scopeStatus.resumes === "error" ? (
                        <div role="status" className="flex min-h-[40dvh] flex-wrap items-center justify-center gap-3 py-12 text-sm">
                          简历数据加载失败。
                          <md-outlined-button onClick={() => void ensureScopeLoaded("resumes", builderResumeId ?? undefined)}>
                            重新加载
                          </md-outlined-button>
                        </div>
                      ) : (
                        <ViewLoadingFallback label="正在加载简历工作台" />
                      )}
                    </div>
                  )}
                </motion.div>

                <motion.div {...tabMotion(2)} className={`${tabMotion(2).className} pb-6`}>
                  {mountedViews.radar && (
                    <div className="mx-auto max-w-7xl">
                      {scopeStatus.offers === "loaded" ? (
                        <OfferHuntWorkspace
                          active={view === "radar"}
                          store={store}
                          onStoreUpdated={updateStoreState}
                          resetSignal={workspaceResetSignal}
                          userTier={accountSnapshot?.tier ?? "pro"}
                          websiteCaptureSupported={websiteCaptureSupported}
                          onOpenAccountModal={(src) => void openAccountModal(src ?? "radar")}
                          onDiscussGap={(topic, relatedOffer) => {
                            setMentorTopic({ id: Date.now(), text: topic, relatedOffer });
                            navigate("mentor");
                          }}
                          onOpenInResumeBuilder={(resumeId) => {
                            setBuilderResumeId(resumeId);
                            navigate("builder", { selectedResumeId: resumeId });
                          }}
                          focusOfferRequest={focusOfferRequest}
                          onFocusOfferConsumed={() => setFocusOfferRequest(null)}
                          onUpdateOffer={(id, patch) => mutateStore({ action: "update_offer", id, ...patch })}
                          onDeleteOffer={(id) => mutateStore({ action: "delete_offer", id })}
                        />
                      ) : scopeStatus.offers === "error" ? (
                        <div role="status" className="flex min-h-[40dvh] flex-wrap items-center justify-center gap-3 py-12 text-sm">
                          投递数据加载失败。
                          <md-outlined-button onClick={() => void ensureScopeLoaded("offers", focusOfferRequest?.id)}>
                            重新加载
                          </md-outlined-button>
                        </div>
                      ) : (
                        <ViewLoadingFallback label="正在加载投递工作台" />
                      )}
                    </div>
                  )}
                </motion.div>
              </>
            );
          })()}
        </main>
        <FeedbackAndPrivacyBar currentView={view} onResetAllData={handleResetAllData} />
        <nav
          aria-label="底部导航"
          className="short-vh-chrome short-vh-bottom-nav grid shrink-0 grid-cols-3 border-t border-[var(--md-sys-color-outline-variant)]/60 bg-[var(--md-sys-color-surface-container-lowest)] px-2 pt-1.5 pb-[max(8px,env(safe-area-inset-bottom))] sm:hidden"
        >
          {views.map((item) => {
            const isActive = view === item.id;
            const Icon = item.Icon;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={isActive ? "page" : undefined}
                onClick={() => navigate(item.id)}
                className="compact-target flex flex-col items-center justify-center gap-1 py-0.5 text-[11px] font-medium transition-colors"
              >
                <span className="short-vh-bottom-nav-pill relative flex h-8 w-16 items-center justify-center">
                  {isActive && (
                    <motion.span
                      layoutId="offerhunt-mobile-nav-pill"
                      transition={{ type: "spring", stiffness: 440, damping: 34 }}
                      className="absolute inset-0 rounded-full bg-[var(--md-sys-color-primary-container)]"
                    />
                  )}
                  <Icon
                    active={isActive}
                    hovered={false}
                    className={`relative z-10 size-5 ${
                      isActive
                        ? "text-[var(--md-sys-color-on-primary-container)]"
                        : "text-[var(--md-sys-color-on-surface-variant)]"
                    }`}
                  />
                  {item.id === "radar" && offerCount > 0 && (
                    <span className="absolute right-2.5 top-0.5 z-20 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--md-sys-color-primary)] px-1 text-[10px] font-semibold tabular-nums text-white">
                      {offerCount}
                    </span>
                  )}
                </span>
                <span
                  className={
                    isActive
                      ? "font-semibold text-[var(--md-sys-color-on-surface)]"
                      : "text-[var(--md-sys-color-on-surface-variant)]"
                  }
                >
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>
        {accountModalMounted && (
          <AccountTierModal
            open={accountModalOpen}
            snapshot={accountSnapshot}
            onClose={() => setAccountModalOpen(false)}
            onUpdated={(next) => {
              if (accountSnapshot && next.tier !== accountSnapshot.tier && (next.tier === "pro" || next.tier === "ultra")) {
                setShowNewTierTag(true);
              }
              setAccountSnapshot(next);
            }}
            onWorkspaceReload={handleWorkspaceReload}
          />
        )}
    </div>
  );
}
