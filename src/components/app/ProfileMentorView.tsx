"use client";

import { memo, type RefObject, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useMaterialElements } from "@/components/material/MaterialProvider";
import { AccessibleTextarea } from "@/components/ui/AccessibleControls";
import { ElapsedTimer } from "@/components/ui/ElapsedTimer";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import { StepStatusIndicator } from "@/components/ui/StepStatusIndicator";
import { Tab, TabList, TabPanel, Tabs } from "@/components/ui/Tabs";
import type { StepSliderOption, TactileStepSliderProps } from "@/components/ui/TactileStepSlider";
import {
  ChevronDown,
  CornerDownLeft,
  Plus,
  ArrowUp,
  Paperclip,
  ArrowUpRight,
  CloudUpload,
  Loader2,
} from "lucide-react";
import { buildMaterialsFormData } from "@/lib/client/extract-material";
import { useAbortableStreams } from "@/lib/client/use-abortable-streams";
import { isAbortError, streamPostSse } from "@/lib/sse";
import type { ClientOfferHuntDatabase, MentorMessage, ProfileExperience } from "@/lib/storage/db";
import {
  applyStoreMutation,
  type StoreMutationResult,
  type StoreUpdater,
} from "@/lib/store-mutations";
import { trackEvent } from "@/lib/telemetry/client";
import type { ProgressStepEvent, RunSummary } from "@/lib/types";

type MentorTone = "mild" | "sharp" | "roast";

const MaterialVaultPanel = dynamic(
  () =>
    Promise.all([
      import("@/components/app/MaterialVaultPanel"),
      import("@/components/app/MaterialVaultPanel.css"),
    ]).then(([m]) => m.MaterialVaultPanel),
  {
    loading: () => (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-[12rem] items-center justify-center py-8 text-xs text-[var(--md-sys-color-on-surface-variant)]"
      >
        正在加载素材库…
      </div>
    ),
  },
);

const TactileStepSlider = dynamic<TactileStepSliderProps<MentorTone>>(
  () =>
    Promise.all([
      import("@/components/ui/TactileStepSlider"),
      import("@/components/ui/TactileStepSlider.css"),
    ]).then(([m]) => m.TactileStepSlider),
  {
    loading: () => (
      <div
        role="status"
        aria-live="polite"
        className="py-3 text-center text-xs text-[var(--md-sys-color-on-surface-variant)]"
      >
        正在加载风格滑块…
      </div>
    ),
  },
);

const MENTOR_TONES: readonly StepSliderOption<MentorTone>[] = [
  { id: "mild", label: "温和引导", emoji: "🍵", hint: "耐心鼓励，手把手拆解经历" },
  { id: "sharp", label: "犀利面试官", emoji: "🎯", hint: "直击硬伤，专注挖掘高信号亮点" },
  { id: "roast", label: "魔鬼压面", emoji: "🌶️", hint: "模拟大厂压力面，专挑最难顶的追问" },
];

const QUICK_START_PROMPTS = [
  {
    id: "ask_me",
    label: "不知道从哪说起，帮我问",
    primary: true,
    userText: "不知道从哪说起，先问我一个问题吧。",
    assistantQuestion:
      "先说一件最近做过的事：课程项目、比赛、社团或实习都行，大概做了什么？",
    followUpQuestions: [
      "课程项目 / 毕设",
      "比赛或社团经历",
      "实习或兼职",
    ],
  },
  {
    id: "campus_start",
    label: "从课程、比赛或社团开始",
    primary: false,
    userText: "我想从课程、比赛或社团经历开始。",
    assistantQuestion:
      "挑一个你花精力最多的课程项目、比赛或社团：做了什么，你主要负责哪一块？",
    followUpQuestions: [
      "课程大作业 / 毕设",
      "竞赛项目",
      "社团或学生工作",
    ],
  },
  {
    id: "blank_resume",
    label: "只有空白简历，一步步来",
    primary: false,
    userText: "我只有空白简历，一步步来吧。",
    assistantQuestion:
      "从头来。你现在什么专业，大概想找什么方向的岗位？",
    followUpQuestions: [
      "还没定具体岗位，先说专业",
      "有大概想投的方向",
    ],
  },
  {
    id: "three_questions",
    label: "先问我 3 个问题",
    primary: false,
    userText: "先问我 3 个问题。",
    assistantQuestion:
      "挑一两个答就行：\n1. 专业和想找的方向\n2. 最近做过的一件事（项目 / 比赛 / 活动）\n3. 常用的工具或技能",
    followUpQuestions: [
      "先答第 1 题：专业和方向",
      "先答第 2 题：做过的事",
      "先答第 3 题：常用工具和技能",
    ],
  },
] as const;

type QuickStartPrompt = (typeof QUICK_START_PROMPTS)[number];

function profileRankBadge(completeness: number): { emoji: string; label: string } {
  if (completeness >= 85) return { emoji: "🏆", label: "Offer 磁铁" };
  if (completeness >= 60) return { emoji: "⚡", label: "可以约面" };
  if (completeness >= 25) return { emoji: "🌱", label: "初具雏形" };
  return { emoji: "🥚", label: "空白画布" };
}

export interface MentorExternalTopic {
  id: number;
  text: string;
  relatedOffer?: { id: string; company: string; role: string };
}

interface ProfileMentorViewProps {
  store: ClientOfferHuntDatabase;
  active?: boolean;
  onStoreUpdated: StoreUpdater;
  onGoToBuilder: () => void;
  resetSignal?: number;
  externalTopic?: MentorExternalTopic | null;
  onExternalTopicConsumed?: () => void;
  onReturnToOffer?: (offerId: string, autoRetailor: boolean) => void;
}

function cleanDisplayText(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function cleanContactText(raw: string, hasLinks: boolean): string {
  let text = cleanDisplayText(raw)
    .replace(/[（(][^）)]*(公开可访问|HTTP\s*\d+|HR可核验|可核验)[^）)]*[）)]/gi, "")
    .replace(/(均?公开可访问|HTTP\s*200|HR可核验)/gi, "")
    .trim();

  if (hasLinks) {
    text = text
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/[|｜·•,，;；/]\s*([|｜·•,，;；/]\s*)+/g, " · ")
      .replace(/^[\s|｜·•,，;；/]+|[\s|｜·•,，;；/]+$/g, "")
      .trim();
  }

  return text;
}

