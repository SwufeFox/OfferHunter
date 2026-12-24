"use client";

import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertCircle,
  ArrowUp,
  Check,
  Code2,
  Copy,
  FileText,
  History,
  Loader2,
  Palette,
  Pencil,
  Printer,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  UserCircle2,
  UserX,
} from "lucide-react";
import { DeferredMotionConfig } from "@/components/app/DeferredMotionConfig";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";
import { ResumeEvidence } from "@/components/app/ResumeEvidence";
import { ResumePreviewFrame } from "@/components/app/ResumePreviewFrame";
import { useMaterialElements } from "@/components/material/MaterialProvider";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ElapsedTimer } from "@/components/ui/ElapsedTimer";
import { AccessibleInput, AccessibleTextarea, FormField } from "@/components/ui/FormField";
import { createStageAnnouncer, useAnnounce } from "@/components/ui/LiveAnnouncer";
import { TactileStepSlider, type StepSliderOption } from "@/components/ui/TactileStepSlider";
import {
  hydrateAvatarHtml,
  resolveMaterialImageUrl,
} from "@/lib/avatar-placeholder";
import { AiEditStreamSanitizer } from "@/lib/client/ai-edit-stream-sanitizer";
import { useAvatarPreviewUrl } from "@/lib/client/use-avatar-preview-url";
import { useAbortableStreams } from "@/lib/client/use-abortable-streams";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import { isAbortError, streamPostSse } from "@/lib/sse";
import {
  applyStoreMutation,
  type StoreMutationResult,
  type StoreUpdater,
} from "@/lib/store-mutations";
import type { ClientGeneratedResumeRecord, ClientOfferHuntDatabase } from "@/lib/storage/db";
import { trackEvent } from "@/lib/telemetry/client";

type DesignBoldness = "restrained" | "balanced" | "bold" | "editorial";

const BOLDNESS_OPTIONS: readonly StepSliderOption<DesignBoldness>[] = [
  { id: "restrained", label: "克制", emoji: "🧊", hint: "极简安全，优先 ATS 稳妥" },
  { id: "balanced", label: "讲究", emoji: "✨", hint: "精致留白与清晰层次" },
  { id: "bold", label: "有态度", emoji: "⚡", hint: "鲜明品牌感、大胆分栏或深色页首" },
  { id: "editorial", label: "放飞", emoji: "🎨", hint: "杂志/海报级实验排版张力" },
];

const STYLE_INSPIRATIONS = [
  { label: "瑞士网格分栏", prompt: "瑞士国际主义网格排版，左侧 28% 放公司与时间，右侧放项目与行动，极细灰线分割，冷静克制" },
  { label: "Linear 深色页首", prompt: "参考 Linear 视觉语言：深炭黑页首配浅灰白文字、克制的靛蓝点缀、极细分割线与现代无衬线排版" },
  { label: "杂志衬线编辑风", prompt: "高端杂志编辑风：温暖米白极淡底色页首、优雅衬线标题、舒展行距与克制墨绿色强调" },
  { label: "极简高密度黑白", prompt: "极简工程风黑白单栏，紧凑高密度，等宽字体做标题与时间标签，纯黑白灰无彩色" },
] as const;

const AI_EDIT_PRESETS = [
  { label: "精简到一页", prompt: "在不丢失核心亮点的前提下，把全文精简压缩到标准单页 A4 最佳篇幅，去掉冗余措辞。" },
  { label: "强化技术深度", prompt: "突出工程架构取舍、并发/状态持久化与可核验交付，让技术面试官一眼看到深度。" },
  { label: "业务/产品视角", prompt: "把底层技术实现转译为解决什么业务痛点、带来什么效率与体验价值，减少纯底层黑话。" },
  { label: "转为英文版", prompt: "将整份简历润色为地道、简洁的硅谷技术简历英文版，保持事实与分工 100% 一致。" },
] as const;

export const HISTORY_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
});

export function formatHistoryTime(createdAt: number): string {
  return HISTORY_TIME_FORMATTER.format(createdAt);
}

type VisualTheme = "offerhunter" | "minimal" | "academic";

const THEMES: Record<
  VisualTheme,
  {
    label: string;
    accent: string;
    headingClass: string;
    bodyClass: string;
  }
> = {
  offerhunter: {
    label: "经典蓝",
    accent: "#0b57d0",
    headingClass: "font-editorial",
    bodyClass: "font-editorial",
  },
  minimal: {
    label: "极简黑白",
    accent: "#111827",
    headingClass: "font-sans",
    bodyClass: "font-sans",
  },
  academic: {
    label: "等宽标题",
    accent: "#0f172a",
    headingClass: "font-code",
    bodyClass: "font-sans",
  },
};

function stripMetaNoise(text: string): string {
  return text
    .replace(/[（(][^）)]*(?:HTTP\s*\d+|公开可核验|公开可访问|HR\s*可直接查看)[^）)]*[）)]/gi, "")
    .trim();
}

function renderInlineRichText(text: string, accent: string): ReactNode[] {
  const cleaned = stripMetaNoise(text);
  const tokens: ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = regex.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(cleaned.slice(lastIndex, match.index));
    }
    const raw = match[0];
    if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push(
        <strong key={k++} style={{ color: accent }} className="font-semibold">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else {
      const linkMatch = raw.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
      if (linkMatch) {
        tokens.push(
          <a
            key={k++}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            style={{ color: accent }}
            className="underline decoration-current/35 underline-offset-2 hover:decoration-current"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        tokens.push(raw);
      }
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < cleaned.length) tokens.push(cleaned.slice(lastIndex));
  return tokens;
}

function renderOutlineLine(
  raw: string,
  idx: number,
  t: (typeof THEMES)[VisualTheme],
): ReactNode {
  const line = raw.trim();
  if (!line) return <div key={idx} className="h-1.5" />;

  if (line.startsWith("# ") && !line.startsWith("##")) {
    return (
      <h2
        key={idx}
        className={`text-2xl font-bold tracking-tight text-[var(--md-sys-color-on-surface)] ${t.headingClass}`}
      >
        {line.slice(2)}
      </h2>
    );
  }

  if (line.startsWith("## ")) {
    return (
      <h3
        key={idx}
        style={{ color: t.accent, borderColor: t.accent }}
        className={`mt-5 border-b-2 pb-1 text-base font-bold ${t.headingClass}`}
      >
        {line.slice(3)}
      </h3>
    );
  }

  if (line.startsWith("### ")) {
    return (
      <h4
        key={idx}
        style={{ borderLeftColor: t.accent }}
        className="mt-3.5 rounded-r-md border-l-[3px] bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-1 text-[13px] font-semibold text-[var(--md-sys-color-on-surface)]"
      >
        {line.slice(4)}
      </h4>
    );
  }

  if (line.startsWith("#### ")) {
    return (
      <h5 key={idx} style={{ color: t.accent }} className="mt-2.5 text-[13.5px] font-bold">
        {line.slice(5)}
      </h5>
    );
  }

  if (line.startsWith("> ")) {
    return (
      <blockquote
        key={idx}
        style={{ borderLeftColor: t.accent }}
        className="my-2 border-l-2 bg-[var(--md-sys-color-surface-container-low)]/60 py-1.5 pl-3 pr-2 text-[13px] text-[var(--md-sys-color-on-surface-variant)]"
      >
        {renderInlineRichText(line.slice(2), t.accent)}
      </blockquote>
    );
  }

  if (/^(?:-\s+|\*\s+)亮点[:：]/.test(line)) {
    return (
      <p key={idx} style={{ color: t.accent }} className="font-semibold">
        {renderInlineRichText(line.replace(/^(?:-\s+|\*\s+)/, ""), t.accent)}
      </p>
    );
  }

  if (/^(?:-\s+|\*\s+)/.test(line)) {
    const content = line.replace(/^(?:-\s+|\*\s+)/, "");
    const boldMatch = content.match(/^\*\*(.+?)\*\*[:：]?\s*(.*)$/);
    if (boldMatch) {
      return (
        <div key={idx} className="flex items-start gap-2 pl-2">
          <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-[var(--md-sys-color-on-surface-variant)]/50" />
          <p>
            <strong style={{ color: t.accent }}>{boldMatch[1]}</strong>
            {boldMatch[2] ? <> · {renderInlineRichText(boldMatch[2], t.accent)}</> : null}
          </p>
        </div>
      );
    }
    return (
      <div
        key={idx}
        className="flex items-start gap-2 pl-2 text-[var(--md-sys-color-on-surface-variant)]"
      >
        <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-[var(--md-sys-color-on-surface-variant)]/50" />
        <p>{renderInlineRichText(content, t.accent)}</p>
      </div>
    );
  }

  return (
    <p key={idx} className="text-[var(--md-sys-color-on-surface-variant)]">
      {renderInlineRichText(line, t.accent)}
    </p>
  );
}

/**
 * Renders the live streaming or user-edited Markdown outline directly as crisp, styled HTML DOM
 * so the user watches every heading, highlight, and STAR bullet materialize live.
 */
const LiveHtmlOutline = memo(function LiveHtmlOutline({
  markdown,
  theme,
  streaming,
  compact = false,
  avatarUrl,
}: {
  markdown: string;
  theme: VisualTheme;
  streaming: boolean;
  compact?: boolean;
  avatarUrl?: string;
}) {
  const t = THEMES[theme];
  const lineCacheRef = useRef<{
    theme: VisualTheme;
    rawLines: string[];
    nodes: ReactNode[];
  }>({ theme, rawLines: [], nodes: [] });

  const renderedLines = useMemo(() => {
    const cache = lineCacheRef.current;
    if (cache.theme !== theme) {
      cache.theme = theme;
      cache.rawLines = [];
      cache.nodes = [];
    }

    const lines = markdown.split(/\r?\n/);
    const completedCount = Math.max(0, lines.length - 1);
    const nextNodes: ReactNode[] = new Array(lines.length);

    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx]!;
      if (
        idx < completedCount &&
        idx < cache.rawLines.length &&
        cache.rawLines[idx] === raw
      ) {
        nextNodes[idx] = cache.nodes[idx];
      } else {
        nextNodes[idx] = renderOutlineLine(raw, idx, t);
      }
    }

    cache.rawLines = lines.slice(0, completedCount);
    cache.nodes = nextNodes.slice(0, completedCount);
    return nextNodes;
  }, [markdown, theme, t]);

  return (
    <article
      className={`relative mx-auto min-h-[600px] w-full rounded-[24px] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] text-[var(--md-sys-color-on-surface)] shadow-xs ${
        compact ? "px-6 py-7" : "max-w-[780px] px-5 py-8 sm:px-10"
      } ${t.bodyClass}`}
    >
      {avatarUrl && (
        <img
          src={avatarUrl}
          alt="简历头像"
          className="float-right mb-2 ml-4 h-[92px] w-[74px] rounded-xl border border-[var(--md-sys-color-outline-variant)] object-cover shadow-xs"
        />
      )}
      <div className="space-y-1.5 text-[13.5px] leading-relaxed [overflow-wrap:anywhere]">
        {renderedLines}

        {streaming && (
          <span
            style={{ backgroundColor: t.accent }}
            className="inline-block h-4 w-1.5 animate-pulse align-middle"
          />
        )}
      </div>
    </article>
  );
});

