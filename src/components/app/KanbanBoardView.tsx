"use client";

import { useMemo, useRef, useState } from "react";
import {
  Bookmark,
  BookOpen,
  Check,
  Copy,
  ExternalLink,
  Hand,
  Lightbulb,
  PartyPopper,
  Printer,
  Radar,
  Send,
  Table2,
  Trash2,
  Users,
  type LucideIcon,
} from "lucide-react";
import { ResumePreviewFrame } from "@/components/app/ResumePreviewFrame";
import {
  applyMaterialDynamicSeed,
  useMaterialElements,
} from "@/components/material/MaterialProvider";
import { FormField } from "@/components/ui/FormField";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import { Tab, TabList, TabPanel, Tabs } from "@/components/ui/Tabs";
import { hydrateAvatarHtml } from "@/lib/avatar-placeholder";
import { useAvatarPreviewUrl } from "@/lib/client/use-avatar-preview-url";
import type { ClientOfferHuntDatabase, OfferStage, StoredOfferRecord } from "@/lib/storage/db";

const STAGES: Array<{ id: OfferStage; label: string; dot: string; Icon: LucideIcon }> = [
  { id: "saved", label: "待投递", dot: "bg-[#747775]", Icon: Bookmark },
  { id: "greeted", label: "已发打招呼", dot: "bg-[#0b57d0]", Icon: Hand },
  { id: "applied", label: "已投官网", dot: "bg-[#65558f]", Icon: Send },
  { id: "interview", label: "面试中", dot: "bg-[#e37400]", Icon: Users },
  { id: "offer", label: "拿到 Offer", dot: "bg-[#146c2e]", Icon: PartyPopper },
];

interface KanbanBoardViewProps {
  store: ClientOfferHuntDatabase;
  onUpdateOffer: (id: string, patch: { stage?: OfferStage; notes?: string }) => Promise<void>;
  onDeleteOffer: (id: string) => Promise<void>;
  onGoToRadar: () => void;
}

const KANBAN_BOARD_MATERIAL_ELEMENTS = [
  "md-filled-button",
  "md-filled-tonal-button",
  "md-outlined-button",
  "md-icon-button",
  "md-ripple",
] as const;

