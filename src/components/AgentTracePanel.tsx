"use client";

import { Loader2, Sparkles } from "lucide-react";
import { StepStatusIndicator } from "@/components/ui/StepStatusIndicator";
import type { ProgressStepEvent, RunSummary } from "@/lib/types";

interface AgentTracePanelProps {
  steps: ProgressStepEvent[];
  running: boolean;
  summary: RunSummary | null;
}

export function AgentTracePanel({ steps, running, summary }: AgentTracePanelProps) {
  if (steps.length === 0 && !running) {
    return null;
  }

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-xs">
      <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/70 px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
          {running ? (
            <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin text-blue-700" />
          ) : (
            <Sparkles aria-hidden="true" className="h-3.5 w-3.5 text-emerald-700" />
          )}
          <span>{running ? "AI 助手正在多步自主执行中…" : "本轮任务已完成并存档"}</span>
        </div>
        {summary && (
          <span className="inline-flex items-center rounded-full bg-slate-200/80 px-2 py-0.5 text-[11px] font-medium text-slate-700">
            耗时 {(summary.durationMs / 1000).toFixed(1)}s
          </span>
        )}
      </div>

      <ol
        tabIndex={0}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-label="AI 执行过程日志"
        className="max-h-64 space-y-2 overflow-y-auto p-3"
      >
        {steps.map((s) => (
          <li
            key={s.id}
            className="flex items-start justify-between gap-2.5 rounded-lg border border-slate-100 bg-slate-50/60 px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <StepStatusIndicator status={s.status} className="mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-slate-900">
                  <span>{s.label}</span>
                  {s.accentColor && (
                    <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600">
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 rounded-full border border-slate-200"
                        style={{ backgroundColor: s.accentColor }}
                      />
                      {s.accentColor}
                    </span>
                  )}
                </div>
                {s.detail && <div className="mt-0.5 text-[11px] text-slate-500">{s.detail}</div>}
              </div>
            </div>
            {s.badge && (
              <span
                className={
                  s.status === "error"
                    ? "inline-flex shrink-0 items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800"
                    : "inline-flex shrink-0 items-center rounded-full bg-slate-200/80 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                }
              >
                {s.badge}
              </span>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
