"use client";

import { useEffect, useState } from "react";
import { MotionConfig } from "framer-motion";
import { OfferHuntWorkspace } from "@/components/OfferHuntWorkspace";
import { ProfileMentorView } from "@/components/app/ProfileMentorView";
import { ResumeBuilderView } from "@/components/app/ResumeBuilderView";
import { applyMaterialDynamicSeed } from "@/components/material/MaterialProvider";
import { GeminiSpark } from "@/components/ui/GeminiSpark";
import type { OfferHuntDatabase } from "@/lib/storage/db";
import { applyStoreMutation, type StoreMutationResult } from "@/lib/store-mutations";

const STORE_CACHE = "offerhunt-store-v1";

const views = [
  { id: "mentor", label: "建档", symbol: "person_book" },
  { id: "builder", label: "简历", symbol: "description" },
  { id: "radar", label: "投递", symbol: "work_outline" },
] as const;

type AppView = (typeof views)[number]["id"];

export default function OfferHuntApp() {
  const [view, setView] = useState<AppView>("mentor");
  const [store, setStore] = useState<OfferHuntDatabase | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    async function loadStore() {
      try {
        const url = new URL("/api/store", window.location.href).href;
        let cache: Cache | null = null;
        let cachedBody: string | null = null;
        let etag: string | null = null;
        if (typeof caches !== "undefined") {
          try {
            cache = await caches.open(STORE_CACHE);
            const cached = await cache.match(url);
            if (cached) {
              cachedBody = await cached.text();
              etag = cached.headers.get("etag");
            }
          } catch {
            cache = null;
          }
        }
        const res = await fetch("/api/store", {
          cache: "no-store",
          headers: etag ? { "If-None-Match": etag } : undefined,
        });
        if (res.status === 304 && cachedBody !== null) {
          setStore(JSON.parse(cachedBody));
          return;
        }
        if (!res.ok) throw new Error();
        const body = await res.text();
        const nextEtag = res.headers.get("etag");
        if (cache && nextEtag) {
          try {
            await cache.put(
              url,
              new Response(body, {
                headers: { "Content-Type": "application/json; charset=utf-8", ETag: nextEtag },
              }),
            );
          } catch {
            // Storage quota or private-mode failure: still render the fetched snapshot.
          }
        }
        setStore(JSON.parse(body));
      } catch {
        setLoadFailed(true);
      }
    }
    void loadStore();
  }, []);

  async function mutateStore(payload: Record<string, unknown>) {
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return;
    const result = (await res.json()) as StoreMutationResult;
    setStore((current) => (current ? applyStoreMutation(current, result) : current));
  }

  function navigate(next: AppView) {
    if (view === "radar") applyMaterialDynamicSeed();
    setView(next);
  }

  if (!store) {
    return (
      <main role="status" className="flex h-dvh items-center justify-center gap-3 text-sm">
        {loadFailed ? (
          <>
            档案加载失败。
            <md-outlined-button onClick={() => location.reload()}>重新加载</md-outlined-button>
          </>
        ) : (
          <md-circular-progress indeterminate four-color aria-label="正在读取档案" />
        )}
      </main>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex h-dvh flex-col overflow-hidden">
        <header className="shrink-0">
          <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between px-3 sm:h-16 sm:px-6">
            <h1
              translate="no"
              className="flex items-center gap-1.5 text-base font-semibold tracking-tight sm:text-lg"
            >
              <GeminiSpark className="size-5 sm:size-6" />
              OfferHunt
            </h1>
            <nav aria-label="求职工作台" className="flex gap-0.5 sm:gap-1">
              {views.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-current={view === item.id ? "page" : undefined}
                  onClick={() => navigate(item.id)}
                  className="flex h-10 items-center gap-2 rounded-full px-3 text-sm font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container)] sm:px-5"
                >
                  <span aria-hidden="true" className="material-symbols-rounded hidden sm:inline">
                    {item.symbol}
                  </span>
                  {item.label}
                  {item.id === "radar" && store.offers.length > 0 && (
                    <span className="hidden text-xs tabular-nums sm:inline">{store.offers.length}</span>
                  )}
                </button>
              ))}
            </nav>
          </div>
        </header>
        <main className="min-h-0 flex-1">
          <div hidden={view !== "mentor"} className="mx-auto h-full max-w-[1440px] sm:px-4 sm:pb-4">
            <ProfileMentorView
              store={store}
              onStoreUpdated={setStore}
              onGoToBuilder={() => navigate("builder")}
            />
          </div>
          <div hidden={view !== "builder"} className="h-full overflow-y-auto px-3 pb-6 sm:px-6">
            <div className="mx-auto max-w-5xl">
              <ResumeBuilderView
                store={store}
                onStoreUpdated={setStore}
                onGoToProfile={() => navigate("mentor")}
              />
            </div>
          </div>
          {view === "radar" && (
            <div className="h-full overflow-y-auto px-3 pb-6 sm:px-6">
              <div className="mx-auto max-w-6xl">
                <OfferHuntWorkspace
                  store={store}
                  onStoreUpdated={setStore}
                  onUpdateOffer={(id, patch) => mutateStore({ action: "update_offer", id, ...patch })}
                  onDeleteOffer={(id) => mutateStore({ action: "delete_offer", id })}
                />
              </div>
            </div>
          )}
        </main>
      </div>
    </MotionConfig>
  );
}
