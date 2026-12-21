"use client";

import { AlertTriangle, CheckCircle2, Loader2, Sparkles } from "lucide-react";
import { Badge } from "@appica/ui-react/badge";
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
            <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 text-emerald-700" />
          )}
          <span>{running ? "AI 助手正在多步自主执行中…" : "本轮任务已完成并存档"}</span>
        </div>
        {summary && (
          <Badge variant="soft" size="xs">
            耗时 {(summary.durationMs / 1000).toFixed(1)}s
          </Badge>
        )}
      </div>

      <ol
        tabIndex={0}
        role="region"
        aria-label="AI 执行过程日志"
        className="max-h-64 space-y-2 overflow-y-auto p-3"
      >
        {steps.map((s) => (
          <li
            key={s.id}
            className="flex items-start justify-between gap-2.5 rounded-lg border border-slate-100 bg-slate-50/60 px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              {s.status === "error" ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
              ) : s.status === "running" ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-blue-700" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" />
              )}
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-slate-900">
                  <span>{s.label}</span>
                  {s.accentColor && (
                    <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600">
                      <span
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
              <Badge variant={s.status === "error" ? "warning" : "soft"} size="xs" className="shrink-0">
                {s.badge}
              </Badge>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
