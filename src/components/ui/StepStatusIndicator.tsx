"use client";

import { AlertTriangle, Check, CheckCircle2, Circle, Loader2 } from "lucide-react";

export type StepStatus = "pending" | "running" | "done" | "error";

export const STEP_STATUS_LABELS: Record<StepStatus, string> = {
  pending: "待开始",
  running: "进行中",
  done: "已完成",
  error: "出错",
};

interface StepStatusIndicatorProps {
  status: StepStatus;
  /** Render the localized status text visibly instead of sr-only. */
  showLabel?: boolean;
  /** Visual density: "icon" for trace lists, "compact" for timeline bars. */
  variant?: "icon" | "compact";
  className?: string;
}

export function StepStatusIndicator({
  status,
  showLabel = false,
  variant = "icon",
  className = "",
}: StepStatusIndicatorProps) {
  const label = STEP_STATUS_LABELS[status];

  const icon =
    variant === "compact" ? (
      status === "done" ? (
        <Check
          aria-hidden="true"
          className="size-3 shrink-0 text-[var(--md-sys-color-primary)]"
        />
      ) : status === "error" ? (
        <AlertTriangle
          aria-hidden="true"
          className="size-3 shrink-0 text-[var(--md-sys-color-error)]"
        />
      ) : status === "running" ? (
        <Loader2
          aria-hidden="true"
          className="size-3 shrink-0 animate-spin text-[var(--md-sys-color-primary)]"
        />
      ) : null
    ) : status === "error" ? (
      <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-amber-600" />
    ) : status === "running" ? (
      <Loader2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-700" />
    ) : status === "done" ? (
      <CheckCircle2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
    ) : (
      <Circle
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0 text-[var(--app-color-icon-muted)]"
      />
    );

  return (
    <span className={`inline-flex items-center gap-1 ${className}`.trim()}>
      {icon}
      <span className={showLabel ? "text-[11px]" : "sr-only"}>{label}</span>
    </span>
  );
}
