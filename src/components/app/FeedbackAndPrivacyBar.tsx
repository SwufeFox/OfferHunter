"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MessageSquare, Pause, Play, ShieldCheck, ThumbsDown, ThumbsUp, X } from "lucide-react";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";
import { submitFeedback } from "@/lib/telemetry/client";

interface FeedbackAndPrivacyBarProps {
  currentView: string;
  onResetAllData?: () => Promise<void>;
}

export function FeedbackAndPrivacyBar({ currentView }: FeedbackAndPrivacyBarProps) {
  const { reducedMotion, toggleReducedMotion } = useMotionPreference();
  const [openFeedback, setOpenFeedback] = useState(false);
  const [rating, setRating] = useState<"up" | "down" | "note">("up");
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const confirmCloseBtnRef = useRef<HTMLButtonElement>(null);

  const closeFeedback = useCallback(() => {
    setOpenFeedback(false);
    setSubmitted(false);
    requestAnimationFrame(() => {
      triggerBtnRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    if (!openFeedback) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeFeedback();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openFeedback, closeFeedback]);

  useEffect(() => {
    if (openFeedback && submitted) {
      confirmCloseBtnRef.current?.focus();
    }
  }, [openFeedback, submitted]);

  async function handleSendFeedback(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    const ok = await submitFeedback({
      rating,
      context: currentView,
      comment,
    });
    setSubmitting(false);
    if (ok) {
      setSubmitted(true);
      setComment("");
    }
  }

  return (
    <>
      <footer className="shrink-0 border-t border-[var(--md-sys-color-outline-variant)]/50 bg-[var(--md-sys-color-surface-container-lowest)] px-3 py-1 text-[11px] text-[var(--md-sys-color-on-surface-variant)] sm:px-6 sm:py-1.5">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <ShieldCheck className="size-3.5 shrink-0 text-[var(--md-sys-color-primary)]" aria-hidden />
            <span className="truncate">你的数据得到保护</span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
            <button
              type="button"
              aria-pressed={reducedMotion}
              aria-label={reducedMotion ? "恢复页面动画" : "暂停页面动画"}
              onClick={toggleReducedMotion}
              className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-medium transition-colors hover:bg-[var(--md-sys-color-surface-container)] ${
                reducedMotion
                  ? "text-[var(--md-sys-color-primary)]"
                  : "text-[var(--md-sys-color-on-surface-variant)]"
              }`}
            >
              {reducedMotion ? (
                <Play className="size-3 shrink-0" aria-hidden />
              ) : (
                <Pause className="size-3 shrink-0" aria-hidden />
              )}
              <span>{reducedMotion ? "已暂停动画" : "暂停动画"}</span>
            </button>
            <button
              ref={triggerBtnRef}
              type="button"
              onClick={() => setOpenFeedback(true)}
              className="inline-flex items-center gap-1 font-medium text-[var(--md-sys-color-primary)] hover:underline"
            >
              <MessageSquare className="size-3 shrink-0" aria-hidden />
              反馈
            </button>
          </div>
        </div>
      </footer>

      {openFeedback && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="内测反馈"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeFeedback();
          }}
        >
          <div className="w-full max-w-md rounded-[24px] bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">内测体验反馈</h2>
              <button
                type="button"
                aria-label="关闭"
                onClick={closeFeedback}
                className="rounded-full p-1 text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container)]"
              >
                <X className="size-4" />
              </button>
            </div>
            <p className="mt-1 text-xs text-[var(--md-sys-color-on-surface-variant)]">
              匿名提交，不附带简历内容
            </p>

            {submitted ? (
              <div className="py-6 text-center" role="status" aria-live="polite">
                <p className="text-sm font-medium text-[var(--md-sys-color-primary)]">
                  感谢反馈，已收到！
                </p>
                <button
                  ref={confirmCloseBtnRef}
                  type="button"
                  onClick={closeFeedback}
                  className="mt-5 rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2 text-xs font-medium text-white hover:opacity-90"
                >
                  关闭
                </button>
              </div>
            ) : (
              <form onSubmit={handleSendFeedback} className="mt-4 space-y-4">
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setRating("up")}
                    className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition-colors ${
                      rating === "up"
                        ? "border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]"
                        : "border-[var(--md-sys-color-outline-variant)]"
                    }`}
                  >
                    <ThumbsUp className="size-3.5" />
                    好用 / 有帮助
                  </button>
                  <button
                    type="button"
                    onClick={() => setRating("down")}
                    className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition-colors ${
                      rating === "down"
                        ? "border-[var(--md-sys-color-error)] bg-red-50 text-[var(--md-sys-color-error)]"
                        : "border-[var(--md-sys-color-outline-variant)]"
                    }`}
                  >
                    <ThumbsDown className="size-3.5" />
                    有 Bug / 不顺手
                  </button>
                </div>

                <textarea
                  rows={4}
                  maxLength={500}
                  placeholder="欢迎吐槽具体问题、卡顿环节，或希望增加的功能（选填，最多 500 字）"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  className="w-full resize-none rounded-xl border border-[var(--md-sys-color-outline-variant)] p-3 text-sm outline-none focus:border-[var(--md-sys-color-primary)]"
                />

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={closeFeedback}
                    className="rounded-full px-4 py-2 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container)]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {submitting ? "提交中…" : "提交反馈"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}
