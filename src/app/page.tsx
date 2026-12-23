"use client";

import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  APP_VIEWS,
  BrandCharmButton,
  DesktopNavBar,
  type AppView,
} from "@/components/app/AppHeaderIslands";
import { FeedbackAndPrivacyBar } from "@/components/app/FeedbackAndPrivacyBar";
import { ProfileMentorView, type MentorExternalTopic } from "@/components/app/ProfileMentorView";
import { TierBadgeButton, type AccountSnapshot } from "@/components/app/TierBadgeButton";
import {
  applyMaterialDynamicSeed,
  useMaterialElements,
} from "@/components/material/MaterialProvider";
import type {
  BootstrapStoreSlice,
  ClientOfferHuntDatabase,
  OfferStage,
  OffersStoreSlice,
  ResumesStoreSlice,
} from "@/lib/storage/db";
import { applyStoreMutation, type StoreMutationResult, type StoreUpdater } from "@/lib/store-mutations";
import { trackEvent } from "@/lib/telemetry/client";

const CIRCULAR_PROGRESS_ELEMENTS = ["md-circular-progress"] as const;
const OUTLINED_BUTTON_ELEMENTS = ["md-outlined-button"] as const;

function ViewLoadingFallback({ label }: { label: string }) {
  useMaterialElements(CIRCULAR_PROGRESS_ELEMENTS);
  return (
    <div role="status" className="flex min-h-[40dvh] items-center justify-center py-12">
      <md-circular-progress indeterminate four-color aria-label={label} />
    </div>
  );
}

function InviteGateLoadingFallback() {
  useMaterialElements(CIRCULAR_PROGRESS_ELEMENTS);
  return (
    <main className="flex h-dvh items-center justify-center">
      <div role="status" aria-live="polite" className="flex items-center justify-center">
        <md-circular-progress indeterminate four-color aria-label="正在加载访问验证" />
      </div>
    </main>
  );
}

const loadResumeBuilderView = () =>
  Promise.all([
    import("@/components/app/ResumeBuilderView"),
    import("@/components/app/ResumeBuilderView.css"),
  ]).then(([m]) => m.ResumeBuilderView);

const loadOfferHuntWorkspace = () =>
  Promise.all([
    import("@/components/OfferHuntWorkspace"),
    import("@/components/OfferHuntWorkspace.css"),
  ]).then(([m]) => m.OfferHuntWorkspace);

const ResumeBuilderView = dynamic(loadResumeBuilderView, {
  loading: () => <ViewLoadingFallback label="正在加载简历工作台" />,
});

const OfferHuntWorkspace = dynamic(loadOfferHuntWorkspace, {
  loading: () => <ViewLoadingFallback label="正在加载投递工作台" />,
});

const AccountTierModal = dynamic(
  () =>
    Promise.all([
      import("@/components/app/AccountTierModal"),
      import("@/components/app/AccountTierModal.css"),
    ]).then(([m]) => m.AccountTierModal),
  { loading: () => null },
);

const InviteGateModal = dynamic(
  () =>
    Promise.all([
      import("@/components/app/InviteGateModal"),
      import("@/components/app/InviteGateModal.css"),
    ]).then(([m]) => m.InviteGateModal),
  {
    loading: () => <InviteGateLoadingFallback />,
  },
);

const VIEW_HEADINGS: Record<AppView, string> = {
  mentor: "建档 — 个人档案与 AI 简历点评",
  builder: "简历 — AI 简历生成与精修",
  radar: "投递 — 全网猎 Offer 与投递看板",
};

