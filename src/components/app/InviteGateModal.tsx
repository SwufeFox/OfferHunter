"use client";

import { useEffect, useRef, useState } from "react";
import { FormField } from "@/components/ui/FormField";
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
      if (typeof window !== "undefined") {
        const url = new URL(window.location.href);
        const refParam = (url.searchParams.get("ref") ?? "").trim();
        const chParam = (url.searchParams.get("ch") ?? url.searchParams.get("utm_source") ?? "").trim();
        try {
          if (refParam) window.sessionStorage.setItem("oh_pending_ref", refParam);
          if (chParam) window.sessionStorage.setItem("oh_pending_ch", chParam);
        } catch {
          // ignore storage errors
        }
        if (cleanUrl) {
          url.searchParams.delete("invite");
          url.searchParams.delete("code");
          window.history.replaceState({}, "", url.pathname + url.search + url.hash);
        }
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
    const refParam = (params.get("ref") ?? "").trim();
    const chParam = (params.get("ch") ?? params.get("utm_source") ?? "").trim();
    try {
      if (refParam) window.sessionStorage.setItem("oh_pending_ref", refParam);
      if (chParam) window.sessionStorage.setItem("oh_pending_ch", chParam);
    } catch {
      // ignore
    }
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
    <main className="flex h-dvh items-start justify-center overflow-y-auto overscroll-contain bg-[var(--md-sys-color-surface-container-low)] p-4 sm:items-center sm:p-6">
      <div className="grid w-full max-w-4xl overflow-hidden rounded-[28px] border border-[var(--md-sys-color-outline-variant)]/70 bg-white shadow-sm md:grid-cols-12">
        <div className="flex flex-col justify-between p-6 sm:p-8 md:col-span-7">
          <div>
            <div className="flex items-center gap-2 text-base font-semibold tracking-tight">
              <GeminiSpark className="size-6" />
              <span translate="no">OfferHunt</span>
              <span className="rounded-[5px] border border-zinc-200 bg-zinc-50 px-1.5 py-[1px] text-[10px] font-semibold tracking-[0.1em] text-zinc-500 uppercase">
                BETA
              </span>
            </div>

            <h1 className="mt-5 text-2xl font-semibold leading-snug tracking-tight text-zinc-950 sm:text-[28px]">
              聊 3 分钟，生成目标公司官网同款风格的定制简历
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
              空白简历也能直接开始。AI 追问挖出你的项目亮点，匹配真实在招岗位，一键导出 A4 简历 PDF 与 Boss 打招呼语。
            </p>

            <form onSubmit={handleSubmit} className="mt-6 space-y-3">
              <FormField label="内测邀请码" error={error}>
                {(controlProps) => (
                  <input
                    {...controlProps}
                    type="text"
                    autoFocus
                    autoComplete="off"
                    placeholder="输入内测邀请码"
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value);
                      if (error) setError(null);
                    }}
                    disabled={submitting}
                    className="w-full rounded-xl border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] px-4 py-3 text-sm focus:border-[var(--md-sys-color-primary)]"
                  />
                )}
              </FormField>
              <button
                type="submit"
                disabled={submitting || !code.trim()}
                className="w-full rounded-full bg-[var(--md-sys-color-primary)] px-5 py-3 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? "正在进入工作台…" : "进入求职工作台"}
              </button>
            </form>
          </div>

          <p className="mt-6 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
            隐私说明：你的简历与对话按当前浏览器独立隔离保存，不对外共享，事实零造假。
          </p>
        </div>

        <aside
          aria-hidden
          className="flex flex-col justify-center gap-3 border-t border-[var(--md-sys-color-outline-variant)]/50 bg-[#f6f7fb] p-6 md:col-span-5 md:border-l md:border-t-0"
        >
          <div className="rounded-2xl border border-zinc-200/80 bg-white px-4 py-3 text-xs text-zinc-600 shadow-2xs">
            <div className="text-[11px] font-medium text-[var(--app-color-text-muted)]">你的口述</div>
            <p className="mt-1 leading-relaxed text-zinc-800">
              “只做过一个课程 AI 问答项目，不太知道怎么写进简历……”
            </p>
          </div>

          <div className="rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-xs">
            <div className="flex items-center justify-between border-b border-zinc-100 pb-2.5">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-[#2563eb]" />
                <span className="text-xs font-semibold text-zinc-900">定制 A4 简历 · 官网同款配色</span>
              </div>
              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                可核验
              </span>
            </div>
            <div className="mt-3 space-y-2 text-[11px] leading-relaxed text-zinc-600">
              <p className="font-medium text-zinc-900">AI 课程问答助手 · 核心开发</p>
              <p>· 基于 RAG 搭建课程文档检索链路，将常见答疑命中率提升至 89%</p>
              <p>· 独立完成流式前端交互与引用溯源，支持 200+ 同学日常使用</p>
            </div>
            <div className="mt-3 rounded-xl bg-zinc-50 px-3 py-2 text-[11px] text-zinc-600">
              <span className="font-medium text-zinc-800">附带产出：</span>
              BOSS 直聘打招呼语 · 真实岗位直投页 · 匹配缺口诊断
            </div>
          </div>
        </aside>
      </div>
    </main>
  );
}
