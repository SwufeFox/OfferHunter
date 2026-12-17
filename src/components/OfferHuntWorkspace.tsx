"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { applyMaterialDynamicSeed } from "@/components/material/MaterialProvider";
import { ResumeEvidence } from "@/components/app/ResumeEvidence";
import { WebsiteStyle } from "@/components/app/WebsiteStyle";
import { streamPostSse } from "@/lib/sse";
import type { OfferHuntDatabase, OfferStage, StoredOfferRecord } from "@/lib/storage/db";
import type { OfferHuntReport, ProgressStepEvent, RunSummary } from "@/lib/types";

type CompanyScale = "all" | "startup" | "bigtech";
type DetailTab = "resume" | "boss" | "email" | "playbook";

const SCALE_OPTIONS: Array<{ id: CompanyScale; label: string }> = [
  { id: "all", label: "全部" },
  { id: "startup", label: "小厂" },
  { id: "bigtech", label: "大厂" },
];

const STAGES: Array<{ id: OfferStage; label: string }> = [
  { id: "saved", label: "待投递" },
  { id: "greeted", label: "已打招呼" },
  { id: "applied", label: "已投官网" },
  { id: "interview", label: "面试中" },
  { id: "offer", label: "已拿 Offer" },
];

function sourceLabel(offer: StoredOfferRecord) {
  if (offer.sourceKind === "posting") {
    return offer.source
      .replace(/ Live (API|Feed)$/, "")
      .replace(/ RSS$/, "")
      .replace("Greenhouse 官方招聘板", "Greenhouse");
  }
  return offer.sourceKind === "lead" ? "公司线索" : "待核实";
}

interface OfferHuntWorkspaceProps {
  store: OfferHuntDatabase;
  onStoreUpdated: (nextStore: OfferHuntDatabase) => void;
  onUpdateOffer: (id: string, patch: { stage?: OfferStage; notes?: string }) => Promise<void>;
  onDeleteOffer: (id: string) => Promise<void>;
}