export function KanbanBoardView({
  store,
  onUpdateOffer,
  onDeleteOffer,
  onGoToRadar,
}: KanbanBoardViewProps) {
  useMaterialElements(KANBAN_BOARD_MATERIAL_ELEMENTS);
  const [selectedId, setSelectedId] = useState<string | null>(store.offers[0]?.id ?? null);
  const [tab, setTab] = useState<"board" | "playbook">("board");
  const [detailTab, setDetailTab] = useState<"resume" | "boss" | "email">("resume");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const announcePolite = useAnnounce("polite");

  const selected: StoredOfferRecord | null =
    store.offers.find((o) => o.id === selectedId) ?? store.offers[0] ?? null;
  const avatarPreviewUrl = useAvatarPreviewUrl(store.profile.avatarUrl);
  const selectedPreviewHtml = useMemo(
    () =>
      selected ? hydrateAvatarHtml(selected.tailoredResume.html, avatarPreviewUrl) : "",
    [selected, avatarPreviewUrl],
  );

  async function copyText(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    announcePolite(key.includes("-boss-") ? "已复制打招呼语" : "已复制直投邮件");
    setTimeout(() => setCopiedKey(null), 1600);
  }

  function exportAllCsv() {
    const headers = ["投递状态", "公司", "岗位", "推荐度", "渠道", "原页面", "个人备注"];
    const stageMap = Object.fromEntries(STAGES.map((s) => [s.id, s.label]));
    const esc = (v: string) => `"${(v ?? "").replace(/"/g, '""')}"`;
    const rows = store.offers.map((o) => [
      stageMap[o.stage] ?? o.stage,
      o.company,
      o.role,
      String(o.matchScore),
      o.outreach.applyChannel,
      o.sourceUrl,
      o.notes,
    ]);
    const csv = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "OfferHunt-海投看板进度.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  if (store.offers.length === 0) {
    return (
      <div className="flex min-h-[460px] flex-col items-center justify-center rounded-[24px] border border-dashed border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] p-10 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]">
          <Radar className="size-7" />
        </div>
        <h3 className="mt-4 text-base font-semibold text-[var(--md-sys-color-on-surface)]">
          你的海投看板还是空的
        </h3>
        <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
          去「全网猎 Offer 雷达」抓一波岗位后，每家公司的官网审美、定制版 A4 简历和打招呼话术都会自动存进这个看板，随时管理投递进度。
        </p>
        <div className="mt-5">
          <md-filled-button onClick={onGoToRadar}>
            <span slot="icon" className="inline-flex items-center">
              <Radar className="size-4" />
            </span>
            去全网猎 Offer 雷达
          </md-filled-button>
        </div>
      </div>
    );
  }

  return (
    <Tabs value={tab} onValueChange={setTab}>
      <div className="space-y-3.5">
        {/* Borderless single-row toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabList
            aria-label="看板视图"
            className="flex items-center gap-1 rounded-full bg-[var(--md-sys-color-surface-container-low)] p-1"
          >
            <Tab
              value="board"
              className={`relative inline-flex items-center gap-1.5 overflow-hidden rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                tab === "board"
                  ? "bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]"
                  : "text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
              }`}
            >
              <md-ripple />
              投递看板 ({store.offers.length})
            </Tab>
            <Tab
              value="playbook"
              className={`relative inline-flex items-center gap-1.5 overflow-hidden rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                tab === "playbook"
                  ? "bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]"
                  : "text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
              }`}
            >
              <md-ripple />
              海投攻略
            </Tab>
          </TabList>

          <md-outlined-button onClick={exportAllCsv}>
            <span slot="icon" className="inline-flex items-center">
              <Table2 className="size-4" />
            </span>
            导出 CSV
          </md-outlined-button>
        </div>

        <TabPanel value="board">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* Left: Pipeline List */}
          <div className="space-y-3 xl:col-span-4">
            {STAGES.map((st) => {
              const items = store.offers.filter((o) => o.stage === st.id);
              if (items.length === 0) return null;
              return (
                <div
                  key={st.id}
                  className="overflow-hidden rounded-[24px] bg-[var(--md-sys-color-surface-container-lowest)] shadow-xs"
                >
                  <div className="flex items-center justify-between border-b border-[var(--md-sys-color-outline-variant)]/60 px-4 py-3">
                    <div className="flex items-center gap-2 text-xs font-semibold text-[var(--md-sys-color-on-surface)]">
                      <span className={`h-2.5 w-2.5 rounded-full ${st.dot}`} />
                      <span>{st.label}</span>
                    </div>
                    <span className="rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
                      {items.length}
                    </span>
                  </div>
                  <div className="space-y-1 p-2">
                    {items.map((item) => {
                      const active = selected?.id === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-current={active ? "true" : undefined}
                          onClick={() => {
                            setSelectedId(item.id);
                            applyMaterialDynamicSeed(item.aestheticDna.primaryColor);
                          }}
                          className={`relative flex w-full items-start justify-between gap-3 overflow-hidden rounded-[18px] px-3.5 py-3 text-left transition-all ${
                            active
                              ? "bg-[var(--md-sys-color-primary-container)]/50 ring-2 ring-[var(--md-sys-color-primary)]"
                              : "hover:bg-[var(--md-sys-color-surface-container-low)]"
                          }`}
                        >
                          <md-ripple />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-black/10"
                                style={{ backgroundColor: item.aestheticDna.primaryColor }}
                              />
                              <span className="truncate text-sm font-semibold text-[var(--md-sys-color-on-surface)]">
                                {item.company}
                              </span>
                            </div>
                            <div className="mt-0.5 truncate text-xs text-[var(--md-sys-color-on-surface-variant)]">
                              {item.role}
                            </div>
                            {item.notes && (
                              <div className="mt-1 truncate text-[11px] text-[var(--md-sys-color-on-surface-variant)]/80">
                                备注：{item.notes}
                              </div>
                            )}
                          </div>
                          <span className="shrink-0 rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--md-sys-color-on-surface-variant)]">
                            {item.matchScore} 分
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right: Unified Hero-first Offer Detail Studio */}
          {selected && (
            <div className="rounded-[24px] bg-[var(--md-sys-color-surface-container-lowest)] p-4 shadow-xs xl:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate text-sm font-semibold text-[var(--md-sys-color-on-surface)]">
                      {selected.company} · {selected.role}
                    </h3>
                    <a
                      href={selected.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`查看 ${selected.company} ${selected.role} 原链接（在新窗口打开）`}
                      className="compact-target-tight gap-0.5 rounded-md text-[11px] font-medium text-[var(--md-sys-color-primary)] hover:underline"
                    >
                      原链接
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
                    {selected.location} · {selected.salary || "薪资面议"}
                  </p>
                </div>
                <md-icon-button
                  aria-label="从看板移除"
                  onClick={() => onDeleteOffer(selected.id)}
                >
                  <Trash2 className="size-4 text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-error)]" />
                </md-icon-button>
              </div>

              {/* Compact inline Stage + Notes row */}
              <div className="flex flex-wrap items-center gap-1.5 border-y border-[var(--md-sys-color-outline-variant)]/50 py-2.5">
                {STAGES.map((st) => {
                  const active = selected.stage === st.id;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onUpdateOffer(selected.id, { stage: st.id })}
                      className={`compact-target relative gap-1 overflow-hidden rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                        active
                          ? "bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)]"
                          : "bg-[var(--md-sys-color-surface-container-low)] text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container)]"
                      }`}
                    >
                      <md-ripple />
                      <st.Icon className="size-3.5" aria-hidden="true" />
                      {st.label}
                    </button>
                  );
                })}
                <FormField
                  label="投递备注"
                  layout="inline"
                  className="min-w-[200px] flex-1"
                  labelClassName="shrink-0 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]"
                >
                  {(controlProps) => (
                    <input
                      {...controlProps}
                      type="text"
                      defaultValue={selected.notes}
                      key={selected.id}
                      onBlur={(e) => onUpdateOffer(selected.id, { notes: e.target.value })}
                      placeholder="HR 微信、一面时间…"
                      className="min-w-0 flex-1 rounded-full border border-[var(--app-color-input-border)] bg-[var(--md-sys-color-surface-container-low)] px-3.5 py-1 text-[11px] text-[var(--md-sys-color-on-surface)] placeholder:text-[var(--app-color-text-muted)] focus:border-[var(--app-color-input-border-focus)] focus:bg-[var(--md-sys-color-surface-container-lowest)] focus:ring-1 focus:ring-[var(--app-color-input-border-focus)]"
                    />
                  )}
                </FormField>
              </div>

              {/* Tabbed Content Bar (Resume first!) */}
              <Tabs value={detailTab} onValueChange={setDetailTab}>
                <div className="my-3 flex flex-wrap items-center justify-between gap-2">
                  <TabList
                    aria-label="岗位详情"
                    className="inline-flex items-center rounded-full bg-[var(--md-sys-color-surface-container-low)] p-0.5"
                  >
                    {(
                      [
                        { id: "resume", label: "定制简历" },
                        { id: "boss", label: "打招呼语" },
                        { id: "email", label: "直投邮件" },
                      ] as const
                    ).map((t) => (
                      <Tab
                        key={t.id}
                        value={t.id}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                          detailTab === t.id
                            ? "bg-[var(--md-sys-color-surface-container-lowest)] text-[var(--md-sys-color-on-surface)] shadow-xs"
                            : "text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
                        }`}
                      >
                        {t.label}
                      </Tab>
                    ))}
                  </TabList>

                  {detailTab === "resume" ? (
                    <div className="flex items-center gap-1.5">
                      <md-outlined-button
                        onClick={() => {
                          const standaloneHtml = hydrateAvatarHtml(
                            selected.tailoredResume.html,
                            store.profile.avatarUrl,
                          );
                          const blob = new Blob([standaloneHtml], {
                            type: "text/html;charset=utf-8",
                          });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement("a");
                          a.href = url;
                          a.download = `定制简历-${selected.company}.html`;
                          a.click();
                          URL.revokeObjectURL(url);
                        }}
                      >
                        HTML
                      </md-outlined-button>
                      <md-filled-button onClick={() => iframeRef.current?.contentWindow?.print()}>
                        <span slot="icon" className="inline-flex items-center">
                          <Printer className="size-4" />
                        </span>
                        PDF
                      </md-filled-button>
                    </div>
                  ) : (
                    <md-filled-tonal-button
                      onClick={() =>
                        copyText(
                          `kb-${detailTab}-${selected.id}`,
                          detailTab === "boss"
                            ? selected.outreach.bossGreeting
                            : `Subject: ${selected.outreach.coldEmailSubject}\n\n${selected.outreach.coldEmailBody}`
                        )
                      }
                    >
                      <span slot="icon" className="inline-flex items-center">
                        {copiedKey === `kb-${detailTab}-${selected.id}` ? (
                          <Check className="size-4" />
                        ) : (
                          <Copy className="size-4" />
                        )}
                      </span>
                      {copiedKey === `kb-${detailTab}-${selected.id}` ? "已复制" : "复制"}
                    </md-filled-tonal-button>
                  )}
                </div>

                <TabPanel value="resume">
                  <ResumePreviewFrame
                    iframeRef={iframeRef}
                    title={`已存档定制简历-${selected.company}`}
                    srcDoc={selectedPreviewHtml}
                    className="h-[calc(100vh-276px)] min-h-[480px] w-full rounded-[16px] border border-[var(--md-sys-color-outline-variant)]/70 bg-white"
                  />
                </TabPanel>
                <TabPanel value="boss">
                  <div className="min-h-[300px] rounded-[18px] bg-[var(--md-sys-color-surface-container-low)] p-5 text-sm leading-relaxed text-[var(--md-sys-color-on-surface)]">
                    {selected.outreach.bossGreeting}
                  </div>
                </TabPanel>
                <TabPanel value="email">
                  <div className="min-h-[300px] space-y-3 rounded-[18px] bg-[var(--md-sys-color-surface-container-low)] p-5 text-sm leading-relaxed text-[var(--md-sys-color-on-surface)]">
                    <div className="font-semibold text-[var(--md-sys-color-primary)]">
                      {selected.outreach.coldEmailSubject}
                    </div>
                    <div className="whitespace-pre-line text-[13.5px] text-[var(--md-sys-color-on-surface-variant)]">
                      {selected.outreach.coldEmailBody}
                    </div>
                  </div>
                </TabPanel>
              </Tabs>
            </div>
          )}
        </div>
        </TabPanel>

        <TabPanel value="playbook">
          {store.latestPlaybook ? (
        <div className="space-y-5 rounded-[24px] bg-[var(--md-sys-color-surface-container-lowest)] p-6 shadow-xs">
          <div className="rounded-r-[20px] border-l-[3px] border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-surface-container-low)] p-4">
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--md-sys-color-primary)]">
              <Lightbulb className="size-4" />
              批量海投核心思路
            </div>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--md-sys-color-on-surface)]">
              {store.latestPlaybook.strategySummary}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
            {store.latestPlaybook.dailyCadence.map((c, i) => (
              <div
                key={i}
                className="rounded-[20px] bg-[var(--md-sys-color-surface-container-low)] p-4 text-xs"
              >
                <div className="font-code inline-flex items-center gap-1 rounded-full bg-[var(--md-sys-color-primary-container)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-primary-container)]">
                  {c.timeWindow}
                </div>
                <div className="mt-2 font-semibold text-[var(--md-sys-color-on-surface)]">
                  {c.phase}
                </div>
                <p className="mt-1.5 leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                  {c.action}
                </p>
              </div>
            ))}
          </div>
          <div className="space-y-3">
            {store.latestPlaybook.channelTactics.map((ct, i) => (
              <div
                key={i}
                className="rounded-[20px] bg-[var(--md-sys-color-surface-container-low)] p-4 text-xs"
              >
                <div className="font-semibold text-[var(--md-sys-color-on-surface)]">
                  {ct.channel}
                </div>
                <p className="mt-1.5 text-[var(--md-sys-color-on-surface-variant)]">
                  省力技巧：{ct.automationTip}
                </p>
                <p className="mt-1 text-[var(--md-sys-color-error)]">
                  注意避坑：{ct.antiSpamRule}
                </p>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex min-h-[320px] flex-col items-center justify-center rounded-[24px] border border-dashed border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] p-10 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--md-sys-color-surface-container-low)] text-[var(--md-sys-color-on-surface-variant)]">
            <BookOpen className="size-6" />
          </div>
          <p className="mt-3 text-xs text-[var(--md-sys-color-on-surface-variant)]">
            暂无海投攻略，先去雷达抓取一波岗位即可自动生成。
          </p>
        </div>
      )}
        </TabPanel>
      </div>
    </Tabs>
  );
}
