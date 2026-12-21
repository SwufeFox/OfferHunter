"use client";

import { useEffect } from "react";
import { RefreshCw, RotateCcw } from "lucide-react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[OfferHunt ErrorBoundary]", error);
  }, [error]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--md-sys-color-surface)] px-4 py-12">
      <div className="w-full max-w-md rounded-[28px] border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-lowest)] p-8 text-center shadow-sm">
        <div className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-[var(--md-sys-color-error-container)] text-[var(--md-sys-color-error)]">
          <RotateCcw className="size-5" />
        </div>
        <h1 className="mt-4 text-lg font-semibold text-[var(--md-sys-color-on-surface)]">
          页面遇到了一点小波折
        </h1>
        <p className="mt-2 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
          你的个人档案和简历数据已安全保存，点击下方按钮即可恢复工作台。
        </p>
        {error?.message && (
          <p className="mt-3 break-words whitespace-pre-wrap rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3 py-2 font-mono text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
            {error.message}
          </p>
        )}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90"
          >
            <RefreshCw className="size-3.5" />
            立即恢复
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--md-sys-color-outline-variant)] px-4 py-2 text-xs font-medium text-[var(--md-sys-color-on-surface)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)]"
          >
            刷新页面
          </button>
        </div>
      </div>
    </main>
  );
}