export function formatLinkChip(link: { label: string; url: string; reachable?: boolean }) {
  const normalizedUrl = /^https?:\/\//i.test(link.url) ? link.url : `https://${link.url}`;
  let hostname = "";
  let shortPath = "";

  try {
    const parsed = new URL(normalizedUrl);
    hostname = parsed.hostname.replace(/^www\./i, "");
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length > 0 && /github\.com|gitlab\.com|gitee\.com/i.test(hostname)) {
      shortPath = `/${segments.slice(0, 2).join("/")}`;
    }
  } catch {
    hostname = link.url.replace(/^https?:\/\/(www\.)?/i, "").split("/")[0] || "作品链接";
  }

  const rawLabel = cleanDisplayText(link.label || "").trim();
  const isLabelRawUrl = /^https?:\/\//i.test(rawLabel) || rawLabel.includes("://");
  const displayLabel =
    rawLabel && !isLabelRawUrl && rawLabel.length <= 22 ? rawLabel : `${hostname}${shortPath}`;

  return { href: normalizedUrl, label: displayLabel, reachable: link.reachable };
}

function ExperienceRow({
  exp,
  onAnswer,
}: {
  exp: ProfileExperience;
  onAnswer: (question: string) => void;
}) {
  const title = exp.projectName || exp.role || exp.company || "未命名经历";
  const context = [exp.company, exp.role, exp.period].filter((part) => part && part !== title);
  return (
    <details className="group/row border-b border-[var(--md-sys-color-outline-variant)]/50 last:border-0">
      <summary className="flex cursor-pointer list-none items-start justify-between gap-3 py-4 hover:text-[var(--md-sys-color-primary)]">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold leading-snug">{title}</h3>
          {context.length > 0 && (
            <p className="mt-1 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
              {context.join("　")}
            </p>
          )}
          {exp.result && (
            <p className="mt-2 line-clamp-2 text-[13px] leading-relaxed group-open/row:line-clamp-none">
              {exp.result}
            </p>
          )}
        </div>
        <ChevronDown
          aria-hidden
          className="mt-0.5 size-4 shrink-0 transition-transform group-open/row:rotate-180"
        />
      </summary>
      <dl className="space-y-2 pb-4 text-[13px] leading-relaxed">
        {[
          ["背景", exp.situation],
          ["职责", exp.task],
          ["行动", exp.action.join("\n")],
        ].map(
          ([label, value]) =>
            value && (
              <div key={label} className="flex gap-3">
                <dt className="shrink-0 text-[var(--md-sys-color-on-surface-variant)]">{label}</dt>
                <dd className="whitespace-pre-line">{value}</dd>
              </div>
            ),
        )}
        {exp.gaps.length > 0 && (
          <div>
            <dt className="mb-1 font-medium">补充细节</dt>
            {exp.gaps.map((gap, i) => (
              <dd key={i}>
                <button
                  type="button"
                  onClick={() => onAnswer(`${title}：${gap}`)}
                  className="flex items-center gap-2 py-1.5 text-left text-[var(--md-sys-color-primary)] hover:underline"
                >
                  <Plus aria-hidden size={15} className="shrink-0" />
                  {gap}
                </button>
              </dd>
            ))}
          </div>
        )}
      </dl>
    </details>
  );
}

function Review({
  msg,
  question,
  onAnswer,
  onReturnToOffer,
}: {
  msg: MentorMessage;
  question: string | null;
  onAnswer: (question: string) => void;
  onReturnToOffer?: (offerId: string, autoRetailor: boolean) => void;
}) {
  return (
    <article className="space-y-5 text-sm leading-relaxed">
      <p className="whitespace-pre-line text-[15px] leading-[1.85]">{msg.content}</p>
      {Boolean(msg.redFlags?.length) && (
        <div>
          <h3 className="mb-2 text-[13px] font-semibold text-[var(--md-sys-color-on-surface-variant)]">
            逐句修改
          </h3>
          {msg.redFlags?.map((flag, i) => (
            <details
              key={i}
              className="group/flag border-b border-[var(--md-sys-color-outline-variant)]/50"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-3 hover:text-[var(--md-sys-color-primary)]">
                <span className="border-l-2 border-[var(--md-sys-color-primary)]/50 pl-3">
                  {flag.quote}
                </span>
                <ChevronDown
                  aria-hidden
                  className="size-4 shrink-0 transition-transform group-open/flag:rotate-180"
                />
              </summary>
              <div className="space-y-2 pb-4 pl-3.5">
                <p className="text-[var(--md-sys-color-on-surface-variant)]">{flag.issue}</p>
                {flag.fix && (
                  <p>
                    <strong className="mr-2 font-semibold text-[var(--md-sys-color-primary)]">
                      建议
                    </strong>
                    {flag.fix}
                  </p>
                )}
              </div>
            </details>
          ))}
        </div>
      )}
      {Boolean(msg.followUpQuestions?.length) && (
        <div className="space-y-1">
          <h3 className="mb-2 text-[13px] font-semibold text-[var(--md-sys-color-on-surface-variant)]">
            可以补充
          </h3>
          {msg.followUpQuestions?.map((q, i) => (
            <button
              key={i}
              type="button"
              aria-pressed={question === q}
              onClick={() => onAnswer(q)}
              className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-[var(--md-sys-color-primary)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] aria-pressed:bg-[var(--md-sys-color-primary-container)]"
            >
              {q}
              <CornerDownLeft aria-hidden className="size-4 shrink-0" />
            </button>
          ))}
        </div>
      )}
      {(msg.profileUpdatedNote || typeof msg.roastScore === "number") && (
        <footer className="flex items-start justify-between gap-3 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
          <span>{msg.profileUpdatedNote}</span>
          {typeof msg.roastScore === "number" && (
            <span className="shrink-0 tabular-nums">参考评分 {msg.roastScore}/100</span>
          )}
        </footer>
      )}
      {msg.relatedOffer && onReturnToOffer && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-100 bg-indigo-50/60 px-3.5 py-2 text-xs text-indigo-900">
          <span>已针对「{msg.relatedOffer.company}」更新档案与偏好</span>
          <button
            type="button"
            onClick={() => onReturnToOffer(msg.relatedOffer!.id, true)}
            className="shrink-0 rounded-full bg-indigo-600 px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
          >
            返回并按最新档案刷新投递包 →
          </button>
        </div>
      )}
    </article>
  );
}