const GENERATION_STAGES = [
  { minSec: 0, title: "筛选经历", desc: "挑选与目标岗位最相关的项目…" },
  { minSec: 3, title: "拆解 STAR", desc: "厘清个人职责与工程取舍…" },
  { minSec: 6, title: "核对事实", desc: "剔除空话，保留可验证交付…" },
  { minSec: 10, title: "单页排版", desc: "提炼亮点，收束为一页 A4…" },
] as const;

export function M3WavyProgress({
  progress,
  color,
  label,
}: {
  progress: number;
  color: string;
  label: string;
}) {
  const { reducedMotion } = useMotionPreference();
  const pct = Math.max(8, Math.min(96, progress));
  // Build a seamless repeating sine wave path spanning 0..1200 (wavelength = 28px, amplitude = 3.2px)
  const wavelength = 28;
  const amp = 3.2;
  const midY = 7;
  let waveD = `M 0 ${midY}`;
  for (let x = 0; x < 1200; x += wavelength) {
    const q1 = x + wavelength * 0.25;
    const h = x + wavelength * 0.5;
    const q3 = x + wavelength * 0.75;
    const end = x + wavelength;
    waveD += ` Q ${q1} ${midY - amp} ${h} ${midY} Q ${q3} ${midY + amp} ${end} ${midY}`;
  }

  return (
    <div
      className="relative flex h-4 w-full items-center"
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      {/* Active wavy portion */}
      <div
        className="relative h-4 shrink-0 overflow-hidden transition-[width] duration-500 ease-out"
        style={{ width: `${pct}%` }}
      >
        {reducedMotion ? (
          <svg
            viewBox="0 0 1200 14"
            preserveAspectRatio="none"
            className="h-4 w-[1200px] max-w-none"
          >
            <path
              d={waveD}
              fill="none"
              stroke={color}
              strokeWidth="3.5"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <motion.svg
            viewBox="0 0 1200 14"
            preserveAspectRatio="none"
            className="h-4 w-[1200px] max-w-none"
            animate={{ x: [0, -wavelength] }}
            transition={{ duration: 0.9, repeat: Infinity, ease: "linear" }}
          >
            <path
              d={waveD}
              fill="none"
              stroke={color}
              strokeWidth="3.5"
              strokeLinecap="round"
            />
          </motion.svg>
        )}
      </div>

      {/* M3 Expressive gap + flat inactive track + end stop dot */}
      <div className="ml-2 flex min-w-0 flex-1 items-center gap-1.5">
        <div
          className="h-[4px] flex-1 rounded-full"
          style={{ backgroundColor: `${color}24` }}
        />
        <span
          className="size-[4px] shrink-0 rounded-full"
          style={{ backgroundColor: color }}
        />
      </div>
    </div>
  );
}

