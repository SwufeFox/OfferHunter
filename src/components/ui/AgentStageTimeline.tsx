"use client";

import { AnimatePresence, motion } from "framer-motion";
import { Check, Loader2 } from "lucide-react";

export interface AgentStageItem {
  id: string;
  role: string;
  title: string;
  status: "pending" | "running" | "done" | "error";
  detail?: string;
}

interface AgentStageTimelineProps {
  stages: AgentStageItem[];
  elapsedSec?: number;
  queries?: string[];
  onStop?: () => void;
}

/**
 * Ultra-clean ChatGPT Search / Codex-style inline progress strip.
 * Zero nested card clutter: live active status + inline step breadcrumb + search query pills.
 */
export function AgentStageTimeline({
  stages,
  elapsedSec,
  queries,
  onStop,
}: AgentStageTimelineProps) {
  const active =
    stages.find((s) => s.status === "running") ??
    stages.findLast((s) => s.status === "done") ??
    stages[0];

  return (
    <div
      role="status"
      className="rounded-2xl bg-[var(--md-sys-color-surface-container-low)]/85 px-4 py-3 text-xs"
    >
      {/* Top row: live active line + timer + stop */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <Loader2 className="size-3.5 shrink-0 animate-spin text-[#5b4ce6]" />
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={`${active?.id}-${active?.detail || active?.title}`}
              initial={{ opacity: 0, y: 3 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={{ duration: 0.16 }}
              className="truncate font-medium text-[var(--md-sys-color-on-surface)]"
            >
              {active?.detail || active?.title || "正在处理…"}
            </motion.span>
          </AnimatePresence>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {typeof elapsedSec === "number" && (
            <span className="tabular-nums text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
              {elapsedSec}s
            </span>
          )}
          {onStop && (
            <button
              type="button"
              onClick={onStop}
              className="text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:text-[var(--md-sys-color-error)]"
            >
              停止
            </button>
          )}
        </div>
      </div>

      {/* Inline lightweight breadcrumb + live searched query pills */}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
        <div className="flex flex-wrap items-center gap-2">
          {stages.map((stage, idx) => {
            const isRunning = stage.status === "running";
            const isDone = stage.status === "done";
            return (
              <span key={stage.id} className="inline-flex items-center gap-1.5">
                {idx > 0 && <span className="opacity-35">/</span>}
                <span
                  className={`inline-flex items-center gap-1 ${
                    isRunning
                      ? "font-semibold text-[#5b4ce6]"
                      : isDone
                        ? "text-emerald-700"
                        : "opacity-55"
                  }`}
                >
                  {isDone ? (
                    <Check className="size-3" />
                  ) : isRunning ? (
                    <span className="size-1.5 animate-pulse rounded-full bg-[#5b4ce6]" />
                  ) : (
                    <span className="size-1.5 rounded-full bg-current opacity-40" />
                  )}
                  <span>{stage.role.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+\s*/, "")}</span>
                </span>
              </span>
            );
          })}
        </div>

        {queries && queries.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {queries.map((q) => (
              <span
                key={q}
                className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[10.5px] text-[var(--md-sys-color-on-surface-variant)]"
              >
                <span aria-hidden>🔍</span>
                <span>{q}</span>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
