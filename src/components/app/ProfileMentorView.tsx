"use client";

import { useEffect, useRef, useState } from "react";
import { MaterialVaultPanel } from "@/components/app/MaterialVaultPanel";
import { TactileStepSlider, type StepSliderOption } from "@/components/ui/TactileStepSlider";
import {
  ChevronDown,
  CornerDownLeft,
  Plus,
  ArrowUp,
  Paperclip,
  ArrowUpRight,
  CloudUpload,
  Loader2,
  Check,
  Sparkles,
} from "lucide-react";
import { buildMaterialsFormData } from "@/lib/client/extract-material";
import { streamPostSse } from "@/lib/sse";
import type { MentorMessage, OfferHuntDatabase, ProfileExperience } from "@/lib/storage/db";
import { trackEvent } from "@/lib/telemetry/client";
import type { ProgressStepEvent, RunSummary } from "@/lib/types";

type MentorTone = "mild" | "sharp" | "roast";

const MENTOR_TONES: readonly StepSliderOption<MentorTone>[] = [
  { id: "mild", label: "温和引导", emoji: "🍵", hint: "耐心鼓励，手把手拆解经历" },
  { id: "sharp", label: "犀利面试官", emoji: "🎯", hint: "直击硬伤，专注挖掘高信号亮点" },
  { id: "roast", label: "魔鬼压面", emoji: "🌶️", hint: "模拟大厂压力面，专挑最难顶的追问" },
];

