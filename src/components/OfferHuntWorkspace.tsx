"use client";

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type RefObject,
} from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePenLine,
  GripVertical,
  Printer,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  applyMaterialDynamicSeed,
  useMaterialElements,
} from "@/components/material/MaterialProvider";
import { DeferredMotionConfig } from "@/components/app/DeferredMotionConfig";
import { ImportJdDrawer } from "@/components/app/ImportJdDrawer";
import { ResumeEvidence } from "@/components/app/ResumeEvidence";
import { ResumePreviewFrame } from "@/components/app/ResumePreviewFrame";
import { WebsiteStyle } from "@/components/app/WebsiteStyle";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { AgentStageTimeline, type AgentStageItem } from "@/components/ui/AgentStageTimeline";
import { DinoRunnerGame } from "@/components/ui/DinoRunnerGame";
import { ElapsedTimer } from "@/components/ui/ElapsedTimer";
import { AccessibleInput, AccessibleSelect } from "@/components/ui/FormField";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import { Tab, TabList, TabPanel, Tabs } from "@/components/ui/Tabs";
import { TactileStepSlider, type StepSliderOption } from "@/components/ui/TactileStepSlider";
import {
  buildMailtoUrl,
  buildStandardResumeFilename,
  toOnlineFormPlainText,
} from "@/lib/job-platforms";
import { hydrateAvatarHtml } from "@/lib/avatar-placeholder";
import { useAvatarPreviewUrl } from "@/lib/client/use-avatar-preview-url";
import { useAbortableStreams } from "@/lib/client/use-abortable-streams";
import { isAbortError, streamPostSse } from "@/lib/sse";
import type { UserTier } from "@/lib/security/tiers";
import type {
  ClientOfferHuntDatabase,
  ClientOfferRecord,
  OfferStage,
  StoredOfferRecord,
} from "@/lib/storage/db";
import {
  applyStoreMutation,
  type StoreMutationResult,
  type StoreUpdater,
} from "@/lib/store-mutations";
import { trackEvent } from "@/lib/telemetry/client";
import type { ProgressStepEvent } from "@/lib/types";

type CompanyScale = "all" | "startup" | "bigtech";
type DetailTab = "resume" | "boss" | "email" | "playbook";
type OfferControlKind = "card" | "up" | "down" | "stage";

const SCALE_OPTIONS: readonly StepSliderOption<CompanyScale>[] = [
  { id: "startup", label: "小而美", emoji: "🌱", hint: "初创 / 独立团队，节奏快、直接聊老板" },
  { id: "all", label: "全都要", emoji: "🧭", hint: "不限体量，优先匹配真实在招岗位" },
  { id: "bigtech", label: "大厂系", emoji: "🏛️", hint: "头部大厂 / 独角兽，背书强、体系全" },
];

const STAGES: readonly {
  id: OfferStage;
  label: string;
  emoji: string;
  nextAction?: string;
  nextStage?: OfferStage;
  nextTab?: DetailTab;
}[] = [
  { id: "saved", label: "待投递", emoji: "📌", nextAction: "去打招呼", nextStage: "greeted", nextTab: "boss" },
  { id: "greeted", label: "已打招呼", emoji: "👋", nextAction: "去发邮件 / 投官网", nextStage: "applied", nextTab: "email" },
  { id: "applied", label: "已投官网", emoji: "🚀", nextAction: "推进到面试", nextStage: "interview", nextTab: "playbook" },
  { id: "interview", label: "面试中", emoji: "🎤", nextAction: "拿到 Offer", nextStage: "offer" },
  { id: "offer", label: "已拿 Offer", emoji: "🎉" },
];

const CONFETTI_PIECES = [
  { x: -70, y: -48, r: -35, color: "#4285f4" },
  { x: -40, y: -65, r: 25, color: "#ea4335" },
  { x: -12, y: -74, r: -18, color: "#fbbc05" },
  { x: 18, y: -70, r: 40, color: "#34a853" },
  { x: 48, y: -58, r: -30, color: "#9b72cb" },
  { x: 75, y: -42, r: 22, color: "#4285f4" },
  { x: -55, y: -32, r: 15, color: "#34a853" },
  { x: 58, y: -28, r: -24, color: "#fbbc05" },
] as const;

function formatShortTime(ts?: number): string {
  if (!ts) return "";
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

const STAGE_DISPLAY_ORDER: readonly OfferStage[] = [
  "offer",
  "interview",
  "applied",
  "greeted",
  "saved",
];

export const ORDERED_STAGE_OPTIONS = STAGE_DISPLAY_ORDER.map(
  (stageId) => STAGES.find((s) => s.id === stageId)!,
);

export const HUNT_STOPPED_ANNOUNCEMENT = "已停止岗位搜索";

export function formatHuntCompletionAnnouncement(discoveredCount: number): string {
  const count = Number.isFinite(discoveredCount) ? Math.max(0, Math.floor(discoveredCount)) : 0;
  if (count > 0) {
    return `岗位搜索已完成，共发现 ${count} 个匹配机会`;
  }
  return "岗位搜索已完成，未找到匹配岗位";
}

export function sortOffersByOrderAndTime<T extends StoredOfferRecord>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => {
    const aHasOrder = typeof a.sortOrder === "number";
    const bHasOrder = typeof b.sortOrder === "number";
    if (aHasOrder && bHasOrder && a.sortOrder !== b.sortOrder) {
      return a.sortOrder! - b.sortOrder!;
    }
    const aTime = a.updatedAt || a.savedAt || 0;
    const bTime = b.updatedAt || b.savedAt || 0;
    if (aHasOrder !== bHasOrder) {
      // Newly added offers without custom sortOrder stay on top if newer than any reordered item
      return aHasOrder ? 1 : -1;
    }
    return bTime - aTime;
  });
}

function sourceLabel(offer: StoredOfferRecord) {
  if (offer.sourceKind === "posting") {
    return offer.source
      .replace(/ Live (API|Feed)$/, "")
      .replace(/ RSS$/, "")
      .replace("Greenhouse 官方招聘板", "Greenhouse");
  }
  return offer.sourceKind === "lead" ? "公司线索" : "待核实";
}

export function extractOfferEmail(offer: StoredOfferRecord): string | null {
  const hay = [
    ...offer.jdHighlights,
    ...(offer.outreach.greetingSteps ?? []),
    ...(offer.outreach.applySteps ?? []),
    offer.outreach.applyChannel,
  ].join(" ");
  const m = hay.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return m ? m[0] : null;
}