export default function OfferHuntApp() {
  const [view, setView] = useState<AppView>("mentor");
  const viewRef = useRef<AppView>(view);
  viewRef.current = view;
  const [mountedViews, setMountedViews] = useState<Record<AppView, boolean>>({
    mentor: true,
    builder: false,
    radar: false,
  });
  const [isShortViewport, setIsShortViewport] = useState(false);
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

  const needsCircularProgress = !store && !loadFailed;
  const needsOutlinedButton =
    (!store && loadFailed) ||
    (mountedViews.builder && scopeStatus.resumes === "error") ||
    (mountedViews.radar && scopeStatus.offers === "error");
  useMaterialElements(CIRCULAR_PROGRESS_ELEMENTS, needsCircularProgress);
  useMaterialElements(OUTLINED_BUTTON_ELEMENTS, needsOutlinedButton);
  const [authRequired, setAuthRequired] = useState(false);
  const workspaceEnteredRef = useRef(false);
  const [websiteCaptureSupported, setWebsiteCaptureSupported] = useState(true);
  const [accountSnapshot, setAccountSnapshot] = useState<AccountSnapshot | null>(null);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalMounted, setAccountModalMounted] = useState(false);
  const [showNewTierTag, setShowNewTierTag] = useState(false);
  const [mentorTopic, setMentorTopic] = useState<MentorExternalTopic | null>(null);
  const [builderResumeId, setBuilderResumeId] = useState<string | null>(null);
  const builderResumeIdRef = useRef<string | null>(builderResumeId);
  builderResumeIdRef.current = builderResumeId;
  const [workspaceResetSignal, setWorkspaceResetSignal] = useState(0);
  const [focusOfferRequest, setFocusOfferRequest] = useState<{
    id: string;
    autoRetailor?: boolean;
    ts: number;
  } | null>(null);
  const focusOfferRequestRef = useRef(focusOfferRequest);
  focusOfferRequestRef.current = focusOfferRequest;

  const bootstrapEpochRef = useRef(0);

  const bootstrap = useCallback(async () => {
    const epoch = ++bootstrapEpochRef.current;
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
      if (bootstrapEpochRef.current !== epoch) return;

      if (authRes.ok) {
        const authData = (await authRes.json()) as {
          gateEnabled?: boolean;
          authenticated?: boolean;
          features?: { websiteCapture?: boolean };
        };
        if (bootstrapEpochRef.current !== epoch) return;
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
      if (bootstrapEpochRef.current !== epoch) return;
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
        if (bootstrapEpochRef.current !== epoch) return;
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
      if (bootstrapEpochRef.current !== epoch) return;
      setScopeStatus((prev) => ({ ...prev, bootstrap: "error" }));
      setLoadFailed(true);
    }
  }, []);

  const ensureScopeLoaded = useCallback(async (scope: LazyScope, selectedId?: string) => {
    const currentStatus = scopeStatusRef.current[scope];
    if (currentStatus === "loaded") return;
    const existing = inFlightScopesRef.current[scope];
    if (existing) return existing;

    const epoch = bootstrapEpochRef.current;
    setScopeStatus((prev) => ({ ...prev, [scope]: "loading" }));
    const query = selectedId
      ? `/api/store?scope=${scope}&selectedId=${encodeURIComponent(selectedId)}`
      : `/api/store?scope=${scope}`;

    let task!: Promise<void>;
    task = (async () => {
      try {
        const res = await fetch(query);
        if (bootstrapEpochRef.current !== epoch) return;
        if (res.status === 401) {
          setAuthRequired(true);
          return;
        }
        if (!res.ok) throw new Error(`Failed to load scope ${scope}`);
        if (scope === "resumes") {
          const data = (await res.json()) as ResumesStoreSlice;
          if (bootstrapEpochRef.current !== epoch) return;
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
          if (bootstrapEpochRef.current !== epoch) return;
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
        if (bootstrapEpochRef.current !== epoch) return;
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

  // Reload the active lazy view scope whenever bootstrap() resets scopes to idle (e.g. account switch or invite unlock)
  useEffect(() => {
    if (!store || authRequired || scopeStatus.bootstrap !== "loaded") return;
    if (view === "builder" && scopeStatus.resumes === "idle") {
      void ensureScopeLoaded("resumes");
    } else if (view === "radar" && scopeStatus.offers === "idle") {
      void ensureScopeLoaded("offers");
    }
  }, [
    store,
    authRequired,
    scopeStatus.bootstrap,
    scopeStatus.resumes,
    scopeStatus.offers,
    view,
    ensureScopeLoaded,
  ]);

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

  const accountTierRef = useRef<AccountSnapshot["tier"]>("pro");
  accountTierRef.current = accountSnapshot?.tier ?? "pro";

  const mutateStore = useCallback(async (payload: Record<string, unknown>) => {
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
  }, []);

  const handleResetAllData = useCallback(async () => {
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
  }, []);

  const handleWorkspaceReload = useCallback(async () => {
    setWorkspaceResetSignal((n) => n + 1);
    await bootstrap();
  }, [bootstrap]);

  const navigate = useCallback(
    (next: AppView, opts?: { selectedResumeId?: string; selectedOfferId?: string }) => {
      const current = viewRef.current;
      if (current === "radar") applyMaterialDynamicSeed();
      if (next !== current) {
        trackEvent("view_changed", { from: current, to: next });
        if (typeof window !== "undefined") {
          window.scrollTo({ top: 0, behavior: "instant" });
        }
      }
      if (next === "builder") {
        void loadResumeBuilderView();
        void ensureScopeLoaded("resumes", opts?.selectedResumeId ?? builderResumeIdRef.current ?? undefined);
      } else if (next === "radar") {
        void loadOfferHuntWorkspace();
        void ensureScopeLoaded("offers", opts?.selectedOfferId ?? focusOfferRequestRef.current?.id ?? undefined);
      }
      setMountedViews((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
      setView(next);
    },
    [ensureScopeLoaded],
  );

  const openAccountModal = useCallback(async (source = "header") => {
    setShowNewTierTag(false);
    trackEvent("tier_modal_opened", { source, tier: accountTierRef.current });
    setAccountModalMounted(true);
    setAccountModalOpen(true);
    const res = await fetch("/api/account");
    if (res.ok) setAccountSnapshot((await res.json()) as AccountSnapshot);
  }, []);

  const handleOpenAccountModalHeader = useCallback(() => {
    void openAccountModal("header");
  }, [openAccountModal]);

  const handleGoToBuilder = useCallback(() => {
    navigate("builder");
  }, [navigate]);

  const handleGoToProfile = useCallback(() => {
    navigate("mentor");
  }, [navigate]);

  const handleExternalTopicConsumed = useCallback(() => {
    setMentorTopic(null);
  }, []);

  const handleReturnToOffer = useCallback(
    (offerId: string, autoRetailor: boolean) => {
      setFocusOfferRequest({ id: offerId, autoRetailor, ts: Date.now() });
      navigate("radar", { selectedOfferId: offerId });
    },
    [navigate],
  );

  const handleFocusResumeConsumed = useCallback(() => {
    setBuilderResumeId(null);
  }, []);

  const handleOpenAccountModalRadar = useCallback(
    (src?: string) => {
      void openAccountModal(src ?? "radar");
    },
    [openAccountModal],
  );

  const handleDiscussGap = useCallback(
    (topic: string, relatedOffer: { id: string; company: string; role: string }) => {
      setMentorTopic({ id: Date.now(), text: topic, relatedOffer });
      navigate("mentor");
    },
    [navigate],
  );

  const handleOpenInResumeBuilder = useCallback(
    (resumeId: string) => {
      setBuilderResumeId(resumeId);
      navigate("builder", { selectedResumeId: resumeId });
    },
    [navigate],
  );

  const handleFocusOfferConsumed = useCallback(() => {
    setFocusOfferRequest(null);
  }, []);

  const handleUpdateOffer = useCallback(
    (id: string, patch: { stage?: OfferStage; notes?: string }) =>
      mutateStore({ action: "update_offer", id, ...patch }),
    [mutateStore],
  );

  const handleDeleteOffer = useCallback(
    (id: string) => mutateStore({ action: "delete_offer", id }),
    [mutateStore],
  );

  if (authRequired) {
    return (
      <div data-css-scope="invite-gate">
        <InviteGateModal
          onUnlocked={() => {
            setAuthRequired(false);
            void bootstrap();
          }}
        />
      </div>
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
            <BrandCharmButton />
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
              <DesktopNavBar
                activeView={view}
                offerCount={offerCount}
                onNavigate={navigate}
              />
              <TierBadgeButton
                snapshot={accountSnapshot}
                showNewTag={showNewTierTag}
                onClick={handleOpenAccountModalHeader}
              />
            </div>
          </div>
        </header>
        <main id="main-content" tabIndex={-1} className="short-vh-main relative min-h-0 flex-1 overflow-hidden">
          <h1 className="sr-only">{VIEW_HEADINGS[view]}</h1>
          {(() => {
            const activeIndex = APP_VIEWS.findIndex((v) => v.id === view);
            const tabPanelProps = (idx: number) => {
              const isCurrent = idx === activeIndex;
              const offsetX = isShortViewport || isCurrent ? 0 : idx < activeIndex ? -26 : 26;
              return {
                style: {
                  opacity: isCurrent ? 1 : 0,
                  transform:
                    isShortViewport || isCurrent
                      ? "translate3d(0, 0, 0) scale(1)"
                      : `translate3d(${offsetX}px, 0, 0) scale(0.992)`,
                } satisfies CSSProperties,
                className: `short-vh-tab-panel tab-panel-transition absolute inset-0 h-full overflow-y-auto overscroll-contain px-3 [scrollbar-gutter:stable] sm:px-6 ${
                  isCurrent ? "z-10 pointer-events-auto" : "z-0 pointer-events-none select-none"
                }`,
                "data-active": isCurrent,
                "aria-hidden": !isCurrent,
                inert: !isCurrent,
              };
            };

            return (
              <>
                <div
                  {...tabPanelProps(0)}
                  className={`short-vh-tab-panel tab-panel-transition absolute inset-0 h-full overflow-hidden px-0 pb-0 sm:px-6 sm:pb-4 ${
                    activeIndex === 0
                      ? "z-10 pointer-events-auto"
                      : "z-0 pointer-events-none select-none"
                  }`}
                >
                  <div className="short-vh-flow mx-auto h-full max-w-7xl">
                    <ProfileMentorView
                      store={store}
                      active={view === "mentor"}
                      onStoreUpdated={updateStoreState}
                      onGoToBuilder={handleGoToBuilder}
                      resetSignal={workspaceResetSignal}
                      externalTopic={mentorTopic}
                      onExternalTopicConsumed={handleExternalTopicConsumed}
                      onReturnToOffer={handleReturnToOffer}
                    />
                  </div>
                </div>

                <div {...tabPanelProps(1)} className={`${tabPanelProps(1).className} pb-6`}>
                  {mountedViews.builder && (
                    <div data-css-scope="builder" className="mx-auto max-w-7xl">
                      {scopeStatus.resumes === "loaded" ? (
                        <ResumeBuilderView
                          store={store}
                          onStoreUpdated={updateStoreState}
                          onGoToProfile={handleGoToProfile}
                          resetSignal={workspaceResetSignal}
                          focusResumeId={builderResumeId}
                          onFocusResumeConsumed={handleFocusResumeConsumed}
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
                </div>

                <div {...tabPanelProps(2)} className={`${tabPanelProps(2).className} pb-6`}>
                  {mountedViews.radar && (
                    <div data-css-scope="radar" className="mx-auto max-w-7xl">
                      {scopeStatus.offers === "loaded" ? (
                        <OfferHuntWorkspace
                          active={view === "radar"}
                          store={store}
                          onStoreUpdated={updateStoreState}
                          resetSignal={workspaceResetSignal}
                          userTier={accountSnapshot?.tier ?? "pro"}
                          websiteCaptureSupported={websiteCaptureSupported}
                          onOpenAccountModal={handleOpenAccountModalRadar}
                          onDiscussGap={handleDiscussGap}
                          onOpenInResumeBuilder={handleOpenInResumeBuilder}
                          focusOfferRequest={focusOfferRequest}
                          onFocusOfferConsumed={handleFocusOfferConsumed}
                          onUpdateOffer={handleUpdateOffer}
                          onDeleteOffer={handleDeleteOffer}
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
                </div>
              </>
            );
          })()}
        </main>
        <FeedbackAndPrivacyBar currentView={view} onResetAllData={handleResetAllData} />
        <nav
          aria-label="底部导航"
          className="short-vh-chrome short-vh-bottom-nav grid shrink-0 grid-cols-3 border-t border-[var(--md-sys-color-outline-variant)]/60 bg-[var(--md-sys-color-surface-container-lowest)] px-2 pt-1.5 pb-[max(8px,env(safe-area-inset-bottom))] sm:hidden"
        >
          {APP_VIEWS.map((item) => {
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
                    <span className="nav-pill-active absolute inset-0 rounded-full bg-[var(--md-sys-color-primary-container)]" />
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
