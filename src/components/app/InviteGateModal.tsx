"use client";

import { useEffect, useRef, useState } from "react";
import { GeminiSpark } from "@/components/ui/GeminiSpark";
import { trackEvent } from "@/lib/telemetry/client";

export function InviteGateModal({ onUnlocked }: { onUnlocked: () => void }) {
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoTriedRef = useRef(false);

  async function verifyCode(rawCode: string, cleanUrl = false) {
    const trimmed = rawCode.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "login", code: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error || "邀请码无效，请重试。");
        return;
      }
      const isWebView =
        typeof window !== "undefined" &&
        (window.location.search.includes("_wv=") ||
          /MicroMessenger|QQ\/|Weibo|DingTalk|wv\)/i.test(navigator.userAgent));
      if (cleanUrl && typeof window !== "undefined") {
        const url = new URL(window.location.href);
        url.searchParams.delete("invite");
        url.searchParams.delete("code");
        window.history.replaceState({}, "", url.pathname + url.search + url.hash);
      }
      trackEvent("auth_unlocked", {
        method: cleanUrl ? "url_invite" : "manual_code",
        isWebView,
      });
      onUnlocked();
    } catch {
      setError("网络请求失败，请稍后重试。");
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    if (autoTriedRef.current || typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const urlCode = (params.get("invite") ?? params.get("code") ?? "").trim();
    if (!urlCode) return;
    autoTriedRef.current = true;
    setCode(urlCode);
    void verifyCode(urlCode, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim() || submitting) return;
    await verifyCode(code, false);
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-[var(--md-sys-color-surface-container-low)] p-4">
      <div className="w-full max-w-md rounded-[28px] border border-[var(--md-sys-color-outline-variant)]/70 bg-white p-7 shadow-sm">
        <div className="flex items-center gap-2 text-lg font-semibold tracking-tight">
          <GeminiSpark className="size-6" />
          <span translate="no">OfferHunt</span>
          <span className="rounded-full bg-[var(--md-sys-color-primary-container)] px-2.5 py-0.5 text-xs font-medium text-[var(--md-sys-color-on-primary-container)]">
            内测版
          </span>
        </div>

        <p className="mt-3 text-sm leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
          当前处于小范围公测阶段，请输入内测邀请码进入求职工作台。每位用户的简历与对话数据按浏览器独立隔离存储，不会与他人共享。
        </p>

        <form onSubmit={handleSubmit} className="mt-5 space-y-3">
          <input
            type="text"
            autoFocus
            autoComplete="off"
            placeholder="请输入内测邀请码"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            disabled={submitting}
            className="w-full rounded-xl border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] px-4 py-3 text-sm outline-none focus:border-[var(--md-sys-color-primary)]"
          />
          {error && (
            <p role="alert" className="text-xs text-[var(--md-sys-color-error)]">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={submitting || !code.trim()}
            className="w-full rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? "验证中…" : "进入工作台"}
          </button>
        </form>

        <p className="mt-4 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
          隐私提示：你的数据得到保护，按当前浏览器独立隔离保存。
        </p>
      </div>
    </main>
  );
}
