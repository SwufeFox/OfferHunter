"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import {
  APP_VIEWS,
  BrandCharmButton,
  DesktopNavBar,
  type AppView,
} from "@/components/app/AppHeaderIslands";
import { FeedbackAndPrivacyBar } from "@/components/app/FeedbackAndPrivacyBar";
import { ProfileMentorView, type MentorExternalTopic } from "@/components/app/ProfileMentorView";
import { TierBadgeButton, type AccountSnapshot } from "@/components/app/TierBadgeButton";
import { applyMaterialDynamicSeed } from "@/components/material/MaterialProvider";
import type { ClientOfferHuntDatabase, OfferStage } from "@/lib/storage/db";
import { applyStoreMutation, type StoreMutationResult, type StoreUpdater } from "@/lib/store-mutations";
import { trackEvent } from "@/lib/telemetry/client";

function ViewLoadingFallback({ label }: { label: string }) {
  return (
    <div role="status" className="flex min-h-[40dvh] items-center justify-center py-12">
      <md-circular-progress indeterminate four-color aria-label={label} />
    </div>
  );
}

const ResumeBuilderView = dynamic(
  () => import("@/components/app/ResumeBuilderView").then((m) => m.ResumeBuilderView),
  { loading: () => <ViewLoadingFallback label="正在加载简历工作台" /> },
);

const OfferHuntWorkspace = dynamic(
  () => import("@/components/OfferHuntWorkspace").then((m) => m.OfferHuntWorkspace),
  { loading: () => <ViewLoadingFallback label="正在加载投递工作台" /> },
);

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
  const [store, setStore] = useState<ClientOfferHuntDatabase | null>(null);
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
  const [focusOfferRequest, setFocusOfferRequest] = useState<{
    id: string;
    autoRetailor?: boolean;
    ts: number;
  } | null>(null);

  const bootstrap = useCallback(async () => {
    setLoadFailed(false);
    try {
      // Parallelize auth, store, and account fetch to cut initial load from 3 RTTs to 1 RTT
      const [authRes, storeRes, acctRes] = await Promise.all([
        fetch("/api/auth"),
        fetch("/api/store"),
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
      setStore(await storeRes.json());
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
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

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
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reset_all" }),
    });
    if (res.ok) {
      setStore((await res.json()) as ClientOfferHuntDatabase);
      applyMaterialDynamicSeed();
      setView("mentor");
    }
  }, []);

  const navigate = useCallback((next: AppView) => {
    const current = viewRef.current;
    if (current === "radar") applyMaterialDynamicSeed();
    if (next !== current) {
      trackEvent("view_changed", { from: current, to: next });
    }
    setMountedViews((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
    setView(next);
  }, []);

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
      navigate("radar");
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
      navigate("builder");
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

  return (
    <div className="fixed inset-0 flex flex-col overflow-hidden bg-[var(--md-sys-color-surface)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-50 focus:rounded-full focus:bg-[var(--md-sys-color-primary)] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-[var(--md-sys-color-on-primary)] focus:shadow-md"
      >
        跳转到主内容
      </a>
        <header className="shrink-0 [scrollbar-gutter:stable]">
          <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-1.5 px-2.5 sm:h-16 sm:gap-3 sm:px-6">
            <BrandCharmButton />
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
              <DesktopNavBar
                activeView={view}
                offerCount={store.offers.length}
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
        <main id="main-content" tabIndex={-1} className="relative min-h-0 flex-1 overflow-hidden">
          <h1 className="sr-only">{VIEW_HEADINGS[view]}</h1>
          {(() => {
            const activeIndex = APP_VIEWS.findIndex((v) => v.id === view);
            const tabMotion = (idx: number) => {
              const isCurrent = idx === activeIndex;
              const offsetX = isCurrent ? 0 : idx < activeIndex ? -26 : 26;
              return {
                animate: {
                  opacity: isCurrent ? 1 : 0,
                  x: offsetX,
                  scale: isCurrent ? 1 : 0.992,
                },
                transition: {
                  type: "spring" as const,
                  stiffness: 380,
                  damping: 36,
                  mass: 0.82,
                  opacity: { duration: 0.2, ease: "easeOut" as const },
                },
                className: `absolute inset-0 h-full overflow-y-auto overscroll-contain px-3 [scrollbar-gutter:stable] sm:px-6 ${
                  isCurrent ? "z-10 pointer-events-auto" : "z-0 pointer-events-none select-none"
                }`,
                "aria-hidden": !isCurrent,
                inert: !isCurrent,
              };
            };

            return (
              <>
                <motion.div
                  {...tabMotion(0)}
                  className={`absolute inset-0 h-full overflow-hidden px-0 pb-0 sm:px-6 sm:pb-4 ${
                    activeIndex === 0
                      ? "z-10 pointer-events-auto"
                      : "z-0 pointer-events-none select-none"
                  }`}
                >
                  <div className="mx-auto h-full max-w-7xl">
                    <ProfileMentorView
                      store={store}
                      onStoreUpdated={updateStoreState}
                      onGoToBuilder={handleGoToBuilder}
                      externalTopic={mentorTopic}
                      onExternalTopicConsumed={handleExternalTopicConsumed}
                      onReturnToOffer={handleReturnToOffer}
                    />
                  </div>
                </motion.div>

                <motion.div {...tabMotion(1)} className={`${tabMotion(1).className} pb-6`}>
                  {mountedViews.builder && (
                    <div className="mx-auto max-w-7xl">
                      <ResumeBuilderView
                        store={store}
                        onStoreUpdated={updateStoreState}
                        onGoToProfile={handleGoToProfile}
                        focusResumeId={builderResumeId}
                        onFocusResumeConsumed={handleFocusResumeConsumed}
                      />
                    </div>
                  )}
                </motion.div>

                <motion.div {...tabMotion(2)} className={`${tabMotion(2).className} pb-6`}>
                  {mountedViews.radar && (
                    <div className="mx-auto max-w-7xl">
                      <OfferHuntWorkspace
                        active={view === "radar"}
                        store={store}
                        onStoreUpdated={updateStoreState}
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
          className="grid shrink-0 grid-cols-3 border-t border-[var(--md-sys-color-outline-variant)]/60 bg-[var(--md-sys-color-surface-container-lowest)] px-2 pt-1.5 pb-[max(8px,env(safe-area-inset-bottom))] sm:hidden"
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
                className="flex flex-col items-center justify-center gap-1 py-0.5 text-[11px] font-medium transition-colors"
              >
                <span className="relative flex h-8 w-16 items-center justify-center">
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
                  {item.id === "radar" && store.offers.length > 0 && (
                    <span className="absolute right-2.5 top-0.5 z-20 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--md-sys-color-primary)] px-1 text-[10px] font-semibold tabular-nums text-white">
                      {store.offers.length}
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
            onWorkspaceReload={bootstrap}
          />
        )}
    </div>
  );
}