const QUICK_START_PROMPTS = [
  {
    id: "ask_me",
    label: "开始补全档案 · 我不知道从哪说起，AI 先问我",
    primary: true,
    userText: "我不知道从哪说起，先问我一个简单的问题吧。",
    assistantQuestion:
      "好，那我们一步步来。先聊一个最轻松的：你最近做过印象最深的一件事是什么？课程项目、比赛、社团活动或实习都算，不用讲究格式，想到哪说到哪。",
    followUpQuestions: [
      "我做过一个课程项目 / 毕业设计",
      "我参加过比赛、社团或学生工作",
      "我有一段实习或兼职经历",
    ],
  },
  {
    id: "campus_start",
    label: "从我的课程、比赛和社团经历开始",
    primary: false,
    userText: "我想从课程、比赛或社团经历开始聊。",
    assistantQuestion:
      "没问题，校园经历完全可以写出含金量！先挑 1 个你花精力最多的课程项目、比赛或社团活动：它大概是做什么的？你在里面主要负责哪一块？",
    followUpQuestions: [
      "是一个课程大作业 / 毕业设计",
      "是一个竞赛项目（如建模、创新创业、编程赛）",
      "是社团 / 学生会里负责过的活动或项目",
    ],
  },
  {
    id: "blank_resume",
    label: "我只有一份空白简历，带我一步步补全",
    primary: false,
    userText: "我目前只有一份空白简历，带我一步步补全吧。",
    assistantQuestion:
      "完全没关系，我们从 0 开始搭！先告诉我两件最简单的事：你目前在读什么专业（或已毕业），以及大概想找什么方向的岗位？",
    followUpQuestions: [
      "我还不确定具体岗位，先说说我的专业",
      "我有大概想投的岗位方向",
    ],
  },
  {
    id: "three_questions",
    label: "先问我 3 个问题",
    primary: false,
    userText: "先问我 3 个问题吧。",
    assistantQuestion:
      "好的，先回答下面任意 1 到 3 个问题就行，想到多少说多少：\n1. 你目前什么专业 / 年级，大概想找什么方向？\n2. 最近一年最花时间做过的一个项目、作业或活动是什么？\n3. 你最顺手的工具或技能有哪些？",
    followUpQuestions: [
      "我先回答第 1 题：专业和意向方向",
      "我先回答第 2 题：最近做过的项目或活动",
      "我先回答第 3 题：我常用的技能和工具",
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
  store: OfferHuntDatabase;
  onStoreUpdated: (next: OfferHuntDatabase) => void;
  onGoToBuilder: () => void;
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

function cleanContactText(raw: string, hasLinks: boolean): string {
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

function formatLinkChip(link: { label: string; url: string; reachable?: boolean }) {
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

export function ProfileMentorView({
  store,
  onStoreUpdated,
  onGoToBuilder,
  externalTopic,
  onExternalTopicConsumed,
  onReturnToOffer,
}: ProfileMentorViewProps) {
  const [leftTab, setLeftTab] = useState<"profile" | "materials">("profile");
  const [showReview, setShowReview] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const dragDepthRef = useRef(0);
  const [message, setMessage] = useState("");
  const [tone, setTone] = useState<MentorTone>(() =>
    store.dialog.length === 0 && store.profile.experiences.length === 0 ? "mild" : "sharp",
  );
  const [tonePopoverOpen, setTonePopoverOpen] = useState(false);
  const tonePopoverRef = useRef<HTMLDivElement>(null);
  const openingQuestionTrackedRef = useRef(false);
  const conversationStartedRef = useRef(false);
  const [instantStarter, setInstantStarter] = useState<QuickStartPrompt | null>(null);
  const [answeringQuestion, setAnsweringQuestion] = useState<string | null>(null);
  const [activeRelatedOffer, setActiveRelatedOffer] = useState<{
    id: string;
    company: string;
    role: string;
  } | null>(null);
  const [running, setRunning] = useState(false);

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
      onStoreUpdated((await res.json()) as OfferHuntDatabase);
    }
  }
  const [elapsedSec, setElapsedSec] = useState(0);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [traceSteps, setTraceSteps] = useState<ProgressStepEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const quickFileRef = useRef<HTMLInputElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const { profile, materials, dialog } = store;
  const enabledMatCount = materials.filter((m) => m.enabled).length;
  const tidyContact = profile.contact ? cleanContactText(profile.contact, profile.links.length > 0) : "";
  const linkChips = profile.links.filter((l) => l.url?.trim()).map(formatLinkChip);

  useEffect(() => {
    if (!tonePopoverOpen) return;
    function handleOutsideClick(e: MouseEvent) {
      if (tonePopoverRef.current && !tonePopoverRef.current.contains(e.target as Node)) {
        setTonePopoverOpen(false);
      }
    }
    window.addEventListener("mousedown", handleOutsideClick);
    return () => window.removeEventListener("mousedown", handleOutsideClick);
  }, [tonePopoverOpen]);

  useEffect(() => {
    if (!running) {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);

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
    function handleWindowPaste(e: ClipboardEvent) {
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
  }, []);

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
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "上传失败");
        return;
      }
      onStoreUpdated(data as OfferHuntDatabase);
      const warnings = [
        ...prepared.clientErrors,
        ...(Array.isArray(data.warnings) ? (data.warnings as string[]) : []),
      ];
      if (warnings.length > 0) {
        setError(warnings.join("；"));
      }
      setLeftTab("materials");
      setShowReview(false);
    } catch {
      setError("上传失败，请检查网络后重试。");
    } finally {
      setUploading(false);
      if (quickFileRef.current) quickFileRef.current.value = "";
    }
  }
  quickUploadRef.current = quickUploadFiles;

  function stopMentor() {
    abortRef.current?.abort();
    abortRef.current = null;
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

  async function runMentor(opts?: { customMessage?: string }) {
    const text = (opts?.customMessage ?? message).trim();
    const isTypedReply = opts?.customMessage === undefined;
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

    const controller = new AbortController();
    abortRef.current = controller;
    const activeQuestion = isTypedReply
      ? answeringQuestion ?? instantStarter?.assistantQuestion ?? null
      : null;
    if (text) {
      setPendingUserText(answeringQuestion ? `「${answeringQuestion}」\n${text}` : text);
      if (isTypedReply) {
        setMessage("");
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
      await streamPostSse<{ store: OfferHuntDatabase; summary: RunSummary }>(
        "/api/mentor",
        {
          userMessage: text,
          answeringQuestion: activeQuestion ?? undefined,
          tone,
          ...(activeRelatedOffer ? { relatedOffer: activeRelatedOffer } : {}),
        },
        {
          onTrace(ev) {
            setTraceSteps((prev) => [...prev, ev as ProgressStepEvent]);
          },
          onResult(data) {
            setPendingUserText(null);
            setActiveRelatedOffer(null);
            setInstantStarter(null);
            onStoreUpdated(data.store);
            setLeftTab("profile");
          },
          onError(msg) {
            setError(msg);
          },
        },
        controller.signal,
      );
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setError(e instanceof Error ? e.message : "请求失败");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setPendingUserText(null);
      setRunning(false);
    }
  }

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
  const analyze = enabledMatCount > 0 && (
    <md-filled-tonal-button disabled={busy} onClick={() => runMentor({ customMessage: "" })}>
      分析 {enabledMatCount} 份素材
    </md-filled-tonal-button>
  );

  return (
    <div
      className={`flex h-full min-h-0 flex-col overflow-hidden bg-white [overflow-wrap:anywhere] sm:rounded-[20px] ${
        isFirstVisitOnboarding ? "" : "lg:grid lg:grid-cols-[minmax(300px,29%)_1fr]"
      }`}
    >
      {!isFirstVisitOnboarding && (
        <nav
          aria-label="建档视图"
          className="flex shrink-0 justify-evenly border-b border-[var(--md-sys-color-outline-variant)]/60 lg:hidden"
        >
          <button
            type="button"
            className="pane-tab"
            aria-pressed={showReview}
            onClick={() => setShowReview(true)}
          >
            AI 对话
          </button>
          {tabs.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="pane-tab"
              aria-pressed={!showReview && leftTab === id}
              onClick={() => {
                setLeftTab(id);
                setShowReview(false);
              }}
            >
              {label}
            </button>
          ))}
        </nav>
      )}
      {!isFirstVisitOnboarding && (
      <section
        aria-label="个人档案和素材"
        className={`${showReview ? "hidden" : "flex"} min-h-0 flex-1 flex-col bg-[var(--md-sys-color-surface-container-low)] lg:flex lg:h-full`}
      >
        <div className="hidden shrink-0 items-center gap-6 px-7 lg:flex">
          {tabs.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="pane-tab"
              aria-pressed={leftTab === id}
              onClick={() => setLeftTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div key={leftTab} className="flex-1 overflow-y-auto px-5 py-5 sm:px-7">
          {leftTab === "materials" ? (
            <>
              <div className="mb-3 lg:hidden">{analyze}</div>
              <MaterialVaultPanel
                materials={materials}
                avatarUrl={profile.avatarUrl}
                onStoreUpdated={onStoreUpdated}
              />
            </>
          ) : (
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
                          className="ml-0.5 text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-error)]"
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
                        void navigator.clipboard.writeText(profile.agentNotesMarkdown ?? "");
                      }}
                      className="rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-2.5 py-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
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
                      className="rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-2.5 py-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
                    >
                      下载 .md
                    </button>
                  </div>
                  <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-white p-3 font-sans text-xs leading-relaxed text-[var(--md-sys-color-on-surface)]">
                    {profile.agentNotesMarkdown}
                  </pre>
                </details>
              )}
            </div>
          )}
        </div>
      </section>
      )}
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
        className={`${showReview ? "flex" : "hidden"} relative min-h-0 min-w-0 flex-1 flex-col lg:flex lg:h-full`}
      >
        {draggingOver && (
          <div className="pointer-events-none absolute inset-3 z-20 flex flex-col items-center justify-center gap-2 rounded-[22px] border-2 border-dashed border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-primary-container)]/85 text-[var(--md-sys-color-on-primary-container)] backdrop-blur-[2px]">
            <CloudUpload className="size-8" />
            <p className="text-sm font-semibold">松手上传文件或截图</p>
          </div>
        )}
        <header className="flex shrink-0 items-center justify-between gap-2 px-5 py-2 sm:px-8 lg:min-h-14">
          <h2 className="hidden text-base font-semibold lg:block">AI 建档对话</h2>
          <div className="ml-auto flex items-center gap-2">
            {analyze}
          </div>
        </header>
        <div ref={conversation} className="min-h-0 flex-1 overflow-y-auto px-5 sm:px-8">
          <div className="mx-auto flex min-h-full max-w-[44rem] flex-col gap-5 py-5">
            {recentChat.length === 0 && !instantStarter && (
              <div className={isFirstVisitOnboarding ? "my-auto space-y-5 py-2" : "space-y-4"}>
                {isFirstVisitOnboarding && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-sys-color-primary-container)]/65 px-3 py-1 font-medium text-[var(--md-sys-color-on-primary-container)]">
                      <span>1</span>
                      <span>随便说一件事</span>
                    </span>
                    <span aria-hidden className="opacity-40">→</span>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-sys-color-surface-container-low)] px-3 py-1">
                      <span>2</span>
                      <span>AI 追问挖亮点</span>
                    </span>
                    <span aria-hidden className="opacity-40">→</span>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-sys-color-surface-container-low)] px-3 py-1">
                      <span>3</span>
                      <span>自动生成求职档案</span>
                    </span>
                  </div>
                )}
                <div className="rounded-2xl rounded-tl-md bg-[var(--md-sys-color-surface-container-low)]/75 px-5 py-5 sm:px-6">
                  <div className="mb-2.5 flex items-center gap-1.5 text-xs font-medium text-[var(--md-sys-color-primary)]">
                    <Sparkles className="size-3.5" aria-hidden />
                    <span>OfferHunt AI 教练</span>
                  </div>
                  <h3 className="text-lg font-semibold leading-snug text-[var(--md-sys-color-on-surface)] sm:text-xl">
                    不用自己整理，直接告诉我你做过什么
                  </h3>
                  <p className="mt-2 text-[14px] leading-[1.8] text-[var(--md-sys-color-on-surface)] sm:text-[15px]">
                    哪怕只记得个大概，我也会通过提问帮你拆成能写进简历的项目经历，并实时整理到你的求职档案里。
                  </p>
                  <p className="mt-2 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)] sm:text-sm">
                    点下面主按钮立刻由 AI 主动发问，或选一个最贴近你的起点：
                  </p>
                  {!pendingUserText && !busy && (
                    <div className="mt-4 space-y-2.5">
                      <button
                        type="button"
                        onClick={() => startGuidedConversation(QUICK_START_PROMPTS[0])}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-[var(--md-sys-color-primary)] px-5 py-3 text-sm font-medium text-white shadow-xs transition-opacity hover:opacity-90 sm:w-auto"
                      >
                        <Sparkles className="size-4 shrink-0" aria-hidden />
                        <span>{QUICK_START_PROMPTS[0].label}</span>
                        <CornerDownLeft className="size-4 shrink-0 opacity-80" aria-hidden />
                      </button>
                      <div className="flex flex-wrap gap-2">
                        {QUICK_START_PROMPTS.slice(1).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => startGuidedConversation(item)}
                            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-3.5 py-2 text-left text-xs font-medium text-[var(--md-sys-color-on-surface)] transition-colors hover:border-[var(--md-sys-color-primary)] hover:text-[var(--md-sys-color-primary)] sm:text-[13px]"
                          >
                            <span>{item.label}</span>
                            <CornerDownLeft className="size-3.5 shrink-0 opacity-75" aria-hidden />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                {!pendingUserText && !busy && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                    <span>已有现成简历或笔记？</span>
                    <button
                      type="button"
                      onClick={() => quickFileRef.current?.click()}
                      className="font-medium text-[var(--md-sys-color-primary)] hover:underline"
                    >
                      直接上传文件
                    </button>
                    <span>，或拖入 / Ctrl+V 粘贴截图</span>
                  </div>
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
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[var(--md-sys-color-primary)]">
                    <Sparkles className="size-3.5" aria-hidden />
                    <span>OfferHunt AI 教练</span>
                  </div>
                  <p className="whitespace-pre-line text-[15px] leading-[1.85] text-[var(--md-sys-color-on-surface)]">
                    {instantStarter.assistantQuestion}
                  </p>
                  {!pendingUserText && !busy && (
                    <div className="mt-4 space-y-1">
                      <h3 className="mb-1.5 text-xs font-semibold text-[var(--md-sys-color-on-surface-variant)]">
                        点一句作为开头，或直接在下方输入
                      </h3>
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

            {uploading && (
              <div
                role="status"
                className="flex items-center gap-2.5 text-xs text-[var(--md-sys-color-primary)]"
              >
                <Loader2 className="size-3.5 animate-spin" />
                <span>正在读取并识别文件…</span>
              </div>
            )}

            {running && (() => {
              const linkDone = [...traceSteps]
                .reverse()
                .find((s) => s.badge === "查阅" || s.badge === "链接" || s.badge === "整理");
              const commitDone = traceSteps.find((s) => s.badge === "已入库" || s.badge === "完成");
              const hasLinksOrMaterials =
                enabledMatCount > 0 || profile.links.length > 0 || Boolean(linkDone);
              const notes = [
                {
                  who: "✍️ 理解你的回答",
                  done: elapsedSec >= 2 || Boolean(linkDone) || Boolean(commitDone),
                  active: elapsedSec < 2 && !linkDone && !commitDone,
                  text:
                    elapsedSec >= 2 || linkDone || commitDone
                      ? "已提炼你刚提到的关键经历与信息"
                      : "正在把你刚说的内容整理成结构化要点…",
                },
                ...(hasLinksOrMaterials
                  ? [
                      {
                        who: "🔗 核对素材",
                        done: Boolean(linkDone) || Boolean(commitDone),
                        active: elapsedSec >= 2 && !linkDone && !commitDone,
                        text: linkDone?.label || "正在结合已有素材与链接补充细节…",
                      },
                    ]
                  : []),
                {
                  who: "💬 准备下一问",
                  done: Boolean(commitDone),
                  active: (hasLinksOrMaterials ? Boolean(linkDone) : elapsedSec >= 2) && !commitDone,
                  text: commitDone?.label || "正在更新求职档案并构思下一个追问…",
                },
              ];

              return (
                <div
                  role="status"
                  className="max-w-[90%] rounded-2xl rounded-tl-md bg-[var(--md-sys-color-surface-container-low)]/75 px-4 py-3 text-xs"
                >
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <span className="inline-flex items-center gap-2 font-medium text-[var(--md-sys-color-on-surface)]">
                      <span className="size-2 animate-pulse rounded-full bg-[#5b4ce6]" />
                      正在整理你刚说的内容…
                      <span className="tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
                        {elapsedSec}s
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={stopMentor}
                      className="text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-error)]"
                    >
                      停止
                    </button>
                  </div>
                  <div className="space-y-1.5 border-l-2 border-[#5b4ce6]/25 pl-3">
                    {notes.map((n) => (
                      <div
                        key={n.who}
                        className={`flex items-center gap-2 transition-opacity ${
                          n.done || n.active ? "opacity-100" : "opacity-45"
                        }`}
                      >
                        {n.done ? (
                          <Check className="size-3 shrink-0 text-emerald-600" />
                        ) : n.active ? (
                          <Loader2 className="size-3 shrink-0 animate-spin text-[#5b4ce6]" />
                        ) : (
                          <span className="size-1.5 shrink-0 rounded-full bg-[var(--md-sys-color-outline-variant)]" />
                        )}
                        <span className="shrink-0 font-medium text-[var(--md-sys-color-on-surface)]">
                          {n.who}
                        </span>
                        <span className="truncate text-[var(--md-sys-color-on-surface-variant)]">
                          {n.text}
                        </span>
                      </div>
                    ))}
                  </div>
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
        <div className="shrink-0 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-2 sm:px-8 sm:pb-6">
          <div className="gemini-spark-box mx-auto max-w-[44rem]" data-active={busy}>
            <form
              className="rounded-[23px] bg-white px-4 pb-2.5 pt-3"
              onSubmit={(e) => {
                e.preventDefault();
                void runMentor();
              }}
            >
              {answeringQuestion && (
                <div className="mb-2 flex items-start gap-2 rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3 py-2 text-xs leading-relaxed">
                  <span className="max-h-16 flex-1 overflow-auto">{answeringQuestion}</span>
                  <button
                    type="button"
                    onClick={() => setAnsweringQuestion(null)}
                    className="text-[var(--md-sys-color-primary)] hover:underline"
                  >
                    取消
                  </button>
                </div>
              )}
              <textarea
                ref={inputRef}
                name="experience"
                aria-label="和 AI 对话补全档案"
                rows={1}
                value={message}
                disabled={running}
                placeholder={
                  answeringQuestion
                    ? "直接回复这个问题，不用讲究格式…"
                    : recentChat.length === 0
                      ? "不用整理格式，像聊天一样告诉我你做过什么…"
                      : "继续回复或补充细节，也可 Ctrl+V 粘贴截图 / 拖入文件…"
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
                className="block max-h-[20dvh] min-h-9 w-full resize-none bg-transparent px-1 py-0.5 text-base leading-relaxed [field-sizing:content] focus:outline-none focus-visible:outline-none sm:text-sm"
              />
              <div className="mt-2 flex items-center gap-1 sm:gap-2">
                <input
                  ref={quickFileRef}
                  type="file"
                  multiple
                  accept=".pdf,.docx,.png,.jpg,.jpeg,.webp,.gif,.md,.markdown,.txt,.rtf,.csv,.tsv,.json,.yaml,.yml,.tex,.html,.htm,.xml,.rst,.org,.log,.adoc,image/*"
                  className="hidden"
                  onChange={(e) => e.target.files && quickUploadFiles(e.target.files)}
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
                {recentChat.length === 0 && !instantStarter && !message.trim() && !busy && (
                  <button
                    type="button"
                    onClick={() => startGuidedConversation(QUICK_START_PROMPTS[0], "composer_ask_me")}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--md-sys-color-primary-container)]/75 px-2.5 py-1.5 text-xs font-medium text-[var(--md-sys-color-on-primary-container)] transition-opacity hover:opacity-90"
                  >
                    <Sparkles size={13} aria-hidden />
                    <span>帮我问</span>
                  </button>
                )}
                {profile.experiences.length > 0 && !busy && (
                  <button
                    type="button"
                    onClick={onGoToBuilder}
                    className="shrink-0 rounded-full px-2 py-1.5 text-xs font-medium text-[var(--md-sys-color-primary)] transition-colors hover:bg-[var(--md-sys-color-primary-container)]/50 sm:px-2.5"
                  >
                    去写简历
                  </button>
                )}
                <div ref={tonePopoverRef} className="relative ml-auto">
                  {tonePopoverOpen && (
                    <div className="absolute bottom-full right-0 z-30 mb-2.5 w-[min(17.5rem,calc(100vw-2rem))] rounded-2xl border border-[var(--md-sys-color-outline-variant)]/80 bg-white p-4 shadow-xl sm:w-64 sm:p-3.5">
                      <TactileStepSlider
                        label="面试官风格"
                        options={MENTOR_TONES}
                        value={tone}
                        disabled={busy}
                        onChange={setTone}
                        compact
                      />
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    aria-expanded={tonePopoverOpen}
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
      </section>
    </div>
  );
}