interface MentorChatComposerProps {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  quickFileRef: RefObject<HTMLInputElement | null>;
  answeringQuestion: string | null;
  onClearAnsweringQuestion: () => void;
  hasRecentChat: boolean;
  running: boolean;
  busy: boolean;
  hasExperiences: boolean;
  tone: MentorTone;
  onToneChange: (tone: MentorTone) => void;
  onGoToBuilder: () => void;
  onUploadFiles: (files: FileList) => void;
  onSubmitMessage: (text: string) => void;
}

const MentorChatComposer = memo(function MentorChatComposer({
  inputRef,
  quickFileRef,
  answeringQuestion,
  onClearAnsweringQuestion,
  hasRecentChat,
  running,
  busy,
  hasExperiences,
  tone,
  onToneChange,
  onGoToBuilder,
  onUploadFiles,
  onSubmitMessage,
}: MentorChatComposerProps) {
  const [message, setMessage] = useState("");
  const [tonePopoverOpen, setTonePopoverOpen] = useState(false);
  const tonePopoverRef = useRef<HTMLDivElement>(null);
  const toneTriggerRef = useRef<HTMLButtonElement>(null);
  const tonePopoverId = useId();

  useEffect(() => {
    if (!tonePopoverOpen) return;
    function handleOutsideClick(e: MouseEvent) {
      if (tonePopoverRef.current && !tonePopoverRef.current.contains(e.target as Node)) {
        setTonePopoverOpen(false);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setTonePopoverOpen(false);
        toneTriggerRef.current?.focus();
      }
    }
    window.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [tonePopoverOpen]);

  return (
    <div className="short-vh-composer shrink-0 px-3 pb-2.5 pt-2 sm:px-8 sm:pb-6">
      <div className="gemini-spark-box mx-auto max-w-[44rem]" data-active={busy}>
        <form
          className="rounded-[23px] bg-white px-4 pb-2.5 pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = message.trim();
            if (busy || !trimmed) return;
            setMessage("");
            onSubmitMessage(trimmed);
          }}
        >
          {answeringQuestion && (
            <div className="mb-2 flex items-start gap-2 rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3 py-2 text-xs leading-relaxed">
              <span
                tabIndex={0}
                role="region"
                aria-label="正在回复的问题"
                className="max-h-16 flex-1 overflow-auto rounded-md"
              >
                {answeringQuestion}
              </span>
              <button
                type="button"
                onClick={onClearAnsweringQuestion}
                className="compact-target-tight shrink-0 rounded-md px-1 text-[var(--md-sys-color-primary)] hover:underline"
              >
                取消
              </button>
            </div>
          )}
          <AccessibleTextarea
            variant="embedded"
            ref={inputRef}
            name="experience"
            aria-label="和 AI 对话补全档案"
            rows={1}
            value={message}
            disabled={running}
            placeholder={
              answeringQuestion
                ? "直接回答，想到什么说什么…"
                : !hasRecentChat
                  ? "说说你做过什么，或拖入简历 / 粘贴截图…"
                  : "继续补充，或 Ctrl+V 粘贴截图 / 拖入文件…"
            }
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                if (message.trim()) e.currentTarget.form?.requestSubmit();
              }
            }}
            className="block max-h-[20dvh] min-h-9 w-full resize-none bg-transparent px-1 py-0.5 text-base leading-relaxed [field-sizing:content] sm:text-sm"
          />
          <div className="mt-2 flex items-center gap-1 sm:gap-2">
            <input
              ref={quickFileRef}
              type="file"
              multiple
              accept=".pdf,.docx,.png,.jpg,.jpeg,.webp,.gif,.md,.markdown,.txt,.rtf,.csv,.tsv,.json,.yaml,.yml,.tex,.html,.htm,.xml,.rst,.org,.log,.adoc,image/*"
              className="hidden"
              onChange={(e) => e.target.files && onUploadFiles(e.target.files)}
            />
            <button
              type="button"
              aria-label="上传素材"
              title="上传简历或项目素材"
              disabled={busy}
              onClick={() => quickFileRef.current?.click()}
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1.5 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-on-surface)] disabled:opacity-50 sm:gap-1.5 sm:px-2.5"
            >
              <Paperclip size={15} aria-hidden />
              <span>上传<span className="hidden sm:inline">素材</span></span>
            </button>
            {hasExperiences && !busy && (
              <button
                type="button"
                onClick={onGoToBuilder}
                className="shrink-0 rounded-full px-2 py-1.5 text-xs font-medium text-[var(--md-sys-color-primary)] transition-colors hover:bg-[var(--md-sys-color-primary-container)]/50 sm:px-2.5"
              >
                去写简历
              </button>
            )}
            <div ref={tonePopoverRef} className="relative ml-auto">
              <button
                ref={toneTriggerRef}
                type="button"
                disabled={busy}
                aria-expanded={tonePopoverOpen}
                aria-controls={tonePopoverId}
                onClick={() => setTonePopoverOpen((v) => !v)}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1.5 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-on-surface)] disabled:opacity-50 sm:px-2.5"
              >
                <span aria-hidden>
                  {MENTOR_TONES.find((t) => t.id === tone)?.emoji}
                </span>
                <span>{MENTOR_TONES.find((t) => t.id === tone)?.label}</span>
                <ChevronDown
                  size={13}
                  aria-hidden
                  className={`transition-transform ${tonePopoverOpen ? "rotate-180" : ""}`}
                />
              </button>
              {tonePopoverOpen && (
                <div
                  id={tonePopoverId}
                  data-css-scope="tone-slider"
                  className="absolute bottom-full right-0 z-30 mb-2.5 w-[min(17.5rem,calc(100vw-2rem))] rounded-2xl border border-[var(--md-sys-color-outline-variant)]/80 bg-white p-4 shadow-xl sm:w-64 sm:p-3.5"
                >
                  <TactileStepSlider
                    label="面试官风格"
                    options={MENTOR_TONES}
                    value={tone}
                    disabled={busy}
                    onChange={onToneChange}
                    compact
                  />
                </div>
              )}
            </div>
            <button
              type="submit"
              aria-label="发送"
              title="发送，Shift + Enter 换行"
              disabled={busy || !message.trim()}
              className="rounded-full bg-[var(--md-sys-color-primary)] p-2 text-white transition-all hover:opacity-90 disabled:bg-[var(--md-sys-color-surface-container)] disabled:text-[var(--md-sys-color-on-surface-variant)]"
            >
              <ArrowUp size={17} aria-hidden />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
});