export const GeneratingResumeCanvas = memo(function GeneratingResumeCanvas({
  targetRole,
  theme,
  experienceTitles,
  elapsedSec: elapsedSecProp,
}: {
  targetRole: string;
  theme: VisualTheme;
  experienceTitles: string[];
  elapsedSec?: number;
}) {
  const { reducedMotion } = useMotionPreference();
  const announcePolite = useAnnounce("polite");
  const stageAnnouncerRef = useRef<ReturnType<typeof createStageAnnouncer> | null>(null);
  if (stageAnnouncerRef.current === null) {
    stageAnnouncerRef.current = createStageAnnouncer(announcePolite);
  }
  const [internalElapsedSec, setInternalElapsedSec] = useState(0);
  useEffect(() => {
    if (elapsedSecProp !== undefined) return;
    const timer = setInterval(() => setInternalElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [elapsedSecProp]);
  const elapsedSec = elapsedSecProp ?? internalElapsedSec;
  const t = THEMES[theme];
  const stageIdx = GENERATION_STAGES.reduce(
    (acc, stage, idx) => (elapsedSec >= stage.minSec ? idx : acc),
    0,
  );
  const current = GENERATION_STAGES[stageIdx]!;

  useEffect(() => {
    const message =
      stageIdx === 0
        ? `开始生成简历，${current.title}：${current.desc}`
        : `${current.title}：${current.desc}`;
    stageAnnouncerRef.current?.announceStage(`${stageIdx}:${current.title}`, message);
  }, [stageIdx, current.title, current.desc]);
  // Smoothly approach 92% as elapsedSec increases
  const progressPct = Math.min(92, 18 + elapsedSec * 6.5);
  const pulseClass = reducedMotion ? "" : "animate-pulse";

  return (
    <div className="mx-auto min-h-[560px] w-full max-w-[780px] rounded-[20px] border border-[var(--md-sys-color-outline-variant)]/70 bg-white px-6 py-8 shadow-xs sm:px-10">
      {/* Live stage header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[var(--md-sys-color-surface-container-low)] px-4 py-3.5">
        <div className="flex items-center gap-3">
          {reducedMotion ? (
            <span
              className="relative flex size-9 shrink-0 items-center justify-center rounded-full text-white"
              style={{ backgroundColor: t.accent }}
            >
              <Sparkles className="size-4" />
            </span>
          ) : (
            <motion.span
              className="relative flex size-9 shrink-0 items-center justify-center rounded-full text-white"
              style={{ backgroundColor: t.accent }}
              animate={{ scale: [1, 1.07, 1] }}
              transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut" }}
            >
              <Sparkles className="size-4" />
            </motion.span>
          )}
          <div className="min-w-0">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={current.title}
                initial={{ opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3 }}
                transition={{ duration: 0.16 }}
              >
                <div className="text-sm font-semibold text-[#1f1f1f]">
                  {current.title}
                </div>
                <div className="text-xs text-[#444746]">
                  {current.desc}
                </div>
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
        <div className="rounded-full bg-white px-2.5 py-1 text-xs font-medium tabular-nums text-[#444746]">
          {elapsedSec}s
        </div>
      </div>

      {/* Material 3 Expressive Wavy Progress Bar */}
      <div className="mt-5 space-y-2">
        <M3WavyProgress progress={progressPct} color={t.accent} label="简历生成进度" />
        <div className="flex items-center justify-between gap-2 text-[11px]">
          {GENERATION_STAGES.map((s, idx) => {
            const active = idx === stageIdx;
            const done = idx < stageIdx;
            return (
              <span
                key={s.title}
                className={`transition-colors ${
                  active
                    ? "font-semibold text-[#1f1f1f]"
                    : done
                      ? "text-[#444746]"
                      : "text-[var(--app-color-text-muted)]"
                }`}
              >
                {s.title}
              </span>
            );
          })}
        </div>
      </div>

      {/* A4 paper skeleton preview */}
      <div className="mt-8 space-y-6">
        <div className="space-y-2.5 border-b border-[var(--md-sys-color-outline-variant)]/50 pb-5">
          <div className="flex items-center gap-3">
            <div className={`h-6 w-32 ${pulseClass} rounded-md bg-[var(--md-sys-color-surface-container)]`} />
            <span
              className="rounded-full px-2.5 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: `${t.accent}14`,
                color: t.accent,
              }}
            >
              {targetRole}
            </span>
          </div>
          <div className={`h-3.5 w-3/4 ${pulseClass} rounded bg-[var(--md-sys-color-surface-container-low)]`} />
          <div className={`h-3 w-1/2 ${pulseClass} rounded bg-[var(--md-sys-color-surface-container-low)]`} />
        </div>

        <div className="space-y-5">
          {(experienceTitles.length > 0
            ? experienceTitles.slice(0, 3)
            : ["核心项目经历一", "核心项目经历二"]
          ).map((title, idx) => (
            <div key={`${title}-${idx}`} className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--md-sys-color-on-surface-variant)]">
                  {title}
                </span>
                <div className={`h-3 w-20 ${pulseClass} rounded bg-[var(--md-sys-color-surface-container-low)]`} />
              </div>
              <div className="space-y-1.5 pl-2">
                <div className={`h-3 w-11/12 ${pulseClass} rounded bg-[var(--md-sys-color-surface-container-low)]`} />
                <div className={`h-3 w-4/5 ${pulseClass} rounded bg-[var(--md-sys-color-surface-container-low)]`} />
                <div className={`h-3 w-2/3 ${pulseClass} rounded bg-[var(--md-sys-color-surface-container-low)]`} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});

export const DesigningOverlay = memo(function DesigningOverlay({
  prompt,
  aiStages,
  elapsedSec: elapsedSecProp,
}: {
  prompt: string;
  aiStages: string[];
  elapsedSec?: number;
}) {
  const { reducedMotion } = useMotionPreference();
  const [internalElapsedSec, setInternalElapsedSec] = useState(0);
  useEffect(() => {
    if (elapsedSecProp !== undefined) return;
    const timer = setInterval(() => setInternalElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [elapsedSecProp]);
  const elapsedSec = elapsedSecProp ?? internalElapsedSec;
  const activeStage = aiStages.at(-1) || `正在构思「${prompt || "定制"}」视觉方案…`;
  const progressPct = Math.min(94, 18 + aiStages.length * 18 + elapsedSec * 3.5);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      className="absolute inset-0 z-20 flex items-center justify-center overflow-hidden rounded-[20px] bg-white/65 backdrop-blur-[4px]"
    >
      {/* Subtle sweeping shimmer light across the resume sheet */}
      {!reducedMotion && (
        <motion.div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 w-1/2 -skew-x-12 bg-gradient-to-r from-transparent via-[#6366f1]/12 to-transparent"
          animate={{ x: ["-120%", "260%"] }}
          transition={{ duration: 2.1, repeat: Infinity, ease: "easeInOut" }}
        />
      )}

      <motion.div
        initial={{ scale: 0.96, y: 8 }}
        animate={{ scale: 1, y: 0 }}
        exit={{ scale: 0.96, y: -6 }}
        transition={{ type: "spring", stiffness: 380, damping: 28 }}
        className="relative w-full max-w-sm rounded-[24px] border border-[var(--md-sys-color-outline-variant)]/80 bg-white/95 p-5 shadow-xl"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            {reducedMotion ? (
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-tr from-[#2563eb] via-[#6366f1] to-[#a855f7] text-white shadow-xs">
                <Palette className="size-4" />
              </span>
            ) : (
              <motion.span
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-tr from-[#2563eb] via-[#6366f1] to-[#a855f7] text-white shadow-xs"
                animate={{ rotate: [0, 12, -10, 0], scale: [1, 1.08, 1] }}
                transition={{ duration: 2, repeat: Infinity, ease: "easeInOut" }}
              >
                <Palette className="size-4" />
              </motion.span>
            )}
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={activeStage}
                initial={{ opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3 }}
                transition={{ duration: 0.16 }}
                className="min-w-0"
              >
                <div className="truncate text-sm font-semibold text-[#1f1f1f]">{activeStage}</div>
                <div className="truncate text-xs text-[#444746]">
                  {aiStages.length > 0 ? `第 ${aiStages.length} 步 · AI 实时构图` : "AI 设计师就绪"}
                </div>
              </motion.div>
            </AnimatePresence>
          </div>
          <span className="shrink-0 rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-0.5 text-xs font-medium tabular-nums text-[#444746]">
            {elapsedSec}s
          </span>
        </div>

        <div className="mt-4">
          <M3WavyProgress progress={progressPct} color="#5b4ce6" label="简历视觉定制进度" />
        </div>

        {aiStages.length > 1 && (
          <ul className="mt-3 space-y-1 text-[11px] text-[#444746]">
            {aiStages.slice(-3).map((st, i, arr) => (
              <li
                key={`${st}-${i}`}
                className={`flex items-center gap-1.5 truncate ${
                  i === arr.length - 1 ? "font-medium text-[#1f1f1f]" : "text-[var(--app-color-text-muted)]"
                }`}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-[#5b4ce6]" />
                <span className="truncate">{st}</span>
              </li>
            ))}
          </ul>
        )}
      </motion.div>
    </motion.div>
  );
});

interface ResumeBuildControlsProps {
  defaultRole: string;
  externalRoleSync: { role: string; ts: number } | null;
  targetJdRef: RefObject<string>;
  roleInputRef?: RefObject<HTMLInputElement | null>;
  hasData: boolean;
  streaming: boolean;
  onBuild: (targetRole: string, targetJd: string) => void;
  onStopBuild: () => void;
  onGoToProfile: () => void;
}

const ResumeBuildControls = memo(function ResumeBuildControls({
  defaultRole,
  externalRoleSync,
  targetJdRef,
  roleInputRef,
  hasData,
  streaming,
  onBuild,
  onStopBuild,
  onGoToProfile,
}: ResumeBuildControlsProps) {
  const [roleInput, setRoleInput] = useState<string>();
  const [targetJd, setTargetJd] = useState("");
  const targetRole = roleInput ?? defaultRole;

  useEffect(() => {
    if (!externalRoleSync) return;
    setRoleInput(externalRoleSync.role);
  }, [externalRoleSync]);

  return (
    <div className="rounded-[18px] bg-white p-3">
      <div className="flex flex-wrap items-end gap-2.5 sm:gap-3">
        <FormField label="目标岗位" className="min-w-0 basis-full sm:basis-64">
          {(controlProps) => (
            <AccessibleInput
              {...controlProps}
              ref={roleInputRef}
              name="role"
              value={targetRole}
              disabled={streaming}
              onChange={(e) => setRoleInput(e.target.value)}
              placeholder="如前端开发实习生…"
              className="w-full rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3.5 py-2.5 text-sm text-[var(--md-sys-color-on-surface)] transition-colors focus:bg-white focus:ring-1 focus:ring-[var(--md-sys-color-primary)]/45 disabled:opacity-60 sm:px-4"
            />
          )}
        </FormField>
        <FormField label="岗位要求（选填）" className="min-w-0 basis-full sm:flex-1 sm:basis-56">
          {(controlProps) => (
            <AccessibleTextarea
              {...controlProps}
              name="requirements"
              rows={1}
              value={targetJd}
              disabled={streaming}
              onChange={(e) => {
                const next = e.target.value;
                targetJdRef.current = next;
                setTargetJd(next);
              }}
              placeholder="粘贴招聘原文或关键词…"
              className="max-h-32 w-full resize-none rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3.5 py-2.5 text-sm text-[var(--md-sys-color-on-surface)] transition-colors [field-sizing:content] focus:bg-white focus:ring-1 focus:ring-[var(--md-sys-color-primary)]/45 disabled:opacity-60 sm:px-4"
            />
          )}
        </FormField>
        {hasData ? (
          streaming ? (
            <button
              type="button"
              onClick={onStopBuild}
              className="inline-flex h-10 w-full shrink-0 items-center justify-center gap-2 rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-4 text-sm font-medium text-[var(--md-sys-color-on-surface)] transition-colors hover:border-[var(--md-sys-color-error)]/40 hover:bg-[var(--md-sys-color-error-container)]/40 hover:text-[var(--md-sys-color-error)] sm:w-auto"
            >
              <Square className="size-3.5 fill-current" />
              停止生成
            </button>
          ) : (
            <button
              type="button"
              disabled={!targetRole.trim()}
              onClick={() => onBuild(targetRole, targetJd)}
              className="inline-flex h-10 w-full shrink-0 items-center justify-center gap-1.5 rounded-full bg-[var(--md-sys-color-primary)] px-5 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45 sm:w-auto"
            >
              <Sparkles className="size-4" />
              生成简历
            </button>
          )
        ) : (
          <button
            type="button"
            onClick={onGoToProfile}
            className="inline-flex h-10 w-full shrink-0 items-center justify-center rounded-full border border-[var(--md-sys-color-outline-variant)] px-4 text-sm font-medium text-[var(--md-sys-color-primary)] hover:bg-[var(--md-sys-color-primary-container)]/40 sm:w-auto"
          >
            去建档
          </button>
        )}
      </div>
    </div>
  );
});

interface VisualDesignPanelProps {
  visualPanelId: string;
  designing: boolean;
  hasCustomCss: boolean;
  designNote?: string;
  designError: string | null;
  designErrorId: string;
  draftPromptRef: RefObject<string>;
  draftBoldnessRef: RefObject<DesignBoldness>;
  resetPromptSignal: number;
  onDesignVisual: (prompt: string, boldness: DesignBoldness) => void;
  onResetVisual: () => void;
}

const VisualDesignPanel = memo(function VisualDesignPanel({
  visualPanelId,
  designing,
  hasCustomCss,
  designNote,
  designError,
  designErrorId,
  draftPromptRef,
  draftBoldnessRef,
  resetPromptSignal,
  onDesignVisual,
  onResetVisual,
}: VisualDesignPanelProps) {
  const [visualPrompt, setVisualPrompt] = useState(() => draftPromptRef.current);
  const [boldness, setBoldness] = useState<DesignBoldness>(() => draftBoldnessRef.current);
  const lastResetSignalRef = useRef(resetPromptSignal);

  useEffect(() => {
    if (resetPromptSignal !== lastResetSignalRef.current) {
      lastResetSignalRef.current = resetPromptSignal;
      draftPromptRef.current = "";
      setVisualPrompt("");
    }
  }, [resetPromptSignal, draftPromptRef]);

  return (
    <motion.div
      id={visualPanelId}
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.18 }}
      className="overflow-hidden"
    >
      <div className="mt-2.5 space-y-2.5 border-t border-[var(--md-sys-color-outline-variant)]/50 pt-3">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            onDesignVisual(visualPrompt, boldness);
          }}
        >
          <FormField
            label="视觉风格描述"
            layout="inline"
            invalid={Boolean(designError)}
            describedBy={designError ? designErrorId : undefined}
            className="min-w-0 flex-1 basis-56"
          >
            {(controlProps) => (
              <AccessibleInput
                {...controlProps}
                type="text"
                value={visualPrompt}
                disabled={designing}
                onChange={(e) => {
                  const next = e.target.value;
                  draftPromptRef.current = next;
                  setVisualPrompt(next);
                }}
                placeholder="输入风格或官网链接（如：瑞士两栏 / Linear 深色页首）"
                className="min-w-0 flex-1 rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3.5 py-2 text-xs text-[var(--md-sys-color-on-surface)] transition-colors focus:bg-white disabled:opacity-60"
              />
            )}
          </FormField>
          <button
            type="submit"
            disabled={designing || !visualPrompt.trim()}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--md-sys-color-primary)] px-3.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45"
          >
            <Sparkles className={`size-3.5 ${designing ? "animate-spin" : ""}`} />
            {designing ? "设计中…" : "应用"}
          </button>
          {hasCustomCss && (
            <button
              type="button"
              disabled={designing}
              onClick={onResetVisual}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border border-[var(--md-sys-color-outline-variant)] px-3 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-low)] disabled:opacity-45"
            >
              <RotateCcw className="size-3" />
              默认
            </button>
          )}
        </form>
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-1.5">
            {STYLE_INSPIRATIONS.map((item) => (
              <button
                key={item.label}
                type="button"
                disabled={designing}
                onClick={() => {
                  draftPromptRef.current = item.prompt;
                  setVisualPrompt(item.prompt);
                  onDesignVisual(item.prompt, boldness);
                }}
                className="compact-target rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-1 text-[11px] text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-primary-container)]/60 hover:text-[var(--md-sys-color-on-primary-container)] disabled:opacity-50"
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="w-full sm:w-auto">
            <TactileStepSlider
              label="视觉张力"
              options={BOLDNESS_OPTIONS}
              value={boldness}
              disabled={designing}
              onChange={(next) => {
                draftBoldnessRef.current = next;
                setBoldness(next);
              }}
              compact
            />
          </div>
        </div>
        {designNote && (
          <p className="text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
            当前风格：{designNote}
          </p>
        )}
        {designError && (
          <p
            id={designErrorId}
            role="alert"
            className="text-xs text-[var(--md-sys-color-error)]"
          >
            {designError}
          </p>
        )}
      </div>
    </motion.div>
  );
});

interface AiEditCommandBarProps {
  aiEditing: boolean;
  aiEditError: string | null;
  aiEditErrorId: string;
  onAiEdit: (instruction: string) => Promise<boolean>;
}

const AiEditCommandBar = memo(function AiEditCommandBar({
  aiEditing,
  aiEditError,
  aiEditErrorId,
  onAiEdit,
}: AiEditCommandBarProps) {
  const [aiEditPrompt, setAiEditPrompt] = useState("");

  return (
    <div className="space-y-2">
      <div className="gemini-spark-box" data-active={aiEditing}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = aiEditPrompt.trim();
            if (aiEditing || !trimmed) return;
            void onAiEdit(trimmed).then((ok) => {
              if (ok) setAiEditPrompt("");
            });
          }}
          className="flex items-center gap-2 rounded-[23px] bg-white px-4 py-2"
        >
          <Sparkles
            className={`size-4 shrink-0 text-[var(--md-sys-color-primary)] ${
              aiEditing ? "animate-spin" : ""
            }`}
          />
          <FormField
            label="AI 精修"
            layout="inline"
            invalid={Boolean(aiEditError)}
            describedBy={aiEditError ? aiEditErrorId : undefined}
            className="min-w-0 flex-1"
            labelClassName="shrink-0 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)]"
          >
            {(controlProps) => (
              <AccessibleInput
                {...controlProps}
                variant="embedded"
                type="text"
                value={aiEditPrompt}
                disabled={aiEditing}
                onChange={(e) => setAiEditPrompt(e.target.value)}
                placeholder="告诉 AI 怎么改这份简历（如：把第一段压缩成 2 条要点、突出系统设计）…"
                className="min-w-0 flex-1 bg-transparent py-1 text-sm text-[var(--md-sys-color-on-surface)] disabled:opacity-60"
              />
            )}
          </FormField>
          <button
            type="submit"
            aria-label="执行 AI 精修"
            disabled={aiEditing || !aiEditPrompt.trim()}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--md-sys-color-primary)] text-white transition-opacity hover:opacity-90 disabled:bg-[var(--md-sys-color-surface-container)] disabled:text-[var(--md-sys-color-on-surface-variant)]/45"
          >
            {aiEditing ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ArrowUp className="size-4" />
            )}
          </button>
        </form>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 px-1">
        {AI_EDIT_PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            disabled={aiEditing}
            onClick={() => void onAiEdit(preset.prompt)}
            className="rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-colors hover:bg-[var(--md-sys-color-primary-container)] hover:text-[var(--md-sys-color-on-primary-container)] disabled:opacity-45"
          >
            {preset.label}
          </button>
        ))}
        {aiEditError && (
          <span
            id={aiEditErrorId}
            role="alert"
            className="ml-auto text-[11px] text-[var(--md-sys-color-error)]"
          >
            {aiEditError}
          </span>
        )}
      </div>
    </div>
  );
});