function renderActionableStep(text: string) {
  const tokenRe = /(https?:\/\/[^\s)）\]】"'<>]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
  const parts = text.split(tokenRe);
  return parts.map((part, idx) => {
    if (/^https?:\/\//i.test(part)) {
      const cleaned = part.replace(/[.,。，;；)）\]】]+$/, "");
      return (
        <a
          key={idx}
          href={cleaned}
          target="_blank"
          rel="noreferrer"
          aria-label={`${cleaned}（在新窗口打开）`}
          className="font-medium text-[var(--md-sys-color-primary)] underline underline-offset-2"
        >
          {cleaned}
        </a>
      );
    }
    if (/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(part)) {
      return (
        <a
          key={idx}
          href={`mailto:${part}`}
          className="font-medium text-[var(--md-sys-color-primary)] underline underline-offset-2"
        >
          {part}
        </a>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

interface OfferSearchBarProps {
  initialQuery: string;
  hasData: boolean;
  running: boolean;
  importJdOpen: boolean;
  importJdDrawerId: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onToggleImportJd: () => void;
  onSubmit: (searchQuery: string, companyScale: CompanyScale) => void;
}

export const OfferSearchBar = memo(function OfferSearchBar({
  initialQuery,
  hasData,
  running,
  importJdOpen,
  importJdDrawerId,
  searchInputRef,
  onToggleImportJd,
  onSubmit,
}: OfferSearchBarProps) {
  const [query, setQuery] = useState(initialQuery);
  const [companyScale, setCompanyScale] = useState<CompanyScale>("all");

  return (
    <form
      className="flex flex-wrap items-center gap-2.5 rounded-[18px] bg-white p-3 sm:gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(query, companyScale);
      }}
    >
      <AccessibleInput
        ref={searchInputRef}
        name="query"
        aria-label="搜索岗位"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        disabled={running}
        placeholder="留空按素材自动开猎，或输入指定岗位…"
        className="min-w-0 basis-full rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3.5 py-2.5 text-sm sm:flex-1 sm:basis-60 sm:px-4"
      />
      <div className="w-full px-0.5 sm:w-auto sm:px-1">
        <TactileStepSlider
          label="公司体量"
          options={SCALE_OPTIONS}
          value={companyScale}
          disabled={running}
          onChange={setCompanyScale}
        />
      </div>
      <div className="flex w-full items-center justify-between gap-2 sm:ml-auto sm:w-auto sm:justify-end sm:gap-1.5">
        <button
          type="button"
          disabled={!hasData || running}
          aria-expanded={importJdOpen}
          aria-controls={importJdOpen ? importJdDrawerId : undefined}
          onClick={onToggleImportJd}
          title="粘贴外部岗位 JD 或 Ctrl+V 截图一键定制"
          className={`inline-flex h-10 shrink-0 items-center gap-1 rounded-full px-3.5 text-xs font-medium transition-colors disabled:opacity-45 sm:h-9 sm:px-3 ${
            importJdOpen
              ? "bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]"
              : "bg-[var(--md-sys-color-surface-container-low)]/75 text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-on-surface)] sm:bg-transparent"
          }`}
        >
          <span>+ 贴 JD</span>
        </button>
        <button
          type="submit"
          disabled={running || !hasData}
          className="flex-1 rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2.5 text-center text-sm font-medium text-white hover:opacity-90 disabled:opacity-50 sm:flex-none"
        >
          {running ? (
            <ElapsedTimer prefix="扫描中 " suffix="s" />
          ) : companyScale === "all" ? (
            "开猎岗位"
          ) : (
            "开猎公司"
          )}
        </button>
      </div>
    </form>
  );
});

const HuntProgressPanel = memo(function HuntProgressPanel({
  traceSteps,
  onStop,
}: {
  traceSteps: ProgressStepEvent[];
  onStop: () => void;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  const scoutDone = traceSteps.filter((s) => s.badge === "抓岗");
  const styleDone = traceSteps.filter((s) => s.badge === "审美");
  const submitDone = traceSteps.find((s) => s.badge === "入库" || s.badge === "完成");
  const huntStages: AgentStageItem[] = [
    {
      id: "scout",
      role: "检索岗位",
      title: "规划检索词并搜寻在招岗位…",
      status: scoutDone.length > 0 ? "done" : "running",
      detail: scoutDone.at(-1)?.label,
    },
    {
      id: "aesthetic",
      role: "筛选匹配",
      title: "按城市与方向硬约束精选岗位…",
      status:
        styleDone.length > 0 || submitDone
          ? "done"
          : scoutDone.length > 0
            ? "running"
            : "pending",
      detail: styleDone.at(-1)?.label,
    },
    {
      id: "tailor",
      role: "整理入库",
      title: "整理岗位信息与投递入口…",
      status: submitDone
        ? "done"
        : styleDone.length > 0 || (scoutDone.length > 0 && elapsedSec >= 10)
          ? "running"
          : "pending",
      detail: submitDone?.label,
    },
  ];
  const searchedQueries = [
    ...new Set(scoutDone.map((s) => s.detail).filter((d): d is string => Boolean(d))),
  ];

  return (
    <AgentStageTimeline
      stages={huntStages}
      elapsedSec={elapsedSec}
      queries={searchedQueries}
      onStop={onStop}
    />
  );
});

export interface OfferCardProps {
  offer: StoredOfferRecord;
  active: boolean;
  isDragging: boolean;
  isDragOver: boolean;
  isTailoring: boolean;
  isFirst: boolean;
  isLast: boolean;
  prevOfferId: string | null;
  nextAfterOfferId: string | null;
  onRegisterControlRef: (offerId: string, kind: OfferControlKind, el: HTMLElement | null) => void;
  onSelect: (offerId: string, primaryColor: string) => void;
  onDragStart: (offerId: string, e: DragEvent<HTMLDivElement>) => void;
  onDragOver: (offerId: string, stage: OfferStage, e: DragEvent<HTMLDivElement>) => void;
  onDrop: (offerId: string, stage: OfferStage, e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  onStageChange: (offerId: string, currentStage: OfferStage, nextStage: OfferStage) => void;
  onMoveUp: (offerId: string, stage: OfferStage, prevOfferId: string) => void;
  onMoveDown: (offerId: string, stage: OfferStage, nextAfterOfferId: string | null) => void;
}

export const OfferCard = memo(function OfferCard({
  offer,
  active,
  isDragging,
  isDragOver,
  isTailoring,
  isFirst,
  isLast,
  prevOfferId,
  nextAfterOfferId,
  onRegisterControlRef,
  onSelect,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onStageChange,
  onMoveUp,
  onMoveDown,
}: OfferCardProps) {
  const cardRef = useCallback(
    (el: HTMLButtonElement | null) => onRegisterControlRef(offer.id, "card", el),
    [onRegisterControlRef, offer.id],
  );
  const stageRef = useCallback(
    (el: HTMLSelectElement | null) => onRegisterControlRef(offer.id, "stage", el),
    [onRegisterControlRef, offer.id],
  );
  const upRef = useCallback(
    (el: HTMLButtonElement | null) => onRegisterControlRef(offer.id, "up", el),
    [onRegisterControlRef, offer.id],
  );
  const downRef = useCallback(
    (el: HTMLButtonElement | null) => onRegisterControlRef(offer.id, "down", el),
    [onRegisterControlRef, offer.id],
  );

  const timeLabel = formatShortTime(offer.updatedAt || offer.savedAt);

  return (
    <div
      draggable
      onDragStart={(e) => onDragStart(offer.id, e)}
      onDragOver={(e) => onDragOver(offer.id, offer.stage, e)}
      onDrop={(e) => onDrop(offer.id, offer.stage, e)}
      onDragEnd={onDragEnd}
      className={`relative transition-all ${
        isDragging ? "opacity-45" : "opacity-100"
      } ${isDragOver ? "pt-1" : ""}`}
    >
      {isDragOver && (
        <div className="mb-1 h-0.5 rounded-full bg-[var(--md-sys-color-primary)]" />
      )}
      <div
        className={`rounded-2xl transition-colors lg:rounded-xl ${
          active
            ? "bg-white ring-1 ring-[var(--md-sys-color-outline-variant)]/80 lg:bg-[var(--md-sys-color-primary-container)]/55 lg:ring-[1.5px] lg:ring-[var(--md-sys-color-primary)]"
            : "bg-white hover:bg-[var(--md-sys-color-surface-container-low)] lg:bg-[var(--md-sys-color-surface-container-lowest)]"
        }`}
      >
        <button
          ref={cardRef}
          aria-pressed={active}
          type="button"
          onClick={() => onSelect(offer.id, offer.aestheticDna.primaryColor)}
          className="group relative block w-full overflow-hidden rounded-t-2xl px-3 pt-2.5 pb-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-sys-color-primary)] lg:rounded-t-xl"
        >
          <md-ripple />
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <GripVertical
                aria-hidden
                className="hidden size-3.5 shrink-0 cursor-grab text-[var(--md-sys-color-on-surface-variant)]/35 transition-opacity group-hover:text-[var(--md-sys-color-on-surface-variant)]/80 lg:block"
              />
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: offer.aestheticDna.primaryColor }}
              />
              <span className="truncate text-[14px] font-semibold text-[var(--md-sys-color-on-surface)] lg:text-[13px]">
                {offer.company}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {offer.packageReady === false && isTailoring ? (
                <span className="text-[11px] font-medium text-[var(--md-sys-color-primary)]">
                  生成中…
                </span>
              ) : (
                <span className="text-[11px] tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
                  {timeLabel}
                </span>
              )}
              <ChevronRight
                aria-hidden
                className="size-4 text-[var(--app-color-icon-muted)] lg:hidden"
              />
            </span>
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 pl-4.5 lg:pl-7">
            <span className="truncate text-xs text-[var(--md-sys-color-on-surface-variant)] lg:text-[11px]">
              {offer.role}
            </span>
            <span className="shrink-0 text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
              {offer.location || sourceLabel(offer)}
            </span>
          </div>
        </button>
        <div
          className="flex items-center justify-between gap-1.5 border-t border-[var(--md-sys-color-outline-variant)]/40 px-2.5 py-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          <AccessibleSelect
            ref={stageRef}
            aria-label={`切换「${offer.company}」所在阶段`}
            value={offer.stage}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              e.stopPropagation();
              const nextStage = e.target.value as OfferStage;
              if (nextStage === offer.stage) return;
              onStageChange(offer.id, offer.stage, nextStage);
            }}
            className="min-h-6 h-7 min-w-0 flex-1 rounded-lg bg-[var(--md-sys-color-surface-container-low)]/75 px-2 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)]"
          >
            {ORDERED_STAGE_OPTIONS.map((stageMeta) => (
              <option key={stageMeta.id} value={stageMeta.id}>
                {stageMeta.label}
              </option>
            ))}
          </AccessibleSelect>
          <div className="flex shrink-0 items-center gap-1">
            <button
              ref={upRef}
              type="button"
              disabled={isFirst}
              aria-label={`上移「${offer.company}」`}
              title="上移"
              onClick={(e) => {
                e.stopPropagation();
                if (isFirst || !prevOfferId) return;
                onMoveUp(offer.id, offer.stage, prevOfferId);
              }}
              className="inline-flex h-7 w-7 min-h-6 min-w-6 items-center justify-center rounded-lg border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-low)]/75 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container)] hover:text-[var(--md-sys-color-on-surface)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--md-sys-color-primary)] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowUp aria-hidden className="size-3.5" />
            </button>
            <button
              ref={downRef}
              type="button"
              disabled={isLast}
              aria-label={`下移「${offer.company}」`}
              title="下移"
              onClick={(e) => {
                e.stopPropagation();
                if (isLast) return;
                onMoveDown(offer.id, offer.stage, nextAfterOfferId);
              }}
              className="inline-flex h-7 w-7 min-h-6 min-w-6 items-center justify-center rounded-lg border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-low)]/75 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container)] hover:text-[var(--md-sys-color-on-surface)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--md-sys-color-primary)] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowDown aria-hidden className="size-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

interface OfferHuntWorkspaceProps {
  active?: boolean;
  store: ClientOfferHuntDatabase;
  onStoreUpdated: StoreUpdater;
  resetSignal?: number;
  userTier?: UserTier;
  websiteCaptureSupported?: boolean;
  onOpenAccountModal?: (source?: string) => void;
  onDiscussGap?: (topic: string, relatedOffer: { id: string; company: string; role: string }) => void;
  onOpenInResumeBuilder?: (resumeId: string) => void;
  focusOfferRequest?: { id: string; autoRetailor?: boolean; ts: number } | null;
  onFocusOfferConsumed?: () => void;
  onUpdateOffer: (id: string, patch: { stage?: OfferStage; notes?: string }) => Promise<void>;
  onDeleteOffer: (id: string) => Promise<void>;
}

const OFFER_HUNT_MATERIAL_ELEMENTS = ["md-ripple"] as const;

export const OfferHuntWorkspace = memo(function OfferHuntWorkspace({
  active = true,
  store,
  onStoreUpdated,
  resetSignal,
  userTier = "pro",
  websiteCaptureSupported = true,
  onOpenAccountModal,
  onDiscussGap,
  onOpenInResumeBuilder,
  focusOfferRequest,
  onFocusOfferConsumed,
  onUpdateOffer,
  onDeleteOffer,
}: OfferHuntWorkspaceProps) {
  useMaterialElements(OFFER_HUNT_MATERIAL_ELEMENTS);
  const isUltra = userTier === "ultra";
  const [running, setRunning] = useState(false);
  const [tailoringIds, setTailoringIds] = useState<string[]>([]);
  const [tailorProgress, setTailorProgress] = useState<Record<string, string>>({});
  const [tailorStartedAtById, setTailorStartedAtById] = useState<Record<string, number>>({});
  const [traceSteps, setTraceSteps] = useState<ProgressStepEvent[]>([]);
  const initialQuery = useMemo(
    () =>
      store.profile.targetRoles[0] ||
      store.profile.experiences[0]?.role ||
      store.profile.skills.slice(0, 2).join(" ") ||
      "",
    [store.profile.targetRoles, store.profile.experiences, store.profile.skills],
  );
  const [error, setError] = useState<string | null>(null);
  const [selectedOfferId, setSelectedOfferId] = useState<string | null>(store.offers[0]?.id ?? null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [draggingOfferId, setDraggingOfferId] = useState<string | null>(null);
  const [dragOverOfferId, setDragOverOfferId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<OfferStage | null>(null);
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  const [detailTab, setDetailTab] = useState<DetailTab>("resume");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [pendingDeleteOffer, setPendingDeleteOffer] = useState<StoredOfferRecord | null>(null);
  const [deletingOffer, setDeletingOffer] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [celebrateKey, setCelebrateKey] = useState<number | null>(null);
  const [importingToBuilder, setImportingToBuilder] = useState(false);
  const [importJdOpen, setImportJdOpen] = useState(false);
  const importJdDrawerId = useId();
  const autoTriggeredRef = useRef(false);
  const streams = useAbortableStreams(resetSignal);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const latestOffersRef = useRef(store.offers);
  latestOffersRef.current = store.offers;
  const draggingOfferIdRef = useRef<string | null>(null);
  const offerControlRefs = useRef<Map<string, HTMLElement>>(new Map());
  const pendingFocusRef = useRef<{
    offerId: string;
    preferred: OfferControlKind;
    fallbacks: OfferControlKind[];
  } | null>(null);
  const announcePolite = useAnnounce("polite");
  const mobileBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevMobileDetailOpenRef = useRef(mobileDetailOpen);

  const handleRegisterOfferControlRef = useCallback(
    (offerId: string, kind: OfferControlKind, el: HTMLElement | null) => {
      const key = `${offerId}:${kind}`;
      if (el) {
        offerControlRefs.current.set(key, el);
      } else {
        offerControlRefs.current.delete(key);
      }
    },
    [],
  );

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    const candidates: OfferControlKind[] = [pending.preferred, ...pending.fallbacks];
    for (const kind of candidates) {
      const el = offerControlRefs.current.get(`${pending.offerId}:${kind}`);
      if (!el || !el.isConnected) continue;
      if ((el instanceof HTMLButtonElement || el instanceof HTMLSelectElement) && el.disabled) {
        continue;
      }
      el.focus();
      pendingFocusRef.current = null;
      return;
    }
    pendingFocusRef.current = null;
  }, [store.offers]);

  useEffect(() => {
    if (prevMobileDetailOpenRef.current === mobileDetailOpen) return;
    prevMobileDetailOpenRef.current = mobileDetailOpen;

    if (mobileDetailOpen) {
      const backBtn = mobileBackButtonRef.current;
      if (backBtn && backBtn.offsetParent !== null) {
        backBtn.focus();
      }
    } else if (selectedOfferId) {
      const cardBtn = offerControlRefs.current.get(`${selectedOfferId}:card`);
      if (cardBtn && cardBtn.offsetParent !== null) {
        cardBtn.focus();
      }
    }
  }, [mobileDetailOpen, selectedOfferId]);

  const hasData = Boolean(
    store.profile.name ||
      store.profile.experiences.length ||
      store.profile.facts.length ||
      store.materials.some((m) => m.enabled),
  );

  const handleStopHunt = useCallback(() => {
    const hadActiveController = streams.has("hunt");
    streams.abort("hunt");
    if (hadActiveController) {
      announcePolite(HUNT_STOPPED_ANNOUNCEMENT);
    }
    trackEvent("hunt_aborted");
  }, [streams, announcePolite]);

  const handleToggleImportJd = useCallback(() => {
    setImportJdOpen((v) => !v);
  }, []);

  const handleAutoHunt = useCallback(
    async (searchQuery: string, companyScale: CompanyScale = "all") => {
      if (!hasData || running) return;
      const controller = streams.start("hunt");
      setError(null);
      setRunning(true);
      setTraceSteps([]);

      try {
        await streamPostSse<
          Partial<StoreMutationResult> & {
            searchSessionId?: string;
          }
        >(
          "/api/hunt",
          { companyScale, searchQuery: searchQuery.trim() },
          {
            onTrace(ev) {
              if (controller.signal.aborted) return;
              setTraceSteps((prev) => [...prev, ev as ProgressStepEvent]);
            },
            onResult(data) {
              if (controller.signal.aborted) return;
              let discoveredCount = 0;
              if (data.patch && typeof data.updatedAt === "number") {
                const result: StoreMutationResult = {
                  patch: data.patch,
                  updatedAt: data.updatedAt,
                };
                onStoreUpdated((prev) => applyStoreMutation(prev, result));
                const upsertedOffers =
                  data.patch.action === "hunt_results" ? data.patch.upsertedOffers : [];
                discoveredCount = upsertedOffers.length;
                const candidateOffers =
                  upsertedOffers.length > 0 ? upsertedOffers : latestOffersRef.current;
                const nextSessionId =
                  data.searchSessionId ??
                  candidateOffers.find((o) => o.searchSessionId)?.searchSessionId ??
                  null;
                const sessionOffers = nextSessionId
                  ? candidateOffers.filter((o) => o.searchSessionId === nextSessionId)
                  : candidateOffers;
                const first =
                  sessionOffers.find((o) => !o.isAlternate) ??
                  sessionOffers[0] ??
                  candidateOffers[0];
                setSelectedOfferId(first?.id ?? null);
                setDetailTab("resume");
                if (first?.aestheticDna.primaryColor) {
                  applyMaterialDynamicSeed(first.aestheticDna.primaryColor);
                }
              }
              announcePolite(formatHuntCompletionAnnouncement(discoveredCount));
            },
            onError(msg) {
              if (controller.signal.aborted) return;
              setError(msg);
            },
          },
          controller.signal,
        );
      } catch (e) {
        if (!isAbortError(e)) {
          setError(e instanceof Error ? e.message : "抓取失败");
        }
      } finally {
        if (streams.release("hunt", controller)) {
          setRunning(false);
        }
      }
    },
    [hasData, running, onStoreUpdated, streams, announcePolite],
  );

  const handleSearchSubmit = useCallback(
    (searchQuery: string, companyScale: CompanyScale) => {
      void handleAutoHunt(searchQuery, companyScale);
    },
    [handleAutoHunt],
  );

  useEffect(() => {
    if (!active || autoTriggeredRef.current) return;
    autoTriggeredRef.current = true;
    // Only Ultra auto-hunts when user actually enters the radar tab
    if (isUltra && hasData && !store.offers.length) void handleAutoHunt(initialQuery, "all");
  }, [active, isUltra, hasData, store.offers.length, handleAutoHunt, initialQuery]);

  async function handleTailorOffer(offerId: string, batchSignal?: AbortSignal) {
    if (batchSignal?.aborted) return;
    // Free & Pro: strictly serial (no concurrent generation)
    if (!isUltra && tailoringIds.length > 0) return;
    if (tailoringIds.includes(offerId)) return;
    const streamKey = `tailor:${offerId}`;
    const controller = streams.start(streamKey);
    setError(null);
    setTailoringIds((prev) => [...prev, offerId]);
    setTailorStartedAtById((prev) => ({ ...prev, [offerId]: Date.now() }));
    const initialMilestone = "已锁定岗位，正在分析匹配度…";
    setTailorProgress((prev) => ({ ...prev, [offerId]: initialMilestone }));
    announcePolite(initialMilestone);
    let lastMilestone = initialMilestone;
    trackEvent("offer_tailor_started", {
      tier: userTier,
      readyCount: store.offers.filter((o) => o.packageReady !== false).length,
    });
    try {
      await streamPostSse<Partial<StoreMutationResult>>(
        "/api/tailor-offer",
        { offerId },
        {
          onTrace(ev) {
            if (controller.signal.aborted) return;
            const step = ev as ProgressStepEvent;
            if (step.label) {
              setTailorProgress((prev) => ({ ...prev, [offerId]: step.label }));
              if (step.label !== lastMilestone) {
                lastMilestone = step.label;
                announcePolite(step.label);
              }
            }
          },
          onResult(data) {
            if (controller.signal.aborted) return;
            if (data.patch && typeof data.updatedAt === "number") {
              const result: StoreMutationResult = {
                patch: data.patch,
                updatedAt: data.updatedAt,
              };
              onStoreUpdated((prev) => applyStoreMutation(prev, result));
              announcePolite("定制简历与打招呼已生成");
              trackEvent("offer_tailor_completed", { tier: userTier });
            }
          },
          onError(msg) {
            if (controller.signal.aborted) return;
            setError(msg || "定制生成失败，请重试。");
          },
        },
        controller.signal,
      );
    } catch (e) {
      if (!isAbortError(e)) {
        setError("网络中断，定制生成失败。");
      }
    } finally {
      if (streams.release(streamKey, controller)) {
        setTailoringIds((prev) => prev.filter((id) => id !== offerId));
        setTailorStartedAtById((prev) => {
          const next = { ...prev };
          delete next[offerId];
          return next;
        });
        setTailorProgress((prev) => {
          const next = { ...prev };
          delete next[offerId];
          return next;
        });
      }
    }
  }

  async function handleTailorAllParallel() {
    if (!isUltra) return;
    const unready = store.offers.filter(
      (o) => o.packageReady === false && !tailoringIds.includes(o.id),
    );
    if (unready.length === 0) return;
    const batchController = streams.start("tailor-batch");
    const maxConcurrency = 2;
    const queue = [...unready];
    const workerCount = Math.min(maxConcurrency, queue.length);
    try {
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (queue.length > 0 && !batchController.signal.aborted) {
            const next = queue.shift();
            if (!next || batchController.signal.aborted) break;
            await handleTailorOffer(next.id, batchController.signal);
          }
        }),
      );
    } finally {
      streams.release("tailor-batch", batchController);
    }
  }

  const offers: ClientOfferRecord[] = store.offers;
  const unreadyOfferCount = useMemo(
    () => offers.reduce((count, o) => count + (o.packageReady === false ? 1 : 0), 0),
    [offers],
  );
  const sortedStageGroups = useMemo(() => {
    const buckets: Record<OfferStage, ClientOfferRecord[]> = {
      offer: [],
      interview: [],
      applied: [],
      greeted: [],
      saved: [],
    };
    for (const offer of offers) {
      buckets[offer.stage].push(offer);
    }
    return ORDERED_STAGE_OPTIONS.map((meta) => ({
      stageId: meta.id,
      meta,
      offers: sortOffersByOrderAndTime(buckets[meta.id]),
    }));
  }, [offers]);
  const tailoringIdSet = useMemo(() => new Set(tailoringIds), [tailoringIds]);
  const selectedOffer = offers.find((o) => o.id === selectedOfferId) ?? offers[0] ?? null;
  const selectedOfferEmail = useMemo(
    () => (selectedOffer ? extractOfferEmail(selectedOffer) : null),
    [selectedOffer],
  );
  const avatarPreviewUrl = useAvatarPreviewUrl(store.profile.avatarUrl);
  const selectedOfferPreviewHtml = useMemo(
    () =>
      selectedOffer
        ? hydrateAvatarHtml(selectedOffer.tailoredResume.html, avatarPreviewUrl)
        : "",
    [selectedOffer, avatarPreviewUrl],
  );

  useEffect(() => {
    if (!selectedOffer || selectedOffer.detailLoaded !== false) return;
    let cancelled = false;
    fetch(`/api/store?offerId=${encodeURIComponent(selectedOffer.id)}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("offer detail fetch failed"))))
      .then((data: { offer?: (typeof offers)[number] }) => {
        if (cancelled || !data.offer) return;
        const fullOffer = data.offer;
        onStoreUpdated((prev) => ({
          ...prev,
          offers: prev.offers.map((o) => (o.id === fullOffer.id ? fullOffer : o)),
        }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selectedOffer?.id, selectedOffer?.detailLoaded, onStoreUpdated]);

  useEffect(() => {
    if (!focusOfferRequest?.id) return;
    setSelectedOfferId(focusOfferRequest.id);
    setMobileDetailOpen(true);
    const target = store.offers.find((o) => o.id === focusOfferRequest.id);
    if (target) {
      applyMaterialDynamicSeed(target.aestheticDna.primaryColor);
    }
    onFocusOfferConsumed?.();
    if (focusOfferRequest.autoRetailor) {
      void handleTailorOffer(focusOfferRequest.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusOfferRequest]);

  async function copyText(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    if (key.startsWith("plain-")) {
      announcePolite("已复制表单纯文本");
    } else if (key.startsWith("boss-")) {
      announcePolite("已复制打招呼语");
    } else if (key.startsWith("email-")) {
      announcePolite("已复制直投邮件");
    } else {
      announcePolite("已复制内容");
    }
    setTimeout(() => setCopiedKey(null), 1600);
    trackEvent("outreach_copied", { tab: key, tier: userTier });
  }

  const commitStageReorder = useCallback(
    async (
      targetStage: OfferStage,
      draggedId: string,
      beforeOfferId?: string | null,
    ) => {
      const currentOffers = latestOffersRef.current;
      const dragged = currentOffers.find((o) => o.id === draggedId);
      if (!dragged) return;
      if (beforeOfferId === draggedId) return;

      const stageList = sortOffersByOrderAndTime(
        currentOffers.filter((o) => o.stage === targetStage && o.id !== draggedId),
      );
      const insertIdx = beforeOfferId
        ? stageList.findIndex((o) => o.id === beforeOfferId)
        : stageList.length;
      const nextStageList = [...stageList];
      nextStageList.splice(insertIdx >= 0 ? insertIdx : nextStageList.length, 0, {
        ...dragged,
        stage: targetStage,
      });
      const orderedIds = nextStageList.map((o) => o.id);
      const rankMap = new Map(orderedIds.map((id, idx) => [id, idx]));
      const stageChanged = dragged.stage !== targetStage;
      const targetPosition = nextStageList.findIndex((o) => o.id === draggedId) + 1;
      const targetStageLabel = STAGES.find((s) => s.id === targetStage)?.label ?? targetStage;
      setReorderAnnouncement(
        stageChanged
          ? `已将「${dragged.company}」移至「${targetStageLabel}」阶段，第 ${targetPosition} 位（共 ${nextStageList.length} 项）`
          : `已将「${dragged.company}」移至「${targetStageLabel}」第 ${targetPosition} 位（共 ${nextStageList.length} 项）`,
      );

      // Optimistic update for snappy drag-and-drop
      const nextOffers = currentOffers.map((o) => {
        const rank = rankMap.get(o.id);
        if (o.id === draggedId) {
          return {
            ...o,
            stage: targetStage,
            sortOrder: rank ?? 0,
            ...(stageChanged ? { updatedAt: Date.now() } : {}),
          };
        }
        return rank !== undefined ? { ...o, sortOrder: rank } : o;
      });
      onStoreUpdated((prev) => ({ ...prev, offers: nextOffers }));

      try {
        const res = await fetch("/api/store", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "reorder_offers",
            stage: targetStage,
            orderedIds,
            ...(stageChanged ? { movedOfferId: draggedId } : {}),
          }),
        });
        if (res.ok) {
          const result = (await res.json()) as StoreMutationResult;
          onStoreUpdated((prev) => applyStoreMutation(prev, result));
        }
      } catch {
        // Keep optimistic state on transient network hiccup
      }
    },
    [onStoreUpdated],
  );

  const handleSelectOffer = useCallback((offerId: string, primaryColor: string) => {
    setSelectedOfferId(offerId);
    setMobileDetailOpen(true);
    applyMaterialDynamicSeed(primaryColor);
  }, []);

  const handleOfferDragStart = useCallback(
    (offerId: string, e: DragEvent<HTMLDivElement>) => {
      draggingOfferIdRef.current = offerId;
      setDraggingOfferId(offerId);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", offerId);
    },
    [],
  );

  const handleOfferDragOver = useCallback(
    (offerId: string, stage: OfferStage, e: DragEvent<HTMLDivElement>) => {
      const currentDraggingId = draggingOfferIdRef.current;
      if (!currentDraggingId || currentDraggingId === offerId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setDragOverOfferId((prev) => (prev === offerId ? prev : offerId));
      setDragOverStage((prev) => (prev === stage ? prev : stage));
    },
    [],
  );

  const handleOfferDrop = useCallback(
    (offerId: string, stage: OfferStage, e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const srcId = draggingOfferIdRef.current || e.dataTransfer.getData("text/plain");
      draggingOfferIdRef.current = null;
      setDraggingOfferId(null);
      setDragOverOfferId(null);
      setDragOverStage(null);
      if (srcId && srcId !== offerId) {
        void commitStageReorder(stage, srcId, offerId);
      }
    },
    [commitStageReorder],
  );

  const handleOfferDragEnd = useCallback(() => {
    draggingOfferIdRef.current = null;
    setDraggingOfferId(null);
    setDragOverOfferId(null);
    setDragOverStage(null);
  }, []);

  const handleOfferStageChange = useCallback(
    (offerId: string, currentStage: OfferStage, nextStage: OfferStage) => {
      if (nextStage === currentStage) return;
      pendingFocusRef.current = {
        offerId,
        preferred: "stage",
        fallbacks: ["card"],
      };
      void commitStageReorder(nextStage, offerId, null);
    },
    [commitStageReorder],
  );

  const handleOfferMoveUp = useCallback(
    (offerId: string, stage: OfferStage, prevOfferId: string) => {
      pendingFocusRef.current = {
        offerId,
        preferred: "up",
        fallbacks: ["down", "card"],
      };
      void commitStageReorder(stage, offerId, prevOfferId);
    },
    [commitStageReorder],
  );

  const handleOfferMoveDown = useCallback(
    (offerId: string, stage: OfferStage, nextAfterOfferId: string | null) => {
      pendingFocusRef.current = {
        offerId,
        preferred: "down",
        fallbacks: ["up", "card"],
      };
      void commitStageReorder(stage, offerId, nextAfterOfferId);
    },
    [commitStageReorder],
  );

  async function handleOpenInBuilder(offerId: string) {
    if (importingToBuilder) return;
    setImportingToBuilder(true);
    try {
      const res = await fetch("/api/store", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "import_offer_to_resume", offerId }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as StoreMutationResult & { resumeId: string };
      onStoreUpdated((prev) => applyStoreMutation(prev, data));
      onOpenInResumeBuilder?.(data.resumeId);
    } finally {
      setImportingToBuilder(false);
    }
  }

  return (
    <DeferredMotionConfig>
    <div className="space-y-3">
      <div className={mobileDetailOpen && selectedOffer ? "hidden lg:block" : "space-y-3"}>
      <OfferSearchBar
        initialQuery={initialQuery}
        hasData={hasData}
        running={running}
        importJdOpen={importJdOpen}
        importJdDrawerId={importJdDrawerId}
        searchInputRef={searchInputRef}
        onToggleImportJd={handleToggleImportJd}
        onSubmit={handleSearchSubmit}
      />
      <ImportJdDrawer
        id={importJdDrawerId}
        open={importJdOpen}
        resetSignal={resetSignal}
        onClose={() => setImportJdOpen(false)}
        onImported={(result, offerId) => {
          onStoreUpdated((prev) => applyStoreMutation(prev, result));
          setSelectedOfferId(offerId);
          setMobileDetailOpen(true);
          setDetailTab("resume");
          if (result.patch.action === "upsert_offer") {
            applyMaterialDynamicSeed(result.patch.offer.aestheticDna.primaryColor);
          }
        }}
      />
      {error && (
        <p role="alert" className="px-3 text-sm text-[var(--md-sys-color-error)]">
          {error}
        </p>
      )}
      {running && (
        <div>
          <HuntProgressPanel traceSteps={traceSteps} onStop={handleStopHunt} />
          <DinoRunnerGame />
        </div>
      )}
      </div>
      {!offers.length ? (
        !running && (
          <p className="py-20 text-center text-sm text-[var(--md-sys-color-on-surface-variant)]">
            {hasData ? "输入目标岗位，开猎匹配机会。" : "先去「建档」补充经历或上传简历。"}
          </p>
        )
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:gap-4">
          <div
            className={`${
              mobileDetailOpen && selectedOffer ? "hidden lg:block" : "block"
            } space-y-2 lg:col-span-3 lg:space-y-1.5`}
          >
            {!isUltra && unreadyOfferCount >= 2 && onOpenAccountModal && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-indigo-100 bg-indigo-50/70 px-3 py-2 text-[11px] text-indigo-900">
                <span className="truncate">
                  {unreadyOfferCount} 家待定制 · Ultra 可一键并发
                </span>
                <button
                  type="button"
                  onClick={() => onOpenAccountModal("batch_nudge")}
                  className="compact-target shrink-0 rounded-full bg-slate-900 px-2.5 py-0.5 text-[10px] font-semibold text-amber-200 transition-opacity hover:opacity-90"
                >
                  解锁并发
                </button>
              </div>
            )}
            <div className="space-y-2.5">
              <div
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="sr-only"
              >
                {reorderAnnouncement}
              </div>
              {sortedStageGroups.map(({ stageId, meta, offers: groupOffers }) => {
                if (groupOffers.length === 0 && !draggingOfferId) return null;
                const isStageTarget = dragOverStage === stageId && draggingOfferId !== null;
                return (
                  <details
                    key={stageId}
                    open
                    onDragOver={(e) => {
                      if (!draggingOfferIdRef.current) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      setDragOverStage((prev) => (prev === stageId ? prev : stageId));
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const srcId =
                        draggingOfferIdRef.current || e.dataTransfer.getData("text/plain");
                      draggingOfferIdRef.current = null;
                      setDraggingOfferId(null);
                      setDragOverOfferId(null);
                      setDragOverStage(null);
                      if (srcId) {
                        void commitStageReorder(stageId, srcId, null);
                      }
                    }}
                    className={`group/stage rounded-2xl transition-colors ${
                      isStageTarget
                        ? "bg-[var(--md-sys-color-primary-container)]/30 p-1.5 ring-1 ring-[var(--md-sys-color-primary)]/40"
                        : ""
                    }`}
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-1.5 py-1.5 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]">
                      <span className="inline-flex items-center gap-1.5">
                        <ChevronDown
                          aria-hidden
                          className="size-3.5 transition-transform group-open/stage:rotate-0 -rotate-90"
                        />
                        <span aria-hidden>{meta.emoji}</span>
                        <span>{meta.label}</span>
                        <span className="tabular-nums text-[var(--app-color-text-muted)]">({groupOffers.length})</span>
                      </span>
                      {groupOffers.length > 1 && (
                        <span className="text-[10px] text-[var(--app-color-text-muted)]">支持按钮或拖动排序</span>
                      )}
                    </summary>
                    <div className="mt-1.5 space-y-2 lg:space-y-1.5">
                      {groupOffers.map((offer, idx) => (
                        <OfferCard
                          key={offer.id}
                          offer={offer}
                          active={offer.id === selectedOffer?.id}
                          isDragging={draggingOfferId === offer.id}
                          isDragOver={dragOverOfferId === offer.id && draggingOfferId !== offer.id}
                          isTailoring={offer.packageReady === false && tailoringIdSet.has(offer.id)}
                          isFirst={idx === 0}
                          isLast={idx === groupOffers.length - 1}
                          prevOfferId={groupOffers[idx - 1]?.id ?? null}
                          nextAfterOfferId={groupOffers[idx + 2]?.id ?? null}
                          onRegisterControlRef={handleRegisterOfferControlRef}
                          onSelect={handleSelectOffer}
                          onDragStart={handleOfferDragStart}
                          onDragOver={handleOfferDragOver}
                          onDrop={handleOfferDrop}
                          onDragEnd={handleOfferDragEnd}
                          onStageChange={handleOfferStageChange}
                          onMoveUp={handleOfferMoveUp}
                          onMoveDown={handleOfferMoveDown}
                        />
                      ))}
                      {groupOffers.length === 0 && isStageTarget && (
                        <div className="rounded-xl border border-dashed border-[var(--md-sys-color-primary)]/50 py-3 text-center text-[11px] text-[var(--md-sys-color-primary)]">
                          拖到这里移入「{meta.label}」
                        </div>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          </div>

          {selectedOffer && (
            <div
              className={`${
                mobileDetailOpen ? "block" : "hidden lg:block"
              } min-w-0 rounded-[20px] bg-white p-3.5 [overflow-wrap:anywhere] sm:p-5 lg:col-span-9`}
            >
              <div className="mb-3 flex items-center gap-2 border-b border-[var(--md-sys-color-outline-variant)]/50 pb-2.5 lg:hidden">
                <button
                  ref={mobileBackButtonRef}
                  type="button"
                  onClick={() => setMobileDetailOpen(false)}
                  className="-ml-1 inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-[var(--md-sys-color-on-surface)] active:bg-[var(--md-sys-color-surface-container)]"
                >
                  <ArrowLeft className="size-4" aria-hidden />
                  <span>返回列表</span>
                </button>
                <span className="truncate text-xs text-[var(--md-sys-color-on-surface-variant)]">
                  {selectedOffer.company}
                </span>
              </div>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold leading-snug">
                      {selectedOffer.company}　{selectedOffer.role}
                    </h2>
                    {selectedOffer.packageReady !== false &&
                      store.profile.updatedAt >
                        (selectedOffer.syncedProfileAt ?? selectedOffer.updatedAt) && (
                        <button
                          type="button"
                          disabled={tailoringIds.includes(selectedOffer.id)}
                          onClick={() => void handleTailorOffer(selectedOffer.id)}
                          className="compact-target gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-100 disabled:opacity-50"
                        >
                          {tailoringIds.includes(selectedOffer.id) ? "刷新中…" : "档案已更新 · 刷新"}
                        </button>
                      )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                    {selectedOffer.sourceKind === "posting" ? (
                      <span>
                        {[
                          sourceLabel(selectedOffer),
                          selectedOffer.sector,
                          selectedOffer.location,
                          selectedOffer.salary,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    ) : (
                      <span>
                        {[
                          selectedOffer.sourceKind === "lead" ? "公司线索" : "待核实",
                          selectedOffer.sector,
                          selectedOffer.region,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    )}
                    <a
                      href={selectedOffer.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`查看 ${selectedOffer.company} ${selectedOffer.role} ${selectedOffer.sourceKind === "posting" ? "原文" : "来源"}（在新窗口打开）`}
                      className="compact-target-tight gap-0.5 rounded-md text-[var(--md-sys-color-primary)] hover:underline"
                    >
                      {selectedOffer.sourceKind === "posting" ? "原文" : "来源"}{" "}
                      <span aria-hidden="true">↗</span>
                    </a>
                  </div>
                </div>

                <div className="relative flex shrink-0 items-center gap-1.5">
                  <AnimatePresence>
                    {celebrateKey && (
                      <div
                        key={celebrateKey}
                        aria-hidden
                        className="pointer-events-none absolute left-1/2 top-0 z-30"
                      >
                        {CONFETTI_PIECES.map((p, i) => (
                          <motion.span
                            key={i}
                            initial={{ opacity: 1, x: 0, y: 0, scale: 0.6, rotate: 0 }}
                            animate={{ opacity: 0, x: p.x, y: p.y, scale: 1.15, rotate: p.r * 4 }}
                            transition={{ duration: 0.9, ease: "easeOut" }}
                            style={{ backgroundColor: p.color }}
                            className="absolute block h-2 w-2 rounded-xs"
                          />
                        ))}
                      </div>
                    )}
                  </AnimatePresence>
                  {(() => {
                    const idx = Math.max(
                      0,
                      STAGES.findIndex((s) => s.id === selectedOffer.stage),
                    );
                    const cur = STAGES[idx]!;
                    const prev = idx > 0 ? STAGES[idx - 1] : null;
                    return (
                      <div className="inline-flex items-center gap-1 rounded-full bg-[var(--md-sys-color-surface-container-low)] p-1">
                        {prev && (
                          <button
                            type="button"
                            title={`退回「${prev.label}」`}
                            aria-label={`退回${prev.label}`}
                            onClick={() => {
                              void onUpdateOffer(selectedOffer.id, { stage: prev.id });
                              announcePolite(`已退回至「${prev.label}」`);
                            }}
                            className="inline-flex size-6 items-center justify-center rounded-full text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-white hover:text-[var(--md-sys-color-on-surface)]"
                          >
                            <Undo2 aria-hidden="true" className="size-3.5" />
                          </button>
                        )}
                        <span className="inline-flex items-center gap-1 px-2 text-xs font-medium text-[var(--md-sys-color-on-surface)]">
                          <span aria-hidden>{cur.emoji}</span>
                          {cur.label}
                        </span>
                        {cur.nextStage && (
                          <button
                            type="button"
                            onClick={() => {
                              const nextStage = cur.nextStage!;
                              const nextStageLabel =
                                STAGES.find((s) => s.id === nextStage)?.label ?? nextStage;
                              if (nextStage === "offer") {
                                const key = Date.now();
                                setCelebrateKey(key);
                                setTimeout(() => {
                                  setCelebrateKey((c) => (c === key ? null : c));
                                }, 1000);
                              }
                              void onUpdateOffer(selectedOffer.id, { stage: nextStage });
                              announcePolite(
                                nextStage === "offer"
                                  ? `恭喜，已更新状态为「${nextStageLabel}」`
                                  : `已更新状态为「${nextStageLabel}」`,
                              );
                              if (cur.nextTab) setDetailTab(cur.nextTab);
                            }}
                            className="inline-flex items-center gap-1 rounded-full bg-[var(--md-sys-color-primary)] px-3 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90"
                          >
                            <span>{cur.nextAction}</span>
                            <span aria-hidden>→</span>
                          </button>
                        )}
                      </div>
                    );
                  })()}
                  <button
                    key={selectedOffer.id}
                    type="button"
                    aria-label="移除该岗位"
                    onClick={() => setPendingDeleteOffer(selectedOffer)}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-error-container)] hover:text-[var(--md-sys-color-error)]"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              </div>

              {(selectedOffer.jdHighlights.length > 0 ||
                selectedOffer.missingGaps.length > 0 ||
                selectedOffer.tailoredResume.adaptationNotes.length > 0) && (
                <details key={selectedOffer.id} className="mt-2.5 text-xs leading-relaxed">
                  <summary className="cursor-pointer font-medium text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-primary)]">
                    匹配分析与缺口{selectedOffer.missingGaps.length > 0 ? `（${selectedOffer.missingGaps.length}）` : ""}
                  </summary>
                  {[
                    {
                      kind: "jd" as const,
                      title: selectedOffer.sourceKind === "posting" ? "岗位要求" : "参考方向",
                      items: selectedOffer.jdHighlights,
                    },
                    { kind: "gaps" as const, title: "经验缺口", items: selectedOffer.missingGaps },
                    {
                      kind: "notes" as const,
                      title: "简历调整",
                      items: selectedOffer.tailoredResume.adaptationNotes,
                    },
                  ].map(
                    ({ kind, title, items }) =>
                      items.length > 0 && (
                        <section key={title} className="mt-3">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="font-semibold">{title}</h3>
                            {kind === "gaps" && onDiscussGap && (
                              <button
                                type="button"
                                onClick={() =>
                                  onDiscussGap(
                                    `围绕「${selectedOffer.company} · ${selectedOffer.role}」补齐这些经验缺口：\n${items.map((g, idx) => `${idx + 1}. ${g}`).join("\n")}`,
                                    {
                                      id: selectedOffer.id,
                                      company: selectedOffer.company,
                                      role: selectedOffer.role,
                                    },
                                  )
                                }
                                className="compact-target-tight shrink-0 rounded-md text-xs font-medium text-[var(--md-sys-color-primary)] hover:underline"
                              >
                                打包去建档讨论 →
                              </button>
                            )}
                          </div>
                          <ul className="mt-1 list-disc space-y-1.5 pl-5">
                            {items.map((item, i) => (
                              <li key={i} className="pr-1">
                                <span>{item}</span>
                                {kind === "gaps" && onDiscussGap && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onDiscussGap(
                                        `[${selectedOffer.company} · ${selectedOffer.role}] 缺口：${item}`,
                                        {
                                          id: selectedOffer.id,
                                          company: selectedOffer.company,
                                          role: selectedOffer.role,
                                        },
                                      )
                                    }
                                    className="compact-target ml-2 rounded-full bg-[var(--md-sys-color-primary-container)]/70 px-2 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-primary-container)] transition-opacity hover:opacity-85"
                                  >
                                    去讨论 →
                                  </button>
                                )}
                              </li>
                            ))}
                          </ul>
                        </section>
                      ),
                  )}
                </details>
              )}
              <Tabs value={detailTab} onValueChange={setDetailTab}>
              <div className="mb-3 mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--md-sys-color-outline-variant)]/40 pt-3">
                <TabList
                  aria-label="岗位投递详情"
                  className="inline-flex items-center rounded-full bg-[var(--md-sys-color-surface-container-low)] p-0.5"
                >
                  {(
                    [
                      { id: "resume", label: "简历" },
                      { id: "boss", label: "打招呼" },
                      { id: "email", label: "邮件" },
                      ...(store.latestPlaybook ? [{ id: "playbook" as const, label: "攻略" }] : []),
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

                <div className="flex flex-wrap items-center gap-1.5">
                  {detailTab === "resume" ? (
                    <>
                      {selectedOffer.packageReady !== false &&
                        selectedOffer.tailoredResume.markdown &&
                        onOpenInResumeBuilder && (
                          <button
                            type="button"
                            disabled={importingToBuilder}
                            onClick={() => void handleOpenInBuilder(selectedOffer.id)}
                            className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-on-surface)] disabled:opacity-50"
                          >
                            <FilePenLine className="size-3.5" />
                            <span>{importingToBuilder ? "导入中…" : "精修"}</span>
                          </button>
                        )}
                      {selectedOffer.packageReady !== false && selectedOffer.tailoredResume.markdown && (
                        <button
                          type="button"
                          onClick={() =>
                            void copyText(
                              `plain-${selectedOffer.id}`,
                              toOnlineFormPlainText(selectedOffer.tailoredResume.markdown),
                            )
                          }
                          title="复制表单纯文本（用于粘贴进在线简历表单）"
                          aria-label="复制表单纯文本"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-on-surface)]"
                        >
                          {copiedKey === `plain-${selectedOffer.id}` ? (
                            <Check className="size-4" />
                          ) : (
                            <Copy className="size-4" />
                          )}
                        </button>
                      )}
                      <ResumeEvidence
                        scope="hunt"
                        store={store}
                        snapshot={selectedOffer.evidence}
                        markdown={selectedOffer.tailoredResume.markdown}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const win = iframeRef.current?.contentWindow;
                          if (win?.document) {
                            win.document.title = buildStandardResumeFilename({
                              name: store.profile.name,
                              role: selectedOffer.role,
                              company: selectedOffer.company,
                              education: store.profile.education,
                            });
                          }
                          win?.print();
                        }}
                        className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--md-sys-color-primary)] px-3.5 text-xs font-medium text-white transition-opacity hover:opacity-90"
                      >
                        <Printer className="size-3.5" />
                        <span>PDF</span>
                      </button>
                    </>
                  ) : detailTab === "boss" || detailTab === "email" ? (
                    <button
                      type="button"
                      onClick={() =>
                        copyText(
                          `${detailTab}-${selectedOffer.id}`,
                          detailTab === "boss"
                            ? selectedOffer.outreach.bossGreeting
                            : `Subject: ${selectedOffer.outreach.coldEmailSubject}\n\n${selectedOffer.outreach.coldEmailBody}`,
                        )
                      }
                      className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--md-sys-color-primary-container)] px-3.5 text-xs font-medium text-[var(--md-sys-color-on-primary-container)] transition-opacity hover:opacity-90"
                    >
                      {copiedKey === `${detailTab}-${selectedOffer.id}` ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                      <span>{copiedKey === `${detailTab}-${selectedOffer.id}` ? "已复制" : "复制"}</span>
                    </button>
                  ) : null}
                </div>
              </div>

              {selectedOffer.packageReady === false ? (
                <>
                  {(["resume", "boss", "email", ...(store.latestPlaybook ? ["playbook"] : [])] as const).map(
                    (tabId) => (
                      <TabPanel key={tabId} value={tabId}>
                        <div className="rounded-[20px] border border-[var(--md-sys-color-outline-variant)]/80 bg-[var(--md-sys-color-surface-container-low)]/55 p-5 sm:p-6">
                          <div className="text-center">
                            <div className="mb-2 inline-flex items-center gap-2 rounded-full bg-white px-3 py-1 text-xs font-medium shadow-2xs">
                              <span
                                className={
                                  selectedOffer.matchScore < 60
                                    ? "text-amber-700"
                                    : selectedOffer.matchScore >= 80
                                      ? "text-emerald-700"
                                      : "text-[var(--md-sys-color-on-surface)]"
                                }
                              >
                                预估匹配度 {selectedOffer.matchScore}%
                              </span>
                              {selectedOffer.matchScore < 60 && (
                                <span className="text-[11px] text-amber-700">· 跨方向，不建议优先投递</span>
                              )}
                            </div>
                            <h3 className="text-base font-semibold text-[var(--md-sys-color-on-surface)]">
                              {selectedOffer.company} · {selectedOffer.role}
                            </h3>
                            {selectedOffer.missingGaps[0] && (
                              <p
                                className={`mx-auto mt-2.5 max-w-lg rounded-xl px-3.5 py-2 text-left text-xs leading-relaxed ${
                                  selectedOffer.matchScore < 60
                                    ? "bg-amber-50 text-amber-900"
                                    : "bg-white/80 text-[var(--md-sys-color-on-surface-variant)]"
                                }`}
                              >
                                主要缺口：{selectedOffer.missingGaps[0]}
                              </p>
                            )}
                            {selectedOffer.jdHighlights[0] && (
                              <p className="mx-auto mt-2 max-w-lg text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                                {selectedOffer.jdHighlights[0]}
                              </p>
                            )}
                            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                              <button
                                type="button"
                                disabled={
                                  tailoringIds.includes(selectedOffer.id) ||
                                  (!isUltra && tailoringIds.length > 0)
                                }
                                onClick={() => void handleTailorOffer(selectedOffer.id)}
                                className={`rounded-full px-5 py-2.5 text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-50 ${
                                  selectedOffer.matchScore < 60
                                    ? "border border-[var(--md-sys-color-outline)] bg-white text-[var(--md-sys-color-on-surface)]"
                                    : "bg-[var(--md-sys-color-primary)] text-white"
                                }`}
                              >
                                {tailoringIds.includes(selectedOffer.id) ? (
                                  <ElapsedTimer
                                    startedAt={tailorStartedAtById[selectedOffer.id]}
                                    prefix="定制中 "
                                    suffix="s…"
                                  />
                                ) : !isUltra && tailoringIds.length > 0 ? (
                                  "等待当前公司完成…"
                                ) : selectedOffer.matchScore < 60 ? (
                                  "仍要生成定制简历"
                                ) : (
                                  "生成定制简历与打招呼"
                                )}
                              </button>
                              {isUltra && unreadyOfferCount > 1 && (
                                <button
                                  type="button"
                                  disabled={tailoringIds.length > 0}
                                  onClick={() => void handleTailorAllParallel()}
                                  className="rounded-full bg-[#0b0d17] px-4 py-2.5 text-xs font-semibold text-amber-200 hover:opacity-90 disabled:opacity-50"
                                >
                                  Ultra 并发生成全部
                                </button>
                              )}
                            </div>
                          </div>
                          {tailoringIds.includes(selectedOffer.id) && (
                            <div className="mx-auto mt-4 max-w-lg">
                              <div className="flex items-center justify-between gap-2 rounded-xl bg-white px-3.5 py-2.5 text-xs">
                                <span className="inline-flex items-center gap-2 text-[var(--md-sys-color-on-surface)]">
                                  <span className="size-2 animate-pulse rounded-full bg-[var(--md-sys-color-primary)]" />
                                  <span>{tailorProgress[selectedOffer.id] || "正在定制简历与打招呼话术…"}</span>
                                </span>
                                <ElapsedTimer
                                  startedAt={tailorStartedAtById[selectedOffer.id]}
                                  suffix="s"
                                  className="shrink-0 tabular-nums text-[var(--md-sys-color-on-surface-variant)]"
                                />
                              </div>
                              <DinoRunnerGame />
                            </div>
                          )}
                        </div>
                      </TabPanel>
                    ),
                  )}
                </>
              ) : (
                <>
                  <TabPanel value="resume">
                    <WebsiteStyle
                      key={selectedOffer.id}
                      offer={selectedOffer}
                      websiteCaptureSupported={websiteCaptureSupported}
                      resetSignal={resetSignal}
                      onStoreUpdated={onStoreUpdated}
                    />
                    {selectedOffer.outreach.applySteps && selectedOffer.outreach.applySteps.length > 0 && (
                      <div className="mb-3 rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-low)]/60 px-4 py-3 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                        <div className="mb-1.5 flex items-center justify-between gap-2 font-semibold text-[var(--md-sys-color-on-surface)]">
                          <span>📮 怎么样投递简历</span>
                          {selectedOffer.sourceUrl && (
                            <a
                              href={selectedOffer.sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`打开投递页：${selectedOffer.company} ${selectedOffer.role}（在新窗口打开）`}
                              className="compact-target-tight shrink-0 rounded-md text-[var(--md-sys-color-primary)] hover:underline"
                            >
                              打开投递页 <span aria-hidden="true">↗</span>
                            </a>
                          )}
                        </div>
                        <ol className="list-decimal space-y-1 pl-4">
                          {selectedOffer.outreach.applySteps.map((step, i) => (
                            <li key={i}>{renderActionableStep(step)}</li>
                          ))}
                        </ol>
                      </div>
                    )}
                    <ResumePreviewFrame
                      iframeRef={iframeRef}
                      title={`定制简历-${selectedOffer.company}`}
                      srcDoc={selectedOfferPreviewHtml}
                      className="h-[calc(100vh-168px)] min-h-[540px] w-full rounded-[16px] border border-[var(--md-sys-color-outline-variant)]/60 bg-white"
                    />
                  </TabPanel>
                  <TabPanel value="boss">
                    <div className="space-y-4">
                      <div className="min-h-[200px] whitespace-pre-line rounded-[18px] bg-[var(--md-sys-color-surface-container-low)] p-6 text-sm leading-relaxed text-[var(--md-sys-color-on-surface)]">
                        {selectedOffer.outreach.bossGreeting}
                      </div>
                      {selectedOffer.outreach.greetingSteps &&
                        selectedOffer.outreach.greetingSteps.length > 0 && (
                          <div className="rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white p-4 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-[var(--md-sys-color-on-surface)]">
                                💬 我如何打招呼
                              </span>
                              <div className="flex flex-wrap items-center gap-2">
                                {(() => {
                                  const email = selectedOfferEmail;
                                  return email ? (
                                    <a
                                      href={buildMailtoUrl({
                                        to: email,
                                        subject: selectedOffer.outreach.coldEmailSubject,
                                        body: selectedOffer.outreach.coldEmailBody,
                                      })}
                                      className="compact-target-tight font-medium text-[var(--md-sys-color-primary)] hover:underline"
                                    >
                                      📧 {email}
                                    </a>
                                  ) : null;
                                })()}
                                {selectedOffer.sourceUrl && (
                                  <a
                                    href={selectedOffer.sourceUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    aria-label={`打开 ${selectedOffer.company} ${selectedOffer.role} 原岗位页（在新窗口打开）`}
                                    className="compact-target-tight font-medium text-[var(--md-sys-color-primary)] hover:underline"
                                  >
                                    原岗位页 <span aria-hidden="true">↗</span>
                                  </a>
                                )}
                                {selectedOffer.companyUrl &&
                                  selectedOffer.companyUrl !== selectedOffer.sourceUrl && (
                                    <a
                                      href={selectedOffer.companyUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      aria-label={`打开 ${selectedOffer.company} 公司官网（在新窗口打开）`}
                                      className="compact-target-tight font-medium text-[var(--md-sys-color-primary)] hover:underline"
                                    >
                                      公司官网 <span aria-hidden="true">↗</span>
                                    </a>
                                  )}
                              </div>
                            </div>
                            <ol className="list-decimal space-y-1.5 pl-4">
                              {selectedOffer.outreach.greetingSteps.map((step, i) => (
                                <li key={i}>{renderActionableStep(step)}</li>
                              ))}
                            </ol>
                          </div>
                        )}
                      <AccessibleInput
                        type="text"
                        defaultValue={selectedOffer.notes}
                        key={selectedOffer.id}
                        onBlur={(e) => onUpdateOffer(selectedOffer.id, { notes: e.target.value })}
                        aria-label="跟进备注"
                        placeholder="跟进备注（如 HR 联系方式、一面时间）…"
                        className="w-full rounded-full bg-[var(--md-sys-color-surface-container-low)] px-4 py-2.5 text-xs text-[var(--md-sys-color-on-surface)] focus:ring-1 focus:ring-[var(--app-color-input-border-focus)]"
                      />
                    </div>
                  </TabPanel>
                  <TabPanel value="email">
                    <div className="space-y-4">
                      <div className="min-h-[200px] space-y-3 rounded-[18px] bg-[var(--md-sys-color-surface-container-low)] p-6 text-sm leading-relaxed text-[var(--md-sys-color-on-surface)]">
                        <div className="font-semibold text-[var(--md-sys-color-primary)]">
                          {selectedOffer.outreach.coldEmailSubject}
                        </div>
                        <div className="whitespace-pre-line text-[13.5px] text-[var(--md-sys-color-on-surface-variant)]">
                          {selectedOffer.outreach.coldEmailBody}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white px-4 py-2.5 text-xs">
                        <span className="text-[var(--md-sys-color-on-surface-variant)]">
                          建议附件命名：
                          <strong className="font-medium text-[var(--md-sys-color-on-surface)]">
                            {buildStandardResumeFilename({
                              name: store.profile.name,
                              role: selectedOffer.role,
                              company: selectedOffer.company,
                              education: store.profile.education,
                            })}
                            .pdf
                          </strong>
                        </span>
                        <a
                          href={buildMailtoUrl({
                            to: selectedOfferEmail ?? undefined,
                            subject: selectedOffer.outreach.coldEmailSubject,
                            body: selectedOffer.outreach.coldEmailBody,
                          })}
                          className="inline-flex items-center gap-1 rounded-full bg-zinc-900 px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
                        >
                          {selectedOfferEmail
                            ? `发给 ${selectedOfferEmail}`
                            : "唤起邮件客户端发送"}{" "}
                          <span aria-hidden="true">↗</span>
                        </a>
                      </div>
                      {selectedOffer.outreach.applySteps &&
                        selectedOffer.outreach.applySteps.length > 0 && (
                          <div className="rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white p-4 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                            <div className="mb-2 flex items-center justify-between gap-2 font-semibold text-[var(--md-sys-color-on-surface)]">
                              <span>📮 怎么样投递简历</span>
                              {selectedOffer.sourceUrl && (
                                <a
                                  href={selectedOffer.sourceUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  aria-label={`打开官网 / 招聘页：${selectedOffer.company}（在新窗口打开）`}
                                  className="compact-target-tight text-[var(--md-sys-color-primary)] hover:underline"
                                >
                                  打开官网 / 招聘页 <span aria-hidden="true">↗</span>
                                </a>
                              )}
                            </div>
                            <ol className="list-decimal space-y-1.5 pl-4">
                              {selectedOffer.outreach.applySteps.map((step, i) => (
                                <li key={i}>{renderActionableStep(step)}</li>
                              ))}
                            </ol>
                          </div>
                        )}
                    </div>
                  </TabPanel>
                  {store.latestPlaybook && (
                    <TabPanel value="playbook">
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
                    </TabPanel>
                  )}
                </>
              )}
              </Tabs>
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={Boolean(pendingDeleteOffer)}
        cssScope="radar"
        title={`移除 ${pendingDeleteOffer?.company ?? ""} 的投递记录？`}
        description="移除后将一并删除对应的定制简历和备注。"
        confirmLabel="移除"
        busy={deletingOffer}
        fallbackFocusRef={searchInputRef}
        onCancel={() => setPendingDeleteOffer(null)}
        onConfirm={async () => {
          if (!pendingDeleteOffer || deletingOffer) return;
          setDeletingOffer(true);
          try {
            await onDeleteOffer(pendingDeleteOffer.id);
          } finally {
            setDeletingOffer(false);
            setPendingDeleteOffer(null);
            setMobileDetailOpen(false);
          }
        }}
      />
    </div>
    </DeferredMotionConfig>
  );
});