const PROFILE_MENTOR_MATERIAL_ELEMENTS = ["md-linear-progress"] as const;

export const ProfileMentorView = memo(function ProfileMentorView({
  store,
  active = true,
  onStoreUpdated,
  onGoToBuilder,
  resetSignal,
  externalTopic,
  onExternalTopicConsumed,
  onReturnToOffer,
}: ProfileMentorViewProps) {
  useMaterialElements(PROFILE_MENTOR_MATERIAL_ELEMENTS);
  const [leftTab, setLeftTab] = useState<"profile" | "materials">("profile");
  const [showReview, setShowReview] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const dragDepthRef = useRef(0);
  const [tone, setTone] = useState<MentorTone>(() =>
    store.dialog.length === 0 && store.profile.experiences.length === 0 ? "mild" : "sharp",
  );
  const touchStartRef = useRef<{ x: number; y: number; t: number; ignored: boolean } | null>(null);
  const openingQuestionTrackedRef = useRef(false);
  const conversationStartedRef = useRef(false);
  const prevMaterialsCountRef = useRef(store.materials.length);
  const pendingAutoAnalyzeRef = useRef(false);
  const [instantStarter, setInstantStarter] = useState<QuickStartPrompt | null>(null);
  const [answeringQuestion, setAnsweringQuestion] = useState<string | null>(null);
  const [activeRelatedOffer, setActiveRelatedOffer] = useState<{
    id: string;
    company: string;
    role: string;
  } | null>(null);
  const [running, setRunning] = useState(false);
  const announcePolite = useAnnounce("polite");
  const lastStepAnnouncedRef = useRef<string>("");

  useEffect(() => {
    if (!externalTopic?.text) return;
    setAnsweringQuestion(externalTopic.text);
    setActiveRelatedOffer(externalTopic.relatedOffer ?? null);
    setShowReview(true);
    onExternalTopicConsumed?.();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [externalTopic, onExternalTopicConsumed]);

  async function removePreference(pref: string) {
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "remove_preference", preference: pref }),
    });
    if (res.ok) {
      const result = (await res.json()) as StoreMutationResult;
      onStoreUpdated((prev) => applyStoreMutation(prev, result));
    }
  }
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [traceSteps, setTraceSteps] = useState<ProgressStepEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!running) {
      lastStepAnnouncedRef.current = "";
      return;
    }
    const visibleSteps = traceSteps.filter((s) => s.label?.trim());
    const latestStep = visibleSteps.at(-1);
    const label = latestStep?.label || "正在思考…";
    const key = `${latestStep?.id ?? "thinking"}:${label}`;
    if (key === lastStepAnnouncedRef.current) return;
    lastStepAnnouncedRef.current = key;
    announcePolite(label);
  }, [running, traceSteps, announcePolite]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const quickFileRef = useRef<HTMLInputElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const streams = useAbortableStreams(resetSignal);

  const { profile, materials, dialog } = store;
  const enabledMatCount = useMemo(
    () => materials.filter((m) => m.enabled).length,
    [materials],
  );
  const tidyContact = useMemo(
    () => (profile.contact ? cleanContactText(profile.contact, profile.links.length > 0) : ""),
    [profile.contact, profile.links.length],
  );
  const linkChips = useMemo(
    () => profile.links.filter((l) => l.url?.trim()).map(formatLinkChip),
    [profile.links],
  );

  const lastMessage = dialog.at(-1);
  useEffect(() => {
    const pane = conversation.current;
    if (pane) pane.scrollTop = pane.scrollHeight;
  }, [lastMessage?.id, instantStarter?.id, running, pendingUserText, traceSteps.length, error]);

  useEffect(() => {
    if (dialog.length > 0 || openingQuestionTrackedRef.current) return;
    openingQuestionTrackedRef.current = true;
    trackEvent("assistant_question_shown", {
      stage: "welcome",
      isEmptyProfile: !profile.name && profile.experiences.length === 0,
      materialsCount: materials.length,
    });
  }, [dialog.length, profile.name, profile.experiences.length, materials.length]);

  const quickUploadRef = useRef<(files: FileList | File[]) => Promise<void>>(async () => {});

  useEffect(() => {
    if (!active) return;
    function handleWindowPaste(e: ClipboardEvent) {
      if (e.defaultPrevented) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const pastedFiles = items
        .filter((item) => item.kind === "file")
        .map((item, idx) => {
          const file = item.getAsFile();
          if (!file) return null;
          if (file.type.startsWith("image/") && (!file.name || file.name === "image.png")) {
            const ext = file.type.split("/")[1] || "png";
            return new File([file], `粘贴截图-${Date.now()}-${idx + 1}.${ext}`, {
              type: file.type,
            });
          }
          return file;
        })
        .filter((f): f is File => Boolean(f));
      if (pastedFiles.length > 0) {
        e.preventDefault();
        void quickUploadRef.current(pastedFiles);
      }
    }
    window.addEventListener("paste", handleWindowPaste);
    return () => window.removeEventListener("paste", handleWindowPaste);
  }, [active]);

  function answer(question: string) {
    if (running) return;
    setAnsweringQuestion(question);
    setShowReview(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function quickUploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    setError(null);
    setUploading(true);
    try {
      const prepared = await buildMaterialsFormData(list);
      if (!prepared.hasItems) {
        setError(prepared.clientErrors.join("；") || "文件解析失败");
        return;
      }
      const res = await fetch("/api/materials", { method: "POST", body: prepared.formData });
      const data = (await res.json()) as StoreMutationResult & {
        error?: string;
        warnings?: string[];
      };
      if (!res.ok) {
        setError(data.error || "上传失败");
        return;
      }
      onStoreUpdated((prev) => applyStoreMutation(prev, data));
      const warnings = [
        ...prepared.clientErrors,
        ...(Array.isArray(data.warnings) ? data.warnings : []),
      ];
      if (warnings.length > 0) {
        setError(warnings.join("；"));
      }
      setLeftTab("materials");
      if (materials.length === 0) {
        setShowReview(true);
      } else {
        setShowReview(false);
      }
    } catch {
      setError("上传失败，请检查网络后重试。");
    } finally {
      setUploading(false);
      if (quickFileRef.current) quickFileRef.current.value = "";
    }
  }
  quickUploadRef.current = quickUploadFiles;

  function stopMentor() {
    streams.abort("mentor");
    trackEvent("mentor_aborted");
  }

  function startGuidedConversation(prompt: QuickStartPrompt, sourceId?: string) {
    if (running || uploading) return;
    const isEmptyProfile = !profile.name && profile.experiences.length === 0;
    setError(null);
    setInstantStarter(prompt);
    setShowReview(true);

    if (dialog.length === 0 && !conversationStartedRef.current) {
      conversationStartedRef.current = true;
      trackEvent("conversation_started", {
        source: "quick_prompt",
        promptId: sourceId ?? prompt.id,
        isEmptyProfile,
      });
    }
    trackEvent("assistant_question_shown", {
      stage: "starter_question",
      promptId: sourceId ?? prompt.id,
      isEmptyProfile,
    });

    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function runMentor(opts?: { customMessage?: string; typedMessage?: string }) {
    const isTypedReply = opts?.customMessage === undefined;
    const text = (isTypedReply ? (opts?.typedMessage ?? "") : (opts?.customMessage ?? "")).trim();
    if (running || uploading || (!text && (isTypedReply || !enabledMatCount))) return;

    const isEmptyProfile = !profile.name && profile.experiences.length === 0;
    if (dialog.length === 0 && !conversationStartedRef.current) {
      conversationStartedRef.current = true;
      trackEvent("conversation_started", {
        source: text ? "typed" : "analyze_materials",
        isEmptyProfile,
      });
    }

    if (isTypedReply && text) {
      const userTurnCount = dialog.filter((m) => m.role === "user").length;
      trackEvent("user_replied", {
        turn: userTurnCount + 1,
        source: "typed",
        afterStarter: Boolean(instantStarter),
        hasAnsweringQuestion: Boolean(answeringQuestion),
        chars: text.length,
      });
    }

    const controller = streams.start("mentor");
    const activeQuestion = isTypedReply
      ? answeringQuestion ?? instantStarter?.assistantQuestion ?? null
      : null;
    if (text) {
      setPendingUserText(answeringQuestion ? `「${answeringQuestion}」\n${text}` : text);
      if (isTypedReply) {
        setAnsweringQuestion(null);
      }
    } else {
      setPendingUserText(null);
    }
    setShowReview(true);
    setError(null);
    setRunning(true);
    setTraceSteps([]);

    try {
      await streamPostSse<StoreMutationResult & { summary: RunSummary }>(
        "/api/mentor",
        {
          userMessage: text,
          answeringQuestion: activeQuestion ?? undefined,
          tone,
          ...(activeRelatedOffer ? { relatedOffer: activeRelatedOffer } : {}),
        },
        {
          onTrace(ev) {
            if (controller.signal.aborted) return;
            setTraceSteps((prev) => [...prev, ev as ProgressStepEvent]);
          },
          onResult(data) {
            if (controller.signal.aborted) return;
            setPendingUserText(null);
            setActiveRelatedOffer(null);
            setInstantStarter(null);
            onStoreUpdated((prev) => applyStoreMutation(prev, data));
            setLeftTab("profile");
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
        setError(e instanceof Error ? e.message : "请求失败");
      }
    } finally {
      if (streams.release("mentor", controller)) {
        setPendingUserText(null);
        setRunning(false);
      }
    }
  }

  const runMentorRef = useRef(runMentor);
  runMentorRef.current = runMentor;

  const handleClearAnsweringQuestion = useCallback(() => {
    setAnsweringQuestion(null);
  }, []);

  const handleSubmitMessage = useCallback((text: string) => {
    void runMentorRef.current({ typedMessage: text });
  }, []);

  const handleComposerUploadFiles = useCallback((files: FileList) => {
    void quickUploadRef.current(files);
  }, []);

  useEffect(() => {
    const prevCount = prevMaterialsCountRef.current;
    prevMaterialsCountRef.current = materials.length;
    if (prevCount === 0 && materials.length > 0) {
      pendingAutoAnalyzeRef.current = true;
    }
    if (pendingAutoAnalyzeRef.current && enabledMatCount > 0 && !uploading && !running) {
      pendingAutoAnalyzeRef.current = false;
      setShowReview(true);
      void runMentorRef.current({ customMessage: "" });
    }
  }, [materials.length, enabledMatCount, uploading, running]);

  const recentChat = dialog.slice(-8);
  const isFirstVisitOnboarding =
    dialog.length === 0 &&
    !profile.name &&
    profile.experiences.length === 0 &&
    materials.length === 0;
  const busy = running || uploading;
  const tabs = [
    { id: "profile", label: "个人档案" },
    { id: "materials", label: materials.length ? `素材库 ${materials.length}` : "素材库" },
  ] as const;

  const mobileTab: "review" | "profile" | "materials" = showReview ? "review" : leftTab;
  const mobileTabIndex = showReview ? 0 : leftTab === "profile" ? 1 : 2;
  function handleMobileTabChange(next: "review" | "profile" | "materials") {
    if (next === "review") {
      setShowReview(true);
    } else {
      setLeftTab(next);
      setShowReview(false);
    }
    if (typeof window !== "undefined" && window.matchMedia?.("(max-height: 520px)").matches) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }
  function selectMobileTab(idx: number) {
    if (idx <= 0) {
      setShowReview(true);
    } else if (idx === 1) {
      setLeftTab("profile");
      setShowReview(false);
    } else {
      setLeftTab("materials");
      setShowReview(false);
    }
  }

  const reviewPanelClassName = `short-vh-flow ${showReview ? "flex" : "hidden"} relative min-h-0 min-w-0 flex-1 flex-col lg:flex lg:h-full`;

  return (
    <Tabs value={mobileTab} onValueChange={handleMobileTabChange}>
    <div
      onTouchStart={(e) => {
        if (isFirstVisitOnboarding || e.touches.length !== 1) {
          touchStartRef.current = null;
          return;
        }
        const target = e.target as HTMLElement | null;
        const ignored = Boolean(
          target?.closest('input, textarea, select, pre, [role="slider"], [data-no-swipe]'),
        );
        const touch = e.touches[0]!;
        touchStartRef.current = { x: touch.clientX, y: touch.clientY, t: Date.now(), ignored };
      }}
      onTouchEnd={(e) => {
        const start = touchStartRef.current;
        touchStartRef.current = null;
        if (!start || start.ignored || isFirstVisitOnboarding || e.changedTouches.length !== 1) return;
        if (typeof window !== "undefined" && window.innerWidth >= 1024) return;
        const touch = e.changedTouches[0]!;
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        const dt = Date.now() - start.t;
        if (dt > 600 || Math.abs(dx) < 56 || Math.abs(dx) <= Math.abs(dy) * 1.5) return;
        if (dx < 0 && mobileTabIndex < 2) {
          selectMobileTab(mobileTabIndex + 1);
        } else if (dx > 0 && mobileTabIndex > 0) {
          selectMobileTab(mobileTabIndex - 1);
        }
      }}
      className={`short-vh-flow flex h-full min-h-0 flex-col overflow-hidden bg-white [overflow-wrap:anywhere] sm:rounded-[20px] ${
        isFirstVisitOnboarding ? "" : "lg:grid lg:grid-cols-[minmax(300px,29%)_1fr]"
      }`}
    >
      {!isFirstVisitOnboarding && (
        <TabList
          aria-label="建档视图"
          className="flex shrink-0 justify-evenly border-b border-[var(--md-sys-color-outline-variant)]/60 lg:hidden"
        >
          <Tab value="review" className="pane-tab">
            AI 对话
          </Tab>
          {tabs.map(({ id, label }) => (
            <Tab key={id} value={id} className="pane-tab">
              {label}
            </Tab>
          ))}
        </TabList>
      )}
      {!isFirstVisitOnboarding && (
        <>
          <TabPanel
            value={leftTab}
            controlledVisibility
            className={`short-vh-flow ${showReview ? "hidden" : "flex"} min-h-0 flex-1 flex-col bg-[var(--md-sys-color-surface-container-low)] lg:flex lg:h-full`}
          >
            <section
              aria-label="个人档案和素材"
              className="short-vh-flow flex min-h-0 flex-1 flex-col"
            >
              <Tabs value={leftTab} onValueChange={setLeftTab}>
                <TabList
                  aria-label="个人档案和素材视图"
                  className="hidden shrink-0 items-center gap-6 px-7 lg:flex"
                >
                  {tabs.map(({ id, label }) => (
                    <Tab key={id} value={id} className="pane-tab">
                      {label}
                    </Tab>
                  ))}
                </TabList>
                <div key={leftTab} className="short-vh-flow flex-1 overflow-y-auto px-5 py-5 sm:px-7">
                  <TabPanel value="materials">
                    {leftTab === "materials" && (
                      <div data-css-scope="material-vault">
                        <MaterialVaultPanel
                          materials={materials}
                          avatarUrl={profile.avatarUrl}
                          onStoreUpdated={onStoreUpdated}
                        />
                      </div>
                    )}
                  </TabPanel>
                  <TabPanel value="profile">
                    <div className="space-y-6 text-[13px] leading-relaxed">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-2">
                  <h2 className="text-xl font-semibold leading-snug">{profile.name || "个人档案"}</h2>
                  {profile.targetRoles.length > 0 && (
                    <p className="font-medium text-[var(--md-sys-color-primary)]">
                      {profile.targetRoles.join("、")}
                    </p>
                  )}
                  {profile.education && <p>{profile.education}</p>}
                  {tidyContact && <p>{tidyContact}</p>}
                </div>
                {profile.avatarUrl && (
                  <img
                    src={profile.avatarUrl}
                    alt={profile.name || "个人头像"}
                    className="h-16 w-14 shrink-0 rounded-xl border border-[var(--md-sys-color-outline-variant)] object-cover shadow-xs"
                  />
                )}
              </div>
              {linkChips.length > 0 && (
                  <div className="flex flex-wrap gap-x-4 gap-y-2">
                    {linkChips.map((chip) => (
                      <a
                        key={chip.href}
                        href={chip.href}
                        target="_blank"
                        rel="noreferrer"
                        title={chip.href}
                        className="inline-flex max-w-full items-center gap-1 text-[var(--md-sys-color-primary)] hover:underline"
                      >
                        <span className="truncate">{chip.label}</span>
                        {chip.reachable === false && "（无法访问）"}
                        <ArrowUpRight size={14} aria-hidden className="shrink-0" />
                      </a>
                    ))}
                </div>
              )}
              <details className="group/progress">
                <summary className="flex cursor-pointer list-none items-center gap-2.5 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-surface)] shadow-2xs">
                    <span aria-hidden>{profileRankBadge(profile.completeness).emoji}</span>
                    {profileRankBadge(profile.completeness).label}
                  </span>
                  <md-linear-progress
                    aria-label="档案完整度"
                    value={profile.completeness / 100}
                    className="flex-1"
                  />
                  <span className="tabular-nums font-medium">{profile.completeness}%</span>
                  <ChevronDown aria-hidden className="size-4 group-open/progress:rotate-180" />
                </summary>
                <p className="mt-2">
                  {profile.missingSlots.length
                    ? `还可补充${profile.missingSlots.join("、")}`
                    : "目前没有缺项"}
                </p>
              </details>
              <section>
                <h2 className="text-sm font-semibold">
                  项目与实习{" "}
                  <span className="ml-1 text-xs font-normal">{profile.experiences.length || ""}</span>
                </h2>
                {profile.experiences.map((exp) => (
                  <ExperienceRow key={exp.id} exp={exp} onAnswer={answer} />
                ))}
                {!profile.experiences.length && (
                  <p className="mt-2 text-[var(--md-sys-color-on-surface-variant)]">
                    上传素材或聊几句，经历会自动整理在这里。
                  </p>
                )}
              </section>
              {profile.skills.length > 0 && (
                <section>
                  <h2 className="mb-2 text-sm font-semibold">技能</h2>
                  {profile.skills.join("、")}
                </section>
              )}
              {profile.preferences && profile.preferences.length > 0 && (
                <section>
                  <h2 className="mb-2 text-sm font-semibold">修改与风格偏好</h2>
                  <div className="flex flex-wrap gap-1.5">
                    {profile.preferences.map((pref) => (
                      <span
                        key={pref}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-1 text-[11px] text-[var(--md-sys-color-on-surface)]"
                      >
                        <span className="max-w-[220px] truncate">{pref}</span>
                        <button
                          type="button"
                          aria-label={`移除偏好 ${pref}`}
                          onClick={() => void removePreference(pref)}
                          className="compact-target-tight -mr-1.5 rounded-full text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-error)]"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </section>
              )}
              {profile.agentNotesMarkdown && (
                <details className="rounded-xl border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-low)]/55 px-3.5 py-2.5">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-semibold text-[var(--md-sys-color-on-surface)] [&::-webkit-details-marker]:hidden">
                    <span>AI 整理资料.md</span>
                    <span className="text-[11px] font-normal text-[var(--md-sys-color-on-surface-variant)]">
                      {profile.agentNotesMarkdown.length} 字 · 展开查看
                    </span>
                  </summary>
                  <div className="mt-2.5 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(profile.agentNotesMarkdown ?? "")
                          .then(() => announcePolite("已复制 AI 整理资料"));
                      }}
                      className="compact-target rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-2.5 py-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
                    >
                      复制
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const blob = new Blob([profile.agentNotesMarkdown ?? ""], {
                          type: "text/markdown;charset=utf-8",
                        });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement("a");
                        a.href = url;
                        a.download = `${profile.name || "OfferHunt"}-AI整理资料.md`;
                        a.click();
                        URL.revokeObjectURL(url);
                      }}
                      className="compact-target rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-2.5 py-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
                    >
                      下载 .md
                    </button>
                  </div>
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label="AI 整理资料 Markdown 内容"
                    className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-white p-3 font-sans text-xs leading-relaxed text-[var(--md-sys-color-on-surface)]"
                  >
                    {profile.agentNotesMarkdown}
                  </pre>
                </details>
              )}
                    </div>
                  </TabPanel>
                </div>
              </Tabs>
            </section>
          </TabPanel>
          <TabPanel value={leftTab === "profile" ? "materials" : "profile"} />
        </>
      )}
      {(() => {
        const reviewSection = (
      <section
        aria-label="简历点评"
        onDragEnter={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          dragDepthRef.current += 1;
          setDraggingOver(true);
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
        }}
        onDragLeave={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDraggingOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          dragDepthRef.current = 0;
          setDraggingOver(false);
          if (e.dataTransfer.files.length > 0) {
            void quickUploadFiles(e.dataTransfer.files);
          }
        }}
        className="short-vh-flow relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {draggingOver && (
          <div className="pointer-events-none absolute inset-3 z-20 flex flex-col items-center justify-center gap-2 rounded-[22px] border-2 border-dashed border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-primary-container)]/85 text-[var(--md-sys-color-on-primary-container)] backdrop-blur-[2px]">
            <CloudUpload className="size-8" />
            <p className="text-sm font-semibold">松手上传文件或截图</p>
          </div>
        )}
        <header className="sr-only shrink-0 items-center justify-between gap-2 lg:not-sr-only lg:flex lg:min-h-14 lg:px-8 lg:py-2">
          <h2 className="text-base font-semibold">建档对话</h2>
        </header>
        <div
          ref={conversation}
          tabIndex={0}
          role="region"
          aria-label="建档对话滚动区域"
          className="short-vh-flow min-h-0 flex-1 overflow-y-auto px-5 sm:px-8"
        >
          <div className="short-vh-flow-inner mx-auto flex min-h-full max-w-[44rem] flex-col gap-5 py-5">
            <div
              role="log"
              aria-live="polite"
              aria-relevant="additions"
              aria-label="建档对话记录"
              className={
                recentChat.length === 0 && !instantStarter && isFirstVisitOnboarding
                  ? "my-auto flex flex-col gap-5"
                  : "flex flex-col gap-5"
              }
            >
            {recentChat.length === 0 && !instantStarter && (
              <div className="space-y-4 py-2">
                <div className="rounded-2xl rounded-tl-md bg-[var(--md-sys-color-surface-container-low)]/75 px-5 py-5 sm:px-6">
                  <h3 className="text-lg font-semibold leading-snug text-[var(--md-sys-color-on-surface)] sm:text-xl">
                    直接说说你做过什么
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-[var(--md-sys-color-on-surface-variant)] sm:text-[15px]">
                    不用整理格式，课程项目、比赛、社团或实习都行，我来帮你拆成简历经历。
                  </p>
                  {!pendingUserText && !busy && (
                    <div className="mt-4 space-y-2.5">
                      <button
                        type="button"
                        onClick={() => startGuidedConversation(QUICK_START_PROMPTS[0])}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90 sm:w-auto"
                      >
                        <span>{QUICK_START_PROMPTS[0].label}</span>
                        <CornerDownLeft className="size-4 shrink-0 opacity-80" aria-hidden />
                      </button>
                      <div className="flex flex-wrap gap-2">
                        {QUICK_START_PROMPTS.slice(1).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => startGuidedConversation(item)}
                            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-3.5 py-1.5 text-left text-xs font-medium text-[var(--md-sys-color-on-surface)] transition-colors hover:border-[var(--md-sys-color-primary)] hover:text-[var(--md-sys-color-primary)] sm:text-[13px]"
                          >
                            <span>{item.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                {!pendingUserText && !busy && (
                  <p className="px-1 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                    有现成简历？
                    <button
                      type="button"
                      onClick={() => quickFileRef.current?.click()}
                      className="ml-1 font-medium text-[var(--md-sys-color-primary)] hover:underline"
                    >
                      上传文件
                    </button>
                    ，或直接拖入 / Ctrl+V 粘贴截图。
                  </p>
                )}
              </div>
            )}
            {recentChat.length === 0 && instantStarter && (
              <>
                <div className="flex justify-end">
                  <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-md bg-[var(--md-sys-color-primary-container)]/75 px-4 py-2.5 text-sm leading-relaxed text-[var(--md-sys-color-on-primary-container)]">
                    {instantStarter.userText}
                  </div>
                </div>
                <div className="rounded-2xl rounded-tl-md bg-[var(--md-sys-color-surface-container-low)]/75 px-5 py-4">
                  <p className="whitespace-pre-line text-[15px] leading-[1.85] text-[var(--md-sys-color-on-surface)]">
                    {instantStarter.assistantQuestion}
                  </p>
                  {!pendingUserText && !busy && (
                    <div className="mt-3 space-y-1">
                      {instantStarter.followUpQuestions.map((q) => (
                        <button
                          key={q}
                          type="button"
                          aria-pressed={answeringQuestion === q}
                          onClick={() => answer(q)}
                          className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm text-[var(--md-sys-color-primary)] transition-colors hover:bg-white/80 aria-pressed:bg-[var(--md-sys-color-primary-container)]"
                        >
                          <span>{q}</span>
                          <CornerDownLeft aria-hidden className="size-4 shrink-0" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
            {recentChat.length > 0 && (
              <>
                {recentChat.map((msg, idx) =>
                  msg.role === "user" ? (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-md bg-[var(--md-sys-color-primary-container)]/75 px-4 py-2.5 text-sm leading-relaxed text-[var(--md-sys-color-on-primary-container)]">
                        {msg.content}
                      </div>
                    </div>
                  ) : (
                    <div
                      key={msg.id}
                      className="rounded-2xl rounded-tl-md bg-[var(--md-sys-color-surface-container-low)]/60 px-5 py-4"
                    >
                      <Review
                        msg={msg}
                        question={idx === recentChat.length - 1 ? answeringQuestion : null}
                        onAnswer={answer}
                        onReturnToOffer={onReturnToOffer}
                      />
                    </div>
                  ),
                )}
              </>
            )}
            {pendingUserText && (
              <div className="flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-md bg-[var(--md-sys-color-primary-container)]/75 px-4 py-2.5 text-sm leading-relaxed text-[var(--md-sys-color-on-primary-container)]">
                  {pendingUserText}
                </div>
              </div>
            )}
            </div>

            {uploading && (
              <div
                role="status"
                className="flex items-center gap-2.5 text-xs text-[var(--md-sys-color-primary)]"
              >
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                <span>正在读取并识别文件…</span>
              </div>
            )}

            {running && (() => {
              const visibleSteps = traceSteps.filter((s) => s.label?.trim());
              const latestStep = visibleSteps.at(-1);
              return (
                <div
                  className="max-w-[90%] rounded-2xl rounded-tl-md border border-[var(--md-sys-color-outline-variant)]/60 bg-white px-4 py-3 text-xs shadow-2xs"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="inline-flex min-w-0 items-center gap-2 font-medium text-[var(--md-sys-color-on-surface)]">
                      <Loader2
                        aria-hidden="true"
                        className="size-3.5 shrink-0 animate-spin text-[var(--md-sys-color-primary)]"
                      />
                      <span className="truncate">{latestStep?.label || "正在思考…"}</span>
                      <ElapsedTimer className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--md-sys-color-on-surface-variant)]" />
                    </span>
                    <button
                      type="button"
                      onClick={stopMentor}
                      className="compact-target-tight shrink-0 rounded-md px-1.5 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-error)]"
                    >
                      停止
                    </button>
                  </div>
                  {visibleSteps.length > 1 && (
                    <div className="mt-2 space-y-1 border-t border-[var(--md-sys-color-outline-variant)]/40 pt-2">
                      {visibleSteps.slice(0, -1).slice(-4).map((step) => (
                        <div
                          key={step.id}
                          className="flex items-center gap-1.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)]"
                        >
                          <StepStatusIndicator status="done" variant="compact" />
                          <span className="truncate">{step.label}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}
            {error && (
              <p role="alert" className="text-sm text-[var(--md-sys-color-error)]">
                {error}
              </p>
            )}
          </div>
        </div>
        <MentorChatComposer
          inputRef={inputRef}
          quickFileRef={quickFileRef}
          answeringQuestion={answeringQuestion}
          onClearAnsweringQuestion={handleClearAnsweringQuestion}
          hasRecentChat={recentChat.length > 0}
          running={running}
          busy={busy}
          hasExperiences={profile.experiences.length > 0}
          tone={tone}
          onToneChange={setTone}
          onGoToBuilder={onGoToBuilder}
          onUploadFiles={handleComposerUploadFiles}
          onSubmitMessage={handleSubmitMessage}
        />
      </section>
        );
        return isFirstVisitOnboarding ? (
          <div className={reviewPanelClassName}>{reviewSection}</div>
        ) : (
          <TabPanel
            value="review"
            controlledVisibility
            className={reviewPanelClassName}
          >
            {reviewSection}
          </TabPanel>
        );
      })()}
    </div>
    </Tabs>
  );
});