export function OfferHuntWorkspace({
  store,
  onStoreUpdated,
  onUpdateOffer,
  onDeleteOffer,
}: OfferHuntWorkspaceProps) {
  const [running, setRunning] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [latestStep, setLatestStep] = useState<ProgressStepEvent>();
  const [query, setQuery] = useState(
    store.profile.targetRoles[0] ||
      store.profile.experiences[0]?.role ||
      store.profile.skills.slice(0, 2).join(" ") ||
      "",
  );
  const [error, setError] = useState<string | null>(null);
  const [selectedOfferId, setSelectedOfferId] = useState<string | null>(store.offers[0]?.id ?? null);
  const [companyScale, setCompanyScale] = useState<CompanyScale>("all");
  const [detailTab, setDetailTab] = useState<DetailTab>("resume");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const autoTriggeredRef = useRef(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const hasData = Boolean(
    store.profile.name ||
      store.profile.experiences.length ||
      store.profile.facts.length ||
      store.materials.some((m) => m.enabled),
  );

  useEffect(() => {
    if (!running) {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const handleAutoHunt = useCallback(async () => {
    if (!hasData || running || !query.trim()) return;
    setError(null);
    setRunning(true);
    setLatestStep(undefined);

    try {
      await streamPostSse<{
        report: OfferHuntReport | null;
        summary: RunSummary;
        store?: OfferHuntDatabase;
      }>(
        "/api/hunt",
        { companyScale, searchQuery: query.trim() },
        {
          onTrace(ev) {
            setLatestStep(ev as ProgressStepEvent);
          },
          onResult(data) {
            if (data.store) {
              onStoreUpdated(data.store);
              const chosen = data.report?.discoveredOffers[0];
              const first =
                data.store.offers.find(
                  (item) => item.sourceUrl === chosen?.sourceUrl && item.role === chosen?.role,
                ) ?? data.store.offers[0];
              setSelectedOfferId(first?.id ?? null);
              setDetailTab("resume");
              if (first?.aestheticDna.primaryColor) {
                applyMaterialDynamicSeed(first.aestheticDna.primaryColor);
              }
            }
          },
          onError(msg) {
            setError(msg);
          },
        },
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "抓取失败");
    } finally {
      setRunning(false);
    }
  }, [hasData, running, companyScale, query, onStoreUpdated]);

  useEffect(() => {
    if (autoTriggeredRef.current) return;
    autoTriggeredRef.current = true;
    if (hasData && !store.offers.length && query.trim()) void handleAutoHunt();
  }, [hasData, store.offers.length, query, handleAutoHunt]);

  const offers: StoredOfferRecord[] = store.offers;
  const selectedOffer = offers.find((o) => o.id === selectedOfferId) ?? offers[0] ?? null;

  async function copyText(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  }

  function exportCsv() {
    const headers = ["状态", "公司", "岗位或方向", "来源", "参考匹配度", "原页面", "备注"];
    const stageMap = Object.fromEntries(STAGES.map((s) => [s.id, s.label]));
    const esc = (v: string) => `"${(v ?? "").replace(/"/g, '""')}"`;
    const rows = offers.map((o) => [
      stageMap[o.stage] ?? o.stage,
      o.company,
      o.role,
      sourceLabel(o),
      String(o.matchScore),
      o.sourceUrl,
      o.notes,
    ]);
    const csv = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "OfferHunt-投递清单.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-3">
      <form
        className="flex flex-wrap items-center gap-3 rounded-[18px] bg-white p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void handleAutoHunt();
        }}
      >
        <input
          name="query"
          aria-label="搜索岗位"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          disabled={running}
          placeholder="输入岗位或关键词…"
          className="min-w-0 flex-1 basis-60 rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-4 py-2.5 text-sm"
        />
        <div
          role="group"
          aria-label="公司规模"
          className="inline-flex items-center rounded-full bg-[var(--md-sys-color-surface-container-low)] p-0.5"
        >
          {SCALE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={running}
              aria-pressed={companyScale === opt.id}
              onClick={() => setCompanyScale(opt.id)}
              className="rounded-full px-3 py-2 text-[13px] font-medium hover:text-[var(--md-sys-color-primary)] aria-pressed:bg-[var(--md-sys-color-primary-container)] aria-pressed:text-[var(--md-sys-color-on-primary-container)]"
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {offers.length > 0 && (
            <md-icon-button type="button" aria-label="导出投递清单 CSV" onClick={exportCsv}>
              <span className="material-symbols-rounded">download</span>
            </md-icon-button>
          )}
          <button
            type="submit"
            disabled={running || !hasData || !query.trim()}
            className="rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {running ? `检索中 ${elapsedSec}s` : companyScale === "all" ? "找岗位" : "找公司"}
          </button>
        </div>
      </form>
      {companyScale !== "all" && (
        <p className="px-3 text-[13px] text-[var(--md-sys-color-on-surface-variant)]">
          按规模筛选会混合实时岗位与多行业公司线索，是否在招请以来源页为准。
        </p>
      )}
      {error && (
        <p role="alert" className="px-3 text-sm text-[var(--md-sys-color-error)]">
          {error}
        </p>
      )}
      {running && (
        <div role="status" className="gemini-spark-box" data-active="true">
          <div className="flex items-center gap-3 rounded-[inherit] bg-white px-4 py-3 text-sm">
            <md-linear-progress indeterminate className="w-20 shrink-0" />
            {latestStep?.label || "正在检索…"}
          </div>
        </div>
      )}
      {!offers.length ? (
        !running && (
          <p className="py-20 text-center text-sm text-[var(--md-sys-color-on-surface-variant)]">
            {hasData ? "输入目标岗位，查找招聘信息和潜在公司。" : "请先在「建档」里添加经历或上传简历。"}
          </p>
        )
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="max-h-52 space-y-1.5 overflow-y-auto lg:col-span-3 lg:max-h-[calc(100dvh-170px)]">
            {offers.map((offer) => {
              const active = offer.id === selectedOffer?.id;
              const stageLabel = STAGES.find((s) => s.id === offer.stage)?.label;
              return (
                <button
                  key={offer.id}
                  aria-pressed={active}
                  type="button"
                  onClick={() => {
                    setSelectedOfferId(offer.id);
                    applyMaterialDynamicSeed(offer.aestheticDna.primaryColor);
                  }}
                  className={`relative block w-full overflow-hidden rounded-xl px-3.5 py-3 text-left transition-colors ${
                    active
                      ? "bg-[var(--md-sys-color-primary-container)]/55 ring-1.5 ring-[var(--md-sys-color-primary)]"
                      : "bg-[var(--md-sys-color-surface-container-lowest)] hover:bg-[var(--md-sys-color-surface-container-low)]"
                  }`}
                >
                  <md-ripple />
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: offer.aestheticDna.primaryColor }}
                      />
                      <span className="truncate text-[13px] font-semibold text-[var(--md-sys-color-on-surface)]">
                        {offer.company}
                      </span>
                    </span>
                    <span className="font-code shrink-0 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
                      {stageLabel}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 pl-4.5">
                    <span className="truncate text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
                      {offer.role}
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
                      {sourceLabel(offer)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {selectedOffer && (
            <div className="min-w-0 rounded-[20px] bg-white p-3 [overflow-wrap:anywhere] sm:p-5 lg:col-span-9">
              <h2 className="text-lg font-semibold">
                {selectedOffer.company}　{selectedOffer.role}
              </h2>
              <div className="mb-4 mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-[var(--md-sys-color-on-surface-variant)]">
                {selectedOffer.sourceKind === "posting" ? (
                  <span>
                    {[
                      sourceLabel(selectedOffer),
                      selectedOffer.sector,
                      selectedOffer.region,
                      selectedOffer.location,
                      selectedOffer.salary,
                    ]
                      .filter(Boolean)
                      .join("　")}
                  </span>
                ) : (
                  <span>
                    {[
                      selectedOffer.sourceKind === "lead"
                        ? "公司线索，尚未确认在招"
                        : "历史记录，招聘状态待核实",
                      selectedOffer.sector,
                      selectedOffer.region,
                    ]
                      .filter(Boolean)
                      .join("　")}
                  </span>
                )}
                <a
                  href={selectedOffer.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[var(--md-sys-color-primary)] hover:underline"
                >
                  {selectedOffer.sourceKind === "posting" ? "招聘原文" : "查看来源"}
                  <span aria-hidden="true" className="material-symbols-rounded" style={{ fontSize: 15 }}>
                    open_in_new
                  </span>
                </a>
              </div>
              {(selectedOffer.jdHighlights.length > 0 ||
                selectedOffer.missingGaps.length > 0 ||
                selectedOffer.tailoredResume.adaptationNotes.length > 0) && (
                <details key={selectedOffer.id} className="mb-4 text-[13px] leading-relaxed">
                  <summary className="cursor-pointer font-medium text-[var(--md-sys-color-primary)] hover:underline">
                    查看匹配分析与简历调整
                  </summary>
                  {[
                    {
                      title: selectedOffer.sourceKind === "posting" ? "岗位要求" : "参考方向",
                      items: selectedOffer.jdHighlights,
                    },
                    { title: "经验缺口", items: selectedOffer.missingGaps },
                    { title: "简历调整", items: selectedOffer.tailoredResume.adaptationNotes },
                  ].map(
                    ({ title, items }) =>
                      items.length > 0 && (
                        <section key={title} className="mt-3">
                          <h3 className="font-semibold">{title}</h3>
                          <ul className="list-disc space-y-1 pl-5">
                            {items.map((item, i) => (
                              <li key={i}>{item}</li>
                            ))}
                          </ul>
                        </section>
                      ),
                  )}
                </details>
              )}
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center rounded-full bg-[var(--md-sys-color-surface-container-low)] p-0.5">
                    {(
                      [
                        { id: "resume", label: "简历" },
                        { id: "boss", label: "打招呼" },
                        { id: "email", label: "邮件" },
                        ...(store.latestPlaybook ? [{ id: "playbook" as const, label: "攻略" }] : []),
                      ] as const
                    ).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setDetailTab(t.id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                          detailTab === t.id
                            ? "bg-[var(--md-sys-color-surface-container-lowest)] text-[var(--md-sys-color-on-surface)] shadow-xs"
                            : "text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
                        }`}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <select
                    aria-label="投递状态"
                    value={selectedOffer.stage}
                    onChange={(e) =>
                      onUpdateOffer(selectedOffer.id, { stage: e.target.value as OfferStage })
                    }
                    className="rounded-full bg-[var(--md-sys-color-surface-container-low)] px-3 py-1.5 text-xs font-medium text-[var(--md-sys-color-on-surface)] focus:ring-1.5 focus:ring-[var(--md-sys-color-primary)] focus:outline-none"
                  >
                    {STAGES.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.label}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    aria-label="移除该岗位"
                    onClick={() => {
                      if (window.confirm(`移除${selectedOffer.company}的这条投递记录？`))
                        void onDeleteOffer(selectedOffer.id);
                    }}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-error-container)] hover:text-[var(--md-sys-color-error)]"
                  >
                    <span className="material-symbols-rounded text-[18px]">delete</span>
                  </button>

                  {detailTab === "resume" ? (
                    <>
                      <ResumeEvidence
                        scope="hunt"
                        store={store}
                        snapshot={selectedOffer.evidence}
                        markdown={selectedOffer.tailoredResume.markdown}
                      />
                      <md-filled-button onClick={() => iframeRef.current?.contentWindow?.print()}>
                        <span slot="icon" className="material-symbols-rounded text-[18px]">
                          print
                        </span>
                        PDF
                      </md-filled-button>
                    </>
                  ) : detailTab === "boss" || detailTab === "email" ? (
                    <md-filled-tonal-button
                      onClick={() =>
                        copyText(
                          `${detailTab}-${selectedOffer.id}`,
                          detailTab === "boss"
                            ? selectedOffer.outreach.bossGreeting
                            : `Subject: ${selectedOffer.outreach.coldEmailSubject}\n\n${selectedOffer.outreach.coldEmailBody}`,
                        )
                      }
                    >
                      <span slot="icon" className="material-symbols-rounded text-[17px]">
                        {copiedKey === `${detailTab}-${selectedOffer.id}` ? "check" : "content_copy"}
                      </span>
                      {copiedKey === `${detailTab}-${selectedOffer.id}` ? "已复制" : "复制"}
                    </md-filled-tonal-button>
                  ) : null}
                </div>
              </div>

              {detailTab === "resume" ? (
                <>
                  <WebsiteStyle
                    key={selectedOffer.id}
                    offer={selectedOffer}
                    onStoreUpdated={onStoreUpdated}
                  />
                  <iframe
                    ref={iframeRef}
                    title={`定制简历-${selectedOffer.company}`}
                    srcDoc={selectedOffer.tailoredResume.html}
                    className="h-[calc(100vh-168px)] min-h-[540px] w-full rounded-[16px] border border-[var(--md-sys-color-outline-variant)]/60 bg-white"
                  />
                </>
              ) : detailTab === "boss" ? (
                <div className="space-y-4">
                  <div className="min-h-[260px] rounded-[18px] bg-[var(--md-sys-color-surface-container-low)] p-6 text-sm leading-relaxed text-[var(--md-sys-color-on-surface)]">
                    {selectedOffer.outreach.bossGreeting}
                  </div>
                  <input
                    type="text"
                    defaultValue={selectedOffer.notes}
                    key={selectedOffer.id}
                    onBlur={(e) => onUpdateOffer(selectedOffer.id, { notes: e.target.value })}
                    aria-label="跟进备注"
                    placeholder="跟进备注（如 HR 联系方式、一面时间）…"
                    className="w-full rounded-full bg-[var(--md-sys-color-surface-container-low)] px-4 py-2.5 text-xs text-[var(--md-sys-color-on-surface)] placeholder:text-[var(--md-sys-color-on-surface-variant)]/65 focus:ring-1.5 focus:ring-[var(--md-sys-color-primary)] focus:outline-none"
                  />
                </div>
              ) : detailTab === "email" ? (
                <div className="min-h-[300px] space-y-3 rounded-[18px] bg-[var(--md-sys-color-surface-container-low)] p-6 text-sm leading-relaxed text-[var(--md-sys-color-on-surface)]">
                  <div className="font-semibold text-[var(--md-sys-color-primary)]">
                    {selectedOffer.outreach.coldEmailSubject}
                  </div>
                  <div className="whitespace-pre-line text-[13.5px] text-[var(--md-sys-color-on-surface-variant)]">
                    {selectedOffer.outreach.coldEmailBody}
                  </div>
                </div>
              ) : store.latestPlaybook ? (
                <div className="space-y-4 rounded-[18px] bg-[var(--md-sys-color-surface-container-low)] p-6 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                  <p className="text-sm font-medium text-[var(--md-sys-color-on-surface)]">
                    {store.latestPlaybook.strategySummary}
                  </p>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {store.latestPlaybook.dailyCadence.map((c, i) => (
                      <div
                        key={i}
                        className="rounded-[14px] bg-[var(--md-sys-color-surface-container-lowest)] p-3.5"
                      >
                        <div className="font-semibold text-[var(--md-sys-color-on-surface)]">
                          {c.phase} · {c.timeWindow}
                        </div>
                        <div className="mt-1">{c.action}</div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