interface ResumeBuilderViewProps {
  store: ClientOfferHuntDatabase;
  onStoreUpdated: StoreUpdater;
  onGoToProfile: () => void;
  resetSignal?: number;
  focusResumeId?: string | null;
  onFocusResumeConsumed?: () => void;
}

const RESUME_BUILDER_MATERIAL_ELEMENTS = [
  "md-filled-button",
  "md-filled-tonal-button",
  "md-icon-button",
] as const;

export const ResumeBuilderView = memo(function ResumeBuilderView({
  store,
  onStoreUpdated,
  onGoToProfile,
  resetSignal,
  focusResumeId,
  onFocusResumeConsumed,
}: ResumeBuilderViewProps) {
  useMaterialElements(RESUME_BUILDER_MATERIAL_ELEMENTS);
  const [activeBuildRole, setActiveBuildRole] = useState(
    () => store.profile.targetRoles[0] ?? "",
  );
  const [externalRoleSync, setExternalRoleSync] = useState<{ role: string; ts: number } | null>(
    null,
  );
  const targetJdRef = useRef("");
  const [latexById, setLatexById] = useState<Record<string, string>>({});
  const [loadingLatexId, setLoadingLatexId] = useState<string | null>(null);
  const [theme] = useState<VisualTheme>("offerhunter");
  const [streaming, setStreaming] = useState(false);
  const [liveMarkdown, setLiveMarkdown] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(store.generatedResumes[0]?.id ?? null);
  const [viewMode, setViewMode] = useState<"outline" | "latex">("outline");
  const [handoffKey, setHandoffKey] = useState(0);
  const [handoffGlow, setHandoffGlow] = useState(false);

  useEffect(() => {
    if (!focusResumeId) return;
    setSelectedId(focusResumeId);
    setViewMode("outline");
    setHandoffKey((k) => k + 1);
    setHandoffGlow(true);
    onFocusResumeConsumed?.();
    const timer = window.setTimeout(() => setHandoffGlow(false), 1100);
    return () => window.clearTimeout(timer);
  }, [focusResumeId, onFocusResumeConsumed]);
  const [isEditing, setIsEditing] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const roleInputRef = useRef<HTMLInputElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const streams = useAbortableStreams(resetSignal);
  const streamRafRef = useRef<number | null>(null);
  const streamBufferRef = useRef("");
  const aiEditRafRef = useRef<number | null>(null);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAiPreviewFlushRef = useRef<number>(0);
  const [editedById, setEditedById] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [showAvatar, setShowAvatar] = useState(true);
  const draftVisualPromptRef = useRef("");
  const draftBoldnessRef = useRef<DesignBoldness>("balanced");
  const [activeDesignPrompt, setActiveDesignPrompt] = useState("");
  const [resetVisualPromptSignal, setResetVisualPromptSignal] = useState(0);
  const [showVisualPanel, setShowVisualPanel] = useState(false);
  const visualPanelId = useId();
  const [designing, setDesigning] = useState(false);
  const [designStages, setDesignStages] = useState<string[]>([]);
  const [designError, setDesignError] = useState<string | null>(null);
  const designErrorId = useId();
  const [savingEdit, setSavingEdit] = useState(false);
  const [aiEditing, setAiEditing] = useState(false);
  const [aiEditError, setAiEditError] = useState<string | null>(null);
  const aiEditErrorId = useId();
  const announcePolite = useAnnounce("polite");
  const announceAssertive = useAnnounce("assertive");
  const prevErrorRef = useRef<string | null>(null);
  const prevAiEditErrorRef = useRef<string | null>(null);
  const prevDesignErrorRef = useRef<string | null>(null);

  useEffect(() => {
    if (!prevErrorRef.current && error) {
      announceAssertive(error);
    }
    prevErrorRef.current = error;
  }, [error, announceAssertive]);

  useEffect(() => {
    if (aiEditError && aiEditError !== prevAiEditErrorRef.current) {
      announceAssertive(aiEditError);
    }
    prevAiEditErrorRef.current = aiEditError;
  }, [aiEditError, announceAssertive]);

  useEffect(() => {
    if (designError && designError !== prevDesignErrorRef.current) {
      announceAssertive(designError);
    }
    prevDesignErrorRef.current = designError;
  }, [designError, announceAssertive]);

  const cancelStreamRaf = useCallback(() => {
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current);
      streamRafRef.current = null;
    }
  }, []);

  const cancelAiEditRaf = useCallback(() => {
    if (aiEditRafRef.current !== null) {
      cancelAnimationFrame(aiEditRafRef.current);
      aiEditRafRef.current = null;
    }
  }, []);

  const clearPreviewTimer = useCallback(() => {
    if (previewTimerRef.current !== null) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cancelStreamRaf();
      cancelAiEditRaf();
      clearPreviewTimer();
    };
  }, [cancelStreamRaf, cancelAiEditRaf, clearPreviewTimer]);

  async function handleAiEdit(rawInstruction: string): Promise<boolean> {
    if (!selected || aiEditing) return false;
    const instruction = rawInstruction.trim();
    if (!instruction) return false;
    const targetId = selected.id;
    const controller = streams.start("ai-edit");
    setAiEditing(true);
    setAiEditError(null);
    announcePolite("正在进行 AI 简历精修");
    lastAiPreviewFlushRef.current = 0;
    try {
      const res = await fetch("/api/edit-resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resumeId: targetId,
          instruction,
          currentMarkdown: activeMarkdown,
        }),
        signal: controller.signal,
      });

      if (controller.signal.aborted) return false;

      const contentType = res.headers.get("content-type") ?? "";
      if (!res.ok || !contentType.includes("text/event-stream") || !res.body) {
        const data = (await res.json().catch(() => ({}))) as Partial<StoreMutationResult> & {
          error?: string;
        };
        if (controller.signal.aborted) return false;
        if (!res.ok || !data.patch || typeof data.updatedAt !== "number") {
          setAiEditError(data.error || "AI 精修失败，请重试。");
          return false;
        }
        onStoreUpdated((prev) =>
          applyStoreMutation(prev, { patch: data.patch!, updatedAt: data.updatedAt! }),
        );
        setEditedById((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
        announcePolite("AI 简历精修已完成");
        return true;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const sanitizer = new AiEditStreamSanitizer();
      let currentEvent = "message";
      let completed = false;
      let readerClosed = false;

      try {
        while (true) {
          if (controller.signal.aborted) break;
          const { done, value } = await reader.read();
          if (done) {
            readerClosed = true;
            break;
          }
          if (controller.signal.aborted) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";

          for (const rawLine of lines) {
            if (controller.signal.aborted) break;
            const line = rawLine.trimEnd();
            if (line.startsWith("event:")) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              const payloadStr = line.slice(5).trim();
              if (!payloadStr) continue;
              try {
                const payload = JSON.parse(payloadStr) as Partial<StoreMutationResult> & {
                  text?: string;
                  error?: string;
                };
                if (controller.signal.aborted) break;
                if (currentEvent === "delta" && payload.text) {
                  sanitizer.push(payload.text);
                  if (aiEditRafRef.current === null && sanitizer.hasContent) {
                    aiEditRafRef.current = requestAnimationFrame(() => {
                      aiEditRafRef.current = null;
                      if (!controller.signal.aborted && sanitizer.hasContent) {
                        const snapshot = sanitizer.getSnapshot();
                        setEditedById((prev) => ({ ...prev, [targetId]: snapshot }));
                      }
                    });
                  }
                } else if (
                  currentEvent === "done" &&
                  payload.patch &&
                  typeof payload.updatedAt === "number"
                ) {
                  completed = true;
                  cancelAiEditRaf();
                  const patchResult: StoreMutationResult = {
                    patch: payload.patch,
                    updatedAt: payload.updatedAt,
                  };
                  onStoreUpdated((prev) => applyStoreMutation(prev, patchResult));
                  setEditedById((prev) => {
                    const next = { ...prev };
                    delete next[targetId];
                    return next;
                  });
                  announcePolite("AI 简历精修已完成");
                } else if (currentEvent === "error") {
                  setAiEditError(payload.error || "AI 精修失败，请重试。");
                }
              } catch {
                // ignore malformed frame
              }
            }
          }
        }
      } finally {
        if (!readerClosed) {
          await reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore if lock already released
        }
      }

      if (!completed && !controller.signal.aborted) {
        cancelAiEditRaf();
        setEditedById((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
      }
      return completed;
    } catch (err) {
      cancelAiEditRaf();
      if (!isAbortError(err)) {
        setAiEditError("网络中断，AI 精修失败。");
      }
      return false;
    } finally {
      if (streams.release("ai-edit", controller)) {
        cancelAiEditRaf();
        setAiEditing(false);
      }
    }
  }

  async function commitEditedMarkdown(recordId: string, nextMd: string) {
    if (savingEdit) return;
    setSavingEdit(true);
    announcePolite("正在保存简历修改");
    try {
      const res = await fetch("/api/store", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save_resume_markdown", id: recordId, markdown: nextMd }),
      });
      if (res.ok) {
        const result = (await res.json()) as StoreMutationResult;
        onStoreUpdated((prev) => applyStoreMutation(prev, result));
        setEditedById((prev) => {
          const next = { ...prev };
          delete next[recordId];
          return next;
        });
        announcePolite("简历修改已保存");
      }
    } finally {
      setSavingEdit(false);
    }
  }

  const fallbackMaterialAvatar = useMemo(
    () =>
      store.materials
        .filter((m) => m.enabled && m.format === "image" && (m.imageUrl || m.dataUrl))
        .map((m) => m.imageUrl ?? resolveMaterialImageUrl(m.dataUrl, store.profile.avatarUrl))
        .find(Boolean),
    [store.materials, store.profile.avatarUrl],
  );
  const historyTimeById = useMemo(() => {
    const map = new Map<string, string>();
    for (const rec of store.generatedResumes) {
      map.set(rec.id, formatHistoryTime(rec.createdAt));
    }
    return map;
  }, [store.generatedResumes]);
  const experienceTitles = useMemo(
    () => store.profile.experiences.map((e) => e.projectName || e.role || e.company),
    [store.profile.experiences],
  );
  const effectiveAvatarUrl = showAvatar
    ? (store.profile.avatarUrl ?? fallbackMaterialAvatar)
    : undefined;
  const avatarPreviewUrl = useAvatarPreviewUrl(effectiveAvatarUrl);
  const hasAnyAvatar = Boolean(store.profile.avatarUrl || fallbackMaterialAvatar);

  const selected: ClientGeneratedResumeRecord | null =
    store.generatedResumes.find((r) => r.id === selectedId) ?? store.generatedResumes[0] ?? null;

  useEffect(() => {
    if (!selected || selected.detailLoaded !== false) return;
    let cancelled = false;
    fetch(`/api/store?resumeId=${encodeURIComponent(selected.id)}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("resume detail fetch failed"))))
      .then((data: { resume?: ClientGeneratedResumeRecord }) => {
        if (cancelled || !data.resume) return;
        const fullResume = data.resume;
        onStoreUpdated((prev) => ({
          ...prev,
          generatedResumes: prev.generatedResumes.map((r) =>
            r.id === fullResume.id ? fullResume : r,
          ),
        }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selected?.id, selected?.detailLoaded, onStoreUpdated]);

  useEffect(() => {
    if (viewMode !== "latex" || !selected) return;
    if (selected.latex !== undefined || latexById[selected.id] !== undefined) return;
    let cancelled = false;
    setLoadingLatexId(selected.id);
    fetch(`/api/store?resumeId=${encodeURIComponent(selected.id)}&field=latex`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("latex fetch failed"))))
      .then((data: { id?: string; latex?: string }) => {
        if (cancelled) return;
        setLatexById((prev) => ({ ...prev, [selected.id]: data.latex ?? "" }));
      })
      .catch(() => {
        if (cancelled) return;
        setLatexById((prev) => ({ ...prev, [selected.id]: "" }));
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingLatexId((cur) => (cur === selected.id ? null : cur));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [viewMode, selected, latexById]);

  const isModified = Boolean(
    selected && editedById[selected.id] !== undefined && editedById[selected.id] !== selected.markdown,
  );

  const activeMarkdown = streaming
    ? liveMarkdown
    : selected
      ? (editedById[selected.id] ?? selected.markdown)
      : "";

  const activeMarkdownRef = useRef(activeMarkdown);
  activeMarkdownRef.current = activeMarkdown;

  const [previewMarkdown, setPreviewMarkdown] = useState(activeMarkdown);
  const prevFlushContextRef = useRef({
    selectedId: selected?.id ?? null,
    isEditing,
    aiEditing,
    streaming,
    showAvatar,
  });

  useEffect(() => {
    const prev = prevFlushContextRef.current;
    const currentSelectedId = selected?.id ?? null;
    const contextChanged =
      prev.selectedId !== currentSelectedId ||
      (prev.isEditing && !isEditing) ||
      (prev.aiEditing && !aiEditing) ||
      (prev.streaming && !streaming) ||
      prev.showAvatar !== showAvatar;

    prevFlushContextRef.current = {
      selectedId: currentSelectedId,
      isEditing,
      aiEditing,
      streaming,
      showAvatar,
    };

    if (streaming) {
      clearPreviewTimer();
      return;
    }

    if (!isEditing || contextChanged) {
      clearPreviewTimer();
      setPreviewMarkdown(activeMarkdown);
      return;
    }

    if (aiEditing) {
      const now = Date.now();
      const elapsed = now - lastAiPreviewFlushRef.current;
      if (elapsed >= 250) {
        clearPreviewTimer();
        lastAiPreviewFlushRef.current = now;
        setPreviewMarkdown(activeMarkdown);
      } else if (previewTimerRef.current === null) {
        previewTimerRef.current = setTimeout(() => {
          previewTimerRef.current = null;
          lastAiPreviewFlushRef.current = Date.now();
          setPreviewMarkdown(activeMarkdownRef.current);
        }, 250 - elapsed);
      }
      return;
    }

    clearPreviewTimer();
    previewTimerRef.current = setTimeout(() => {
      previewTimerRef.current = null;
      setPreviewMarkdown(activeMarkdown);
    }, 200);

    return clearPreviewTimer;
  }, [activeMarkdown, selected?.id, isEditing, aiEditing, streaming, showAvatar, clearPreviewTimer]);

  const hasData = Boolean(
    store.profile.name ||
      store.profile.experiences.length ||
      store.profile.facts.length ||
      store.materials.some((m) => m.enabled),
  );

  const handleStopBuild = useCallback(() => {
    cancelStreamRaf();
    const hadActiveController = streams.has("build");
    streams.abort("build");
    if (hadActiveController) {
      announcePolite("已停止生成简历");
    }
    trackEvent("resume_aborted");
  }, [cancelStreamRaf]);

  const handleBuild = useCallback(
    async (targetRole: string, targetJd: string) => {
      const controller = streams.start("build");
      cancelStreamRaf();
      streamBufferRef.current = "";
      setActiveBuildRole(targetRole);
      setStreaming(true);
      setLiveMarkdown("");
      setError(null);
      setViewMode("outline");
      setIsEditing(false);
      announcePolite("开始生成定制简历");
      let announcedStreamingContent = false;

      try {
        const res = await fetch("/api/build-resume", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetRole, targetJd, style: theme }),
          signal: controller.signal,
        });

        if (controller.signal.aborted) return;

        if (!res.ok || !res.body) {
          const err = await res.json().catch(() => ({ error: "生成失败" }));
          if (controller.signal.aborted) return;
          setError(err.error || "生成失败");
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let readerClosed = false;

        try {
          while (true) {
            if (controller.signal.aborted) break;
            const { done, value } = await reader.read();
            if (done) {
              readerClosed = true;
              break;
            }
            if (controller.signal.aborted) break;
            buf += decoder.decode(value, { stream: true });
            const frames = buf.split("\n\n");
            buf = frames.pop() ?? "";

            for (const frame of frames) {
              if (controller.signal.aborted) break;
              let evName = "";
              let dataStr = "";
              for (const line of frame.split("\n")) {
                if (line.startsWith("event:")) evName = line.slice(6).trim();
                else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
              }
              if (!dataStr) continue;
              const parsed = JSON.parse(dataStr);
              if (controller.signal.aborted) break;
              if (evName === "delta" && parsed.text) {
                if (!announcedStreamingContent) {
                  announcedStreamingContent = true;
                  announcePolite("正在输出简历内容");
                }
                streamBufferRef.current += parsed.text;
                if (streamRafRef.current === null) {
                  streamRafRef.current = requestAnimationFrame(() => {
                    streamRafRef.current = null;
                    setLiveMarkdown(streamBufferRef.current);
                  });
                }
              } else if (evName === "result") {
                cancelStreamRaf();
                if (parsed.patch && typeof parsed.updatedAt === "number") {
                  onStoreUpdated((prev) =>
                    applyStoreMutation(prev, {
                      patch: parsed.patch,
                      updatedAt: parsed.updatedAt,
                    }),
                  );
                }
                if (parsed.id) setSelectedId(parsed.id);
                announcePolite("定制简历已生成");
              } else if (evName === "error") {
                setError(parsed.message || "生成出错");
              }
            }
          }
        } finally {
          if (!readerClosed) {
            await reader.cancel().catch(() => {});
          }
          try {
            reader.releaseLock();
          } catch {
            // ignore if lock already released
          }
        }
      } catch (err) {
        if (!isAbortError(err)) {
          setError("流式连接中断");
        }
      } finally {
        if (streams.release("build", controller)) {
          cancelStreamRaf();
          setStreaming(false);
        }
      }
    },
    [announcePolite, cancelStreamRaf, onStoreUpdated, streams, theme],
  );

  const resolveResumeDocHtml = useCallback(
    (markdown: string) => {
      if (!markdown.trim()) return "";
      const markdownModified = Boolean(selected && markdown !== selected.markdown);
      // Preserve exact HTML when imported from 投递 or already rendered, unless user edited markdown or applied customCss
      if (!markdownModified && selected?.html && !selected.customCss && showAvatar) {
        return selected.html;
      }
      return buildResumeDocumentHtml(markdown, {
        title: selected ? `${selected.targetRole} - 定制简历` : "OfferHunt 定制简历",
        avatarUrl: effectiveAvatarUrl,
        customCss: selected?.customCss,
      });
    },
    [selected, effectiveAvatarUrl, showAvatar],
  );

  const rawResumeDocHtml = useMemo(() => {
    if (streaming) return "";
    return resolveResumeDocHtml(previewMarkdown);
  }, [streaming, previewMarkdown, resolveResumeDocHtml]);

  const liveResumeDocHtml = useMemo(
    () => (rawResumeDocHtml ? hydrateAvatarHtml(rawResumeDocHtml, avatarPreviewUrl) : ""),
    [rawResumeDocHtml, avatarPreviewUrl],
  );

  const handleDesignVisual = useCallback(
    async (rawPrompt: string, boldness: DesignBoldness) => {
      if (!selected || designing || streaming) return;
      const prompt = rawPrompt.trim();
      if (!prompt) return;
      const controller = streams.start("design-visual");
      setActiveDesignPrompt(prompt);
      setDesigning(true);
      setDesignStages([]);
      setDesignError(null);
      announcePolite("开始定制简历视觉风格");
      const stageAnnouncer = createStageAnnouncer(announcePolite);
      try {
        await streamPostSse<Partial<StoreMutationResult>>(
          "/api/design-resume",
          { resumeId: selected.id, prompt, boldness },
          {
            onTrace(ev) {
              if (controller.signal.aborted) return;
              const stage = (ev as { stage?: string })?.stage?.trim();
              if (stage) {
                setDesignStages((prev) => [...prev, stage]);
                stageAnnouncer.announceStage(stage, stage);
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
                announcePolite("简历视觉定制已完成");
              }
            },
            onError(msg) {
              if (controller.signal.aborted) return;
              setDesignError(msg);
            },
          },
          controller.signal,
        );
      } catch (err) {
        if (!isAbortError(err)) {
          setDesignError("视觉定制请求中断，请重试。");
        }
      } finally {
        if (streams.release("design-visual", controller)) {
          setDesigning(false);
        }
      }
    },
    [announcePolite, selected, designing, streaming, onStoreUpdated, streams],
  );

  const handleResetVisual = useCallback(async () => {
    if (!selected || designing || streaming) return;
    const controller = streams.start("design-visual");
    setDesigning(true);
    setDesignError(null);
    announcePolite("正在重置简历视觉风格");
    try {
      const res = await fetch("/api/design-resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resumeId: selected.id, action: "reset" }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const data = (await res.json().catch(() => ({}))) as Partial<StoreMutationResult> & {
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (res.ok && data.patch && typeof data.updatedAt === "number") {
        const result: StoreMutationResult = {
          patch: data.patch,
          updatedAt: data.updatedAt,
        };
        onStoreUpdated((prev) => applyStoreMutation(prev, result));
        setActiveDesignPrompt("");
        setResetVisualPromptSignal((n) => n + 1);
        announcePolite("已恢复默认简历样式");
      } else {
        setDesignError(data.error || "重置视觉样式失败，请重试。");
      }
    } catch (err) {
      if (!isAbortError(err)) {
        setDesignError("网络中断，重置视觉样式失败。");
      }
    } finally {
      if (streams.release("design-visual", controller)) {
        setDesigning(false);
      }
    }
  }, [announcePolite, selected, designing, streaming, onStoreUpdated, streams]);

  const handleBuildTrigger = useCallback(
    (role: string, jd: string) => {
      void handleBuild(role, jd);
    },
    [handleBuild],
  );

  const handleDesignVisualTrigger = useCallback(
    (prompt: string, nextBoldness: DesignBoldness) => {
      void handleDesignVisual(prompt, nextBoldness);
    },
    [handleDesignVisual],
  );

  const handleResetVisualTrigger = useCallback(() => {
    void handleResetVisual();
  }, [handleResetVisual]);

  const handleAiEditRef = useRef(handleAiEdit);
  handleAiEditRef.current = handleAiEdit;
  const handleAiEditTrigger = useCallback((instruction: string) => {
    return handleAiEditRef.current(instruction);
  }, []);

  function exportPdf() {
    if (!activeMarkdown.trim()) return;
    trackEvent("resume_exported", { format: "pdf", customCss: Boolean(selected?.customCss) });
    const isPreviewUpToDate = previewMarkdown === activeMarkdown;
    const frameWin = iframeRef.current?.contentWindow;
    if (isPreviewUpToDate && frameWin && viewMode === "outline" && !streaming) {
      frameWin.focus();
      frameWin.print();
      return;
    }
    const rawHtmlToPrint =
      isPreviewUpToDate && rawResumeDocHtml
        ? rawResumeDocHtml
        : resolveResumeDocHtml(activeMarkdown);
    const tempFrame = document.createElement("iframe");
    tempFrame.setAttribute("sandbox", "allow-same-origin allow-modals");
    tempFrame.setAttribute("aria-hidden", "true");
    tempFrame.tabIndex = -1;
    tempFrame.style.position = "fixed";
    tempFrame.style.width = "0";
    tempFrame.style.height = "0";
    tempFrame.style.border = "0";
    tempFrame.style.opacity = "0";
    tempFrame.style.pointerEvents = "none";

    let cleaned = false;
    let loadTimeoutId: number | undefined;
    let fallbackTimeoutId: number | undefined;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (loadTimeoutId !== undefined) window.clearTimeout(loadTimeoutId);
      if (fallbackTimeoutId !== undefined) window.clearTimeout(fallbackTimeoutId);
      tempFrame.remove();
    };

    loadTimeoutId = window.setTimeout(cleanup, 10_000);

    tempFrame.addEventListener(
      "load",
      () => {
        if (loadTimeoutId !== undefined) {
          window.clearTimeout(loadTimeoutId);
          loadTimeoutId = undefined;
        }
        const printWin = tempFrame.contentWindow;
        if (!printWin) {
          cleanup();
          return;
        }
        printWin.addEventListener("afterprint", cleanup, { once: true });
        fallbackTimeoutId = window.setTimeout(cleanup, 60_000);
        try {
          printWin.focus();
          printWin.print();
        } catch {
          cleanup();
        }
      },
      { once: true },
    );

    document.body.appendChild(tempFrame);
    tempFrame.srcdoc = hydrateAvatarHtml(rawHtmlToPrint, effectiveAvatarUrl);
  }

  async function handleDelete(id: string) {
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete_generated_resume", id }),
    });
    if (res.ok) {
      setEditedById((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setLatexById((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      const result = (await res.json()) as StoreMutationResult;
      onStoreUpdated((prev) => applyStoreMutation(prev, result));
    }
    setPendingDeleteId(null);
  }

  return (
    <DeferredMotionConfig>
    <div className="space-y-3">
      <ResumeBuildControls
        defaultRole={store.profile.targetRoles[0] ?? ""}
        externalRoleSync={externalRoleSync}
        targetJdRef={targetJdRef}
        roleInputRef={roleInputRef}
        hasData={hasData}
        streaming={streaming}
        onBuild={handleBuildTrigger}
        onStopBuild={handleStopBuild}
        onGoToProfile={onGoToProfile}
      />

      {error && (
        <div
          role="alert"
          aria-live="off"
          className="flex items-center gap-2.5 rounded-[20px] bg-[var(--md-sys-color-error-container)] px-4 py-3 text-xs text-[var(--md-sys-color-error)]"
        >
          <AlertCircle aria-hidden="true" className="size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: Only show History List when there are multiple versions */}
        {store.generatedResumes.length > 1 && (
          <aside className="lg:col-span-3">
            <div className="overflow-hidden rounded-[24px] bg-[var(--md-sys-color-surface-container-lowest)] shadow-xs">
              <div className="flex items-center justify-between border-b border-[var(--md-sys-color-outline-variant)]/60 px-4 py-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--md-sys-color-on-surface)]">
                  <History className="size-4 text-[var(--md-sys-color-primary)]" />
                  已生成版本
                </div>
                <span className="rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
                  {store.generatedResumes.length}
                </span>
              </div>
              <div className="flex snap-x gap-1.5 overflow-x-auto p-2 lg:block lg:space-y-1 lg:overflow-visible">
                {store.generatedResumes.map((rec) => {
                  const isActive = !streaming && selected?.id === rec.id;
                  const hasLocalEdit =
                    editedById[rec.id] !== undefined && editedById[rec.id] !== rec.markdown;
                  const createdTime = historyTimeById.get(rec.id) ?? "";
                  return (
                    <div
                      key={rec.id}
                      className={`group flex w-[188px] shrink-0 snap-start items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs transition-colors lg:w-auto ${
                        isActive
                          ? "bg-[var(--md-sys-color-primary-container)]/65 text-[var(--md-sys-color-on-primary-container)]"
                          : "hover:bg-[var(--md-sys-color-surface-container-low)]"
                      }`}
                    >
                      <button
                        type="button"
                        aria-current={isActive ? "true" : undefined}
                        onClick={() => {
                          setSelectedId(rec.id);
                        }}
                        className="min-w-0 flex-1 py-0.5 text-left"
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-semibold text-[var(--md-sys-color-on-surface)]">
                            {rec.targetRole}
                          </span>
                          {hasLocalEdit && (
                            <span className="shrink-0 rounded-full bg-[var(--md-sys-color-primary-container)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--md-sys-color-on-primary-container)]">
                              已编辑
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
                          {createdTime}
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-label={`删除版本 ${rec.targetRole}（${createdTime}）`}
                        onClick={() => setPendingDeleteId(rec.id)}
                        className="shrink-0 rounded-lg p-1.5 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-error-container)]/70 hover:text-[var(--md-sys-color-error)]"
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </aside>
        )}

        {/* Right: Dynamic Live HTML Outline Canvas */}
        <section className={store.generatedResumes.length > 1 ? "lg:col-span-9" : "lg:col-span-12"}>
          {!selected && !streaming ? (
            <div className="mx-auto max-w-[780px] rounded-[20px] bg-white p-8 sm:p-12">
              <h2 className="text-xl font-semibold">{store.profile.name || "简历预览"}</h2>
              <p className="mt-2 text-sm leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                {hasData ? "填好目标岗位即可生成一页简历。" : "先去建档，上传简历或写一段经历。"}
              </p>
              {store.profile.experiences.length > 0 && (
                <section className="mt-8">
                  <h3 className="mb-2 text-sm font-semibold">可用经历</h3>
                  {store.profile.experiences.map((exp) => (
                    <p
                      key={exp.id}
                      className="border-t border-[var(--md-sys-color-outline-variant)]/60 py-3 text-sm"
                    >
                      {exp.projectName || exp.role || exp.company}
                    </p>
                  ))}
                </section>
              )}
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* Clean Single-Row Toolbar + Collapsible Visual Language Drawer */}
              <div className="rounded-[20px] bg-white px-4 py-2.5 shadow-[0_1px_4px_rgba(15,23,42,0.04)]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {!streaming && selected && viewMode === "outline" && (
                      <button
                        type="button"
                        aria-expanded={showVisualPanel}
                        aria-controls={visualPanelId}
                        onClick={() => setShowVisualPanel((v) => !v)}
                        className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                          showVisualPanel || selected.customCss
                            ? "bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]"
                            : "bg-[var(--md-sys-color-surface-container-low)] text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container)]"
                        }`}
                      >
                        <Palette className="size-3.5" aria-hidden="true" />
                        <span>{designing ? "视觉定制中…" : "定制视觉"}</span>
                      </button>
                    )}
                    {streaming && (
                      <div className="inline-flex items-center gap-2 text-xs text-[var(--md-sys-color-primary)]">
                        <span className="size-2 animate-pulse rounded-full bg-[var(--md-sys-color-primary)]" />
                        <span className="tabular-nums">
                          {liveMarkdown.trim() ? (
                            `正在撰写 · ${liveMarkdown.trim().length} 字`
                          ) : (
                            <ElapsedTimer prefix="构思中 · " suffix="s" />
                          )}
                        </span>
                      </div>
                    )}
                    {hasAnyAvatar && !streaming && (
                      <button
                        type="button"
                        aria-pressed={showAvatar}
                        onClick={() => setShowAvatar((v) => !v)}
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                          showAvatar
                            ? "bg-[var(--md-sys-color-surface-container-low)] text-[var(--md-sys-color-on-surface)]"
                            : "text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-low)]"
                        }`}
                      >
                        {showAvatar ? (
                          <UserCircle2 className="size-3.5" aria-hidden="true" />
                        ) : (
                          <UserX className="size-3.5" aria-hidden="true" />
                        )}
                        {showAvatar ? "头像" : "无头像"}
                      </button>
                    )}
                    {!streaming && selected?.sourceOfferId && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-700">
                        双向同步中
                      </span>
                    )}
                    {!streaming &&
                      selected &&
                      store.profile.updatedAt > (selected.syncedProfileAt ?? selected.createdAt) && (
                        <button
                          type="button"
                          onClick={() => {
                            setExternalRoleSync({ role: selected.targetRole, ts: Date.now() });
                            void handleBuild(selected.targetRole, targetJdRef.current);
                          }}
                          className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-100"
                        >
                          档案有新进展 · 同步更新
                        </button>
                      )}
                    {!streaming && isModified && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--md-sys-color-secondary-container)] px-2.5 py-1 text-[11px] font-medium text-[var(--md-sys-color-on-secondary-container)]">
                        {savingEdit ? "保存中…" : "未保存修改"}
                      </span>
                    )}
                  </div>

                  {!streaming && selected && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {viewMode === "outline" && (
                        <>
                          <ResumeEvidence
                            scope="builder"
                            store={store}
                            snapshot={selected.evidence}
                            markdown={activeMarkdown}
                            modified={isModified}
                            onEdit={(line) => {
                              setIsEditing(true);
                              requestAnimationFrame(() => {
                                const field = editor.current;
                                if (!field) return;
                                const lines = field.value.split("\n");
                                let start = 0;
                                for (let i = 0; i < line; i++) start += lines[i].length + 1;
                                field.focus();
                                field.setSelectionRange(start, start + lines[line].length);
                                field.scrollIntoView({ block: "nearest" });
                              });
                            }}
                          />
                          <md-filled-tonal-button
                            disabled={aiEditing}
                            onClick={() => {
                              if (aiEditing) return;
                              if (isEditing && selected && isModified) {
                                void commitEditedMarkdown(selected.id, activeMarkdown);
                              }
                              setIsEditing((v) => !v);
                            }}
                          >
                            <span slot="icon" className="inline-flex items-center">
                              {isEditing ? <Check className="size-4" /> : <Pencil className="size-4" />}
                            </span>
                            {isEditing ? (savingEdit ? "保存中" : "保存") : "编辑"}
                          </md-filled-tonal-button>
                        </>
                      )}
                      <md-icon-button
                        aria-label={viewMode === "outline" ? "切换 LaTeX 源码" : "返回简历预览"}
                        onClick={() => {
                          const nextMode = viewMode === "outline" ? "latex" : "outline";
                          setViewMode(nextMode);
                          if (nextMode === "latex") setIsEditing(false);
                        }}
                      >
                        {viewMode === "outline" ? (
                          <Code2 className="size-4" />
                        ) : (
                          <FileText className="size-4" />
                        )}
                      </md-icon-button>
                      <md-icon-button
                        aria-label="复制内容"
                        onClick={async () => {
                          const latexText = latexById[selected.id] ?? selected.latex ?? "";
                          await navigator.clipboard.writeText(
                            viewMode === "latex" ? latexText : activeMarkdown,
                          );
                          setCopied(true);
                          announcePolite(
                            viewMode === "latex" ? "已复制 LaTeX 源码" : "已复制简历内容",
                          );
                          setTimeout(() => setCopied(false), 1500);
                        }}
                      >
                        {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                      </md-icon-button>
                      <md-filled-button onClick={exportPdf}>
                        <span slot="icon" className="inline-flex items-center">
                          <Printer className="size-4" />
                        </span>
                        PDF
                      </md-filled-button>
                    </div>
                  )}
                </div>

                <AnimatePresence initial={false}>
                  {showVisualPanel && !streaming && selected && viewMode === "outline" && (
                    <VisualDesignPanel
                      visualPanelId={visualPanelId}
                      designing={designing}
                      hasCustomCss={Boolean(selected.customCss)}
                      designNote={selected.designNote}
                      designError={designError}
                      designErrorId={designErrorId}
                      draftPromptRef={draftVisualPromptRef}
                      draftBoldnessRef={draftBoldnessRef}
                      resetPromptSignal={resetVisualPromptSignal}
                      onDesignVisual={handleDesignVisualTrigger}
                      onResetVisual={handleResetVisualTrigger}
                    />
                  )}
                </AnimatePresence>
              </div>

              {viewMode === "outline" || streaming ? (
                !streaming && isEditing && selected ? (
                  <div className="space-y-3">
                    {/* Signature gemini-spark-box AI Command Bar */}
                    <AiEditCommandBar
                      aiEditing={aiEditing}
                      aiEditError={aiEditError}
                      aiEditErrorId={aiEditErrorId}
                      onAiEdit={handleAiEditTrigger}
                    />

                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                      {/* Live Markdown Studio Pane */}
                      <div className="flex flex-col overflow-hidden rounded-[20px] border border-transparent bg-white shadow-[0_1px_4px_rgba(15,23,42,0.04)] transition-colors focus-within:border-[var(--md-sys-color-primary)]/70">
                        <div className="flex items-center justify-between px-4 pt-3 pb-2">
                          <div className="flex items-center gap-2 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)]">
                            <span>Markdown</span>
                            <span className="tabular-nums text-[var(--app-color-text-muted)]">{activeMarkdown.trim().length} 字</span>
                            {selected.sourceOfferId && (
                              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                                同步至投递页
                              </span>
                            )}
                          </div>
                          {isModified && (
                            <button
                              type="button"
                              onClick={() => {
                                clearPreviewTimer();
                                setEditedById((prev) => {
                                  const next = { ...prev };
                                  delete next[selected.id];
                                  return next;
                                });
                                setPreviewMarkdown(selected.markdown);
                              }}
                              className="compact-target-tight shrink-0 rounded-md px-1 text-[11px] text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
                            >
                              撤销修改
                            </button>
                          )}
                        </div>
                        <FormField
                          label="编辑简历内容（Markdown）"
                          className="flex flex-1 flex-col gap-0"
                          labelClassName="px-5 pt-1 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]"
                        >
                          {(controlProps) => (
                            <AccessibleTextarea
                              {...controlProps}
                              variant="embedded"
                              ref={editor}
                              value={activeMarkdown}
                              disabled={aiEditing}
                              onChange={(e) =>
                                setEditedById((prev) => ({
                                  ...prev,
                                  [selected.id]: e.target.value,
                                }))
                              }
                              spellCheck={false}
                              placeholder="编辑 Markdown 正文…"
                              className="min-h-[640px] w-full flex-1 resize-y bg-white px-5 pb-5 pt-2 font-mono text-[12.5px] leading-7 text-zinc-800 disabled:opacity-60"
                            />
                          )}
                        </FormField>
                      </div>

                      {/* Live Preview Pane (sandboxed A4 iframe reflecting AI custom CSS) */}
                      <ResumePreviewFrame
                        iframeRef={iframeRef}
                        title="简历实时预览"
                        srcDoc={liveResumeDocHtml}
                        inert={designing}
                        className="min-h-[700px] w-full rounded-[20px] bg-white shadow-[0_1px_4px_rgba(15,23,42,0.04)]"
                        overlay={
                          <AnimatePresence>
                            {designing && (
                              <DesigningOverlay
                                prompt={activeDesignPrompt}
                                aiStages={designStages}
                              />
                            )}
                          </AnimatePresence>
                        }
                      />
                    </div>
                  </div>
                ) : streaming && !liveMarkdown.trim() ? (
                  <GeneratingResumeCanvas
                    targetRole={activeBuildRole}
                    theme={theme}
                    experienceTitles={experienceTitles}
                  />
                ) : streaming ? (
                  <LiveHtmlOutline
                    markdown={activeMarkdown}
                    theme={theme}
                    streaming={streaming}
                    avatarUrl={effectiveAvatarUrl}
                  />
                ) : (
                  <motion.div
                    key={handoffKey > 0 ? `handoff-${handoffKey}` : selected?.id ?? "preview"}
                    initial={handoffKey > 0 ? { opacity: 0.35, y: 12, scale: 0.986 } : false}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={{ type: "spring", stiffness: 360, damping: 30 }}
                    className={`relative w-full rounded-[20px] transition-shadow duration-700 ${
                      handoffGlow
                        ? "ring-2 ring-[var(--md-sys-color-primary)]/45 shadow-[0_8px_32px_rgba(11,87,208,0.14)]"
                        : ""
                    }`}
                  >
                    <ResumePreviewFrame
                      iframeRef={iframeRef}
                      title={selected ? `${selected.targetRole} 简历预览` : "简历预览"}
                      srcDoc={liveResumeDocHtml}
                      inert={designing}
                      className="h-[min(1080px,calc(100dvh-210px))] min-h-[680px] w-full rounded-[20px] border border-[var(--md-sys-color-outline-variant)]/60 bg-white shadow-xs"
                      overlay={
                        <AnimatePresence>
                          {designing && (
                            <DesigningOverlay
                              prompt={activeDesignPrompt}
                              aiStages={designStages}
                            />
                          )}
                        </AnimatePresence>
                      }
                    />
                  </motion.div>
                )
              ) : (
                <pre
                  tabIndex={0}
                  role="region"
                  aria-label={selected ? `${selected.targetRole} LaTeX 源码` : "简历 LaTeX 源码"}
                  className="font-code max-h-[620px] overflow-auto rounded-[24px] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] p-6 text-xs leading-relaxed text-[var(--md-sys-color-on-surface)]"
                >
                  {selected
                    ? loadingLatexId === selected.id
                      ? "正在加载 LaTeX 源码…"
                      : (latexById[selected.id] ?? selected.latex ?? "")
                    : ""}
                </pre>
              )}
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={Boolean(pendingDeleteId)}
        cssScope="builder"
        title="删除这个简历版本？"
        description="对应的本地修改也会一并移除，但不会影响你的个人档案和素材库。"
        confirmLabel="删除"
        fallbackFocusRef={roleInputRef}
        onCancel={() => setPendingDeleteId(null)}
        onConfirm={() => {
          if (pendingDeleteId) void handleDelete(pendingDeleteId);
        }}
      />
    </div>
    </DeferredMotionConfig>
  );
});
