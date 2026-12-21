"use client";

import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import { StepStatusIndicator } from "@/components/ui/StepStatusIndicator";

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

function cleanStageLabel(raw: string): string {
  return raw
    .replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+\s*/, "")
    .replace(/\s*Agent\s*$/i, "")
    .trim();
}

export function AgentStageTimeline({
  stages,
  elapsedSec,
  queries,
  onStop,
}: AgentStageTimelineProps) {
  const announcePolite = useAnnounce("polite");
  const lastAnnouncedRef = useRef<string>("");

  const active =
    stages.find((s) => s.status === "running") ??
    stages.findLast((s) => s.status === "done") ??
    stages[0];

  const activeLabel = active?.detail || active?.title || "正在处理…";

  useEffect(() => {
    const key = `${active?.id ?? ""}:${active?.status ?? ""}:${activeLabel}`;
    if (key === lastAnnouncedRef.current) return;
    lastAnnouncedRef.current = key;
    announcePolite(activeLabel);
  }, [active?.id, active?.status, activeLabel, announcePolite]);

  const cleanQueries = (queries ?? [])
    .flatMap((q) => q.split(" · "))
    .map((q) => q.trim())
    .filter(Boolean)
    .slice(0, 3);

  return (
    <div
      className="rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white px-4 py-3.5 text-xs shadow-2xs"
    >
      {/* Header: current status + elapsed + stop */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className="relative flex size-2 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--md-sys-color-primary)] opacity-45" />
            <span className="relative inline-flex size-2 rounded-full bg-[var(--md-sys-color-primary)]" />
          </span>
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={`${active?.id}-${active?.detail || active?.title}`}
              initial={{ opacity: 0, y: 2 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -2 }}
              transition={{ duration: 0.15 }}
              className="truncate text-[13px] font-medium text-[var(--md-sys-color-on-surface)]"
            >
              {activeLabel}
            </motion.span>
          </AnimatePresence>
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {typeof elapsedSec === "number" && (
            <span className="font-mono text-[11px] tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
              {elapsedSec}s
            </span>
          )}
          {onStop && (
            <button
              type="button"
              onClick={onStop}
              className="compact-target rounded-full px-2 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-error)]"
            >
              停止
            </button>
          )}
        </div>
      </div>

      {/* Segmented progress bar */}
      <div
        className="mt-3 grid gap-2"
        style={{ gridTemplateColumns: `repeat(${Math.max(1, stages.length)}, minmax(0, 1fr))` }}
      >
        {stages.map((stage) => {
          const isDone = stage.status === "done";
          const isRunning = stage.status === "running";
          return (
            <div key={stage.id} className="space-y-1.5">
              <div
                aria-hidden="true"
                className="h-1 w-full overflow-hidden rounded-full bg-[var(--md-sys-color-surface-container)]"
              >
                {isDone ? (
                  <div className="h-full w-full rounded-full bg-[var(--md-sys-color-primary)] transition-all duration-300" />
                ) : isRunning ? (
                  <motion.div
                    className="h-full w-1/2 rounded-full bg-[var(--md-sys-color-primary)]"
                    animate={{ x: ["-40%", "140%"] }}
                    transition={{ repeat: Infinity, duration: 1.35, ease: "easeInOut" }}
                  />
                ) : null}
              </div>
              <div
                className={`flex items-center gap-1 text-[11px] ${
                  isRunning
                    ? "font-medium text-[var(--md-sys-color-primary)]"
                    : isDone
                      ? "text-[var(--md-sys-color-on-surface)]"
                      : "text-[var(--app-color-text-muted)]"
                }`}
              >
                <StepStatusIndicator status={stage.status} variant="compact" />
                <span className="truncate">{cleanStageLabel(stage.role)}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Subtle search query line */}
      {cleanQueries.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-[var(--md-sys-color-outline-variant)]/40 pt-2">
          {cleanQueries.map((q) => (
            <span
              key={q}
              className="max-w-[260px] truncate rounded-md bg-[var(--md-sys-color-surface-container-low)] px-2 py-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)]"
            >
              {q}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
