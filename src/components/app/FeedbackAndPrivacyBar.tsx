"use client";

import { useCallback, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { MessageSquare, Pause, Play, ShieldCheck } from "lucide-react";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";

const FeedbackDialog = dynamic(
  () =>
    Promise.all([
      import("@/components/app/FeedbackDialog"),
      import("@/components/app/FeedbackDialog.css"),
    ]).then(([m]) => m.FeedbackDialog),
  { loading: () => null },
);

interface FeedbackAndPrivacyBarProps {
  currentView: string;
  onResetAllData?: () => Promise<void>;
}

export function FeedbackAndPrivacyBar({ currentView }: FeedbackAndPrivacyBarProps) {
  const { reducedMotion, toggleReducedMotion } = useMotionPreference();
  const [openFeedback, setOpenFeedback] = useState(false);
  const [feedbackDialogMounted, setFeedbackDialogMounted] = useState(false);
  const feedbackButtonRef = useRef<HTMLButtonElement>(null);

  const handleCloseFeedback = useCallback(() => {
    setOpenFeedback(false);
  }, []);

  return (
    <>
      <footer className="short-vh-chrome short-vh-footer shrink-0 border-t border-[var(--md-sys-color-outline-variant)]/50 bg-[var(--md-sys-color-surface-container-lowest)] px-3 py-1 text-[11px] text-[var(--md-sys-color-on-surface-variant)] sm:px-6 sm:py-1.5">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <ShieldCheck className="size-3.5 shrink-0 text-[var(--md-sys-color-primary)]" aria-hidden />
            <span className="truncate">你的数据得到保护</span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
            <button
              type="button"
              aria-pressed={reducedMotion}
              onClick={toggleReducedMotion}
              className={`compact-target-tight gap-1 rounded-full px-1.5 font-medium transition-colors hover:bg-[var(--md-sys-color-surface-container)] ${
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
              ref={feedbackButtonRef}
              type="button"
              onClick={() => {
                setFeedbackDialogMounted(true);
                setOpenFeedback(true);
              }}
              className="compact-target-tight gap-1 rounded-md font-medium text-[var(--md-sys-color-primary)] hover:underline"
            >
              <MessageSquare className="size-3 shrink-0" aria-hidden />
              反馈
            </button>
          </div>
        </div>
      </footer>

      {feedbackDialogMounted && (
        <FeedbackDialog
          open={openFeedback}
          currentView={currentView}
          onClose={handleCloseFeedback}
          returnFocusTo={feedbackButtonRef}
        />
      )}
    </>
  );
}
