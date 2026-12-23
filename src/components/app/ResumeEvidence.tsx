"use client";

import { useMemo, useRef, useState } from "react";
import { ChevronDown, FileSearch, X } from "lucide-react";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import type { ClientOfferHuntDatabase, OfferHuntDatabase } from "@/lib/storage/db";
import { indexResumeSources, materialLimits, type EvidenceSnapshot } from "@/lib/resume-evidence";

interface Props {
  store: OfferHuntDatabase | ClientOfferHuntDatabase;
  markdown: string;
  scope: keyof typeof materialLimits;
  snapshot?: EvidenceSnapshot;
  modified?: boolean;
  onEdit?: (line: number) => void;
}

function EvidenceList({ store, markdown, scope, snapshot, modified, onEdit }: Props) {
  const [onlyReview, setOnlyReview] = useState(false);
  const announcePolite = useAnnounce("polite");
  const rows = useMemo(
    () =>
      indexResumeSources(store, materialLimits[scope]).review(markdown, modified ? undefined : snapshot),
    [store, scope, markdown, modified, snapshot],
  );
  const pending = rows.filter((row) => !row.exact).length;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--md-sys-color-outline-variant)] px-5 pb-4 text-xs leading-relaxed sm:px-7">
        <p className="text-[var(--md-sys-color-on-surface-variant)]">
          {modified
            ? "已编辑，按当前资料重新比对"
            : snapshot
              ? "按生成时的资料比对，文字匹配不代表事实已核实"
              : "历史版本，按当前资料比对"}
        </p>
        <label className="flex cursor-pointer items-center gap-2 py-1 font-medium">
          <input
            type="checkbox"
            checked={onlyReview}
            onChange={(e) => {
              const checked = e.target.checked;
              setOnlyReview(checked);
              if (checked) {
                announcePolite(
                  pending === 0
                    ? "已筛选待核对句子，所有句子都有一致的原文。"
                    : `已筛选，当前显示 ${pending} 句待核对。`,
                );
              } else {
                announcePolite(`已显示全部 ${rows.length} 句来源比对。`);
              }
            }}
          />
          只看待核对的 {pending} 句
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5 sm:px-7">
        {rows.map((row, i) => {
          if (onlyReview && row.exact) return null;
          const warning = row.missingNumbers.length > 0 || row.missingResponsibilities.length > 0;
          return (
            <details
              key={i}
              className="group/evidence border-b border-[var(--md-sys-color-outline-variant)]/50 last:border-0"
            >
              <summary className="flex cursor-pointer list-none items-start justify-between gap-3 py-3 text-sm leading-relaxed hover:text-[var(--md-sys-color-primary)]">
                <span className={row.heading ? "font-semibold" : ""}>
                  {row.label && (
                    <span className="mr-2 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                      {row.label}
                    </span>
                  )}
                  {row.text}
                </span>
                <span
                  className={`mt-0.5 flex shrink-0 items-center gap-1 text-xs ${warning || !row.matches.length ? "text-[#904811]" : "text-[var(--md-sys-color-on-surface-variant)]"}`}
                >
                  {row.exact
                    ? "原文一致"
                    : warning
                      ? "待核对"
                      : row.matches.length
                        ? "相关片段"
                        : "无匹配"}
                  <ChevronDown size={15} aria-hidden className="group-open/evidence:rotate-180" />
                </span>
              </summary>
              <div className="mb-4 space-y-3 rounded-xl bg-[var(--md-sys-color-surface-container-low)] p-4 text-[13px] leading-relaxed">
                {row.unavailable > 0 && <p>有 {row.unavailable} 处原始资料已修改、停用或删除。</p>}
                {!row.matches.length && <p>找不到相符的原文，请确认这句话有依据。</p>}
                {warning && (
                  <p className="font-medium text-[#904811]">
                    匹配片段中未找到「
                    {[...row.missingNumbers, ...row.missingResponsibilities].join("」、「")}
                    」，请核对数字和责任范围。
                  </p>
                )}
                {row.matches.map((match) => (
                  <div key={match.key}>
                    <p className="mb-1 font-semibold text-[var(--md-sys-color-primary)]">
                      {match.category}　{match.title}
                    </p>
                    <blockquote className="whitespace-pre-wrap border-l-2 border-[var(--md-sys-color-outline-variant)] pl-3">
                      {match.excerpt}
                    </blockquote>
                  </div>
                ))}
                {onEdit && (
                  <button
                    type="button"
                    aria-label={`编辑这一行：第 ${row.line + 1} 行 ${row.text.slice(0, 24)}`}
                    onClick={() => onEdit(row.line)}
                    className="py-1 font-medium text-[var(--md-sys-color-primary)] hover:underline"
                  >
                    编辑这一行
                  </button>
                )}
              </div>
            </details>
          );
        })}
        {onlyReview && !pending && <p className="py-8 text-center text-sm">所有句子都有一致的原文。</p>}
      </div>
    </>
  );
}

export function ResumeEvidence(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        disabled={!props.markdown.trim()}
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
        className="inline-flex items-center gap-1.5 rounded-full px-3 py-2 text-[13px] font-medium text-[var(--md-sys-color-primary)] hover:bg-[var(--md-sys-color-surface-container-low)] disabled:opacity-50"
      >
        <FileSearch size={16} aria-hidden />
        核对来源
      </button>
      <dialog
        ref={dialog}
        aria-label="核对简历来源"
        onClose={() => setOpen(false)}
        className="fixed inset-0 m-auto max-h-[90dvh] w-[min(94vw,760px)] overflow-hidden rounded-[22px] bg-white text-[var(--md-sys-color-on-surface)] backdrop:bg-black/30"
      >
        <div className="flex max-h-[90dvh] flex-col [overflow-wrap:anywhere]">
          <header className="flex items-center justify-between px-5 py-4 sm:px-7">
            <h2 className="text-lg font-semibold">核对简历来源</h2>
            <button
              type="button"
              aria-label="关闭来源"
              className="rounded-full p-2 hover:bg-[var(--md-sys-color-surface-container)]"
              onClick={() => dialog.current?.close()}
            >
              <X size={18} aria-hidden />
            </button>
          </header>
          {open && (
            <EvidenceList
              {...props}
              onEdit={
                props.onEdit &&
                ((line) => {
                  dialog.current?.close();
                  props.onEdit?.(line);
                })
              }
            />
          )}
        </div>
      </dialog>
    </>
  );
}
