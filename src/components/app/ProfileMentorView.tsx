"use client";

import { useEffect, useRef, useState } from "react";
import { MaterialVaultPanel } from "@/components/app/MaterialVaultPanel";
import { applyStoreMutation, type StoreMutationResult } from "@/lib/store-mutations";
import {
  ChevronDown,
  CornerDownLeft,
  Plus,
  ArrowUp,
  Paperclip,
  Trash2,
  ArrowUpRight,
} from "lucide-react";
import { streamPostSse } from "@/lib/sse";
import type { MentorMessage, OfferHuntDatabase, ProfileExperience } from "@/lib/storage/db";
import type { ProgressStepEvent, RunSummary } from "@/lib/types";

interface ProfileMentorViewProps {
  store: OfferHuntDatabase;
  onStoreUpdated: (next: OfferHuntDatabase) => void;
  onGoToBuilder: () => void;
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
}: {
  msg: MentorMessage;
  question: string | null;
  onAnswer: (question: string) => void;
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
    </article>
  );
}

export function ProfileMentorView({ store, onStoreUpdated, onGoToBuilder }: ProfileMentorViewProps) {
  const [leftTab, setLeftTab] = useState<"profile" | "materials">("profile");
  const [showReview, setShowReview] = useState(true);
  const [showHistory, setShowHistory] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState("");
  const [answeringQuestion, setAnsweringQuestion] = useState<string | null>(null);
  const [githubInput, setGithubInput] = useState(store.profile.githubHandle || "");
  const [running, setRunning] = useState(false);
  const [latestStep, setLatestStep] = useState<ProgressStepEvent>();
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const quickFileRef = useRef<HTMLInputElement>(null);
  const conversation = useRef<HTMLDivElement>(null);

  const { profile, materials, dialog } = store;
  const enabledMatCount = materials.filter((m) => m.enabled).length;
  const tidyContact = profile.contact ? cleanContactText(profile.contact, profile.links.length > 0) : "";
  const linkChips = profile.links.filter((l) => l.url?.trim()).map(formatLinkChip);

  useEffect(() => {
    setGithubInput(store.profile.githubHandle || "");
  }, [store.profile.githubHandle]);

  const lastMessage = dialog.at(-1);
  useEffect(() => {
    const pane = conversation.current;
    if (pane) pane.scrollTop = running || error ? pane.scrollHeight : 0;
  }, [lastMessage?.id, running, error]);

  function answer(question: string) {
    if (running) return;
    setAnsweringQuestion(question);
    setShowReview(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function quickUploadFiles(files: FileList) {
    if (files.length === 0) return;
    setError(null);
    const form = new FormData();
    Array.from(files).forEach((f) => form.append("files", f));
    setUploading(true);
    try {
      const res = await fetch("/api/materials", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "上传失败");
        return;
      }
      onStoreUpdated(data as OfferHuntDatabase);
      setLeftTab("materials");
      setShowReview(false);
    } catch {
      setError("上传失败，请检查网络后重试。");
    } finally {
      setUploading(false);
      if (quickFileRef.current) quickFileRef.current.value = "";
    }
  }

  async function runMentor(opts?: { customMessage?: string; gh?: string }) {
    const text = (opts?.customMessage ?? message).trim();
    const gh = (opts?.gh ?? githubInput).trim();
    const isReply = opts?.customMessage === undefined;
    if (running || uploading || (!text && (isReply || !enabledMatCount))) return;

    setShowReview(true);
    setError(null);
    setRunning(true);
    setLatestStep(undefined);

    try {
      await streamPostSse<{ store: OfferHuntDatabase; summary: RunSummary }>(
        "/api/mentor",
        {
          userMessage: text,
          answeringQuestion: isReply ? (answeringQuestion ?? undefined) : undefined,
          githubHandle: gh || undefined,
        },
        {
          onTrace(ev) {
            setLatestStep(ev as ProgressStepEvent);
          },
          onResult(data) {
            onStoreUpdated(data.store);
            setShowHistory(false);
            if (isReply) {
              setMessage("");
              setAnsweringQuestion(null);
            }
            setLeftTab("profile");
          },
          onError(msg) {
            setError(msg);
          },
        },
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "请求失败");
    } finally {
      setRunning(false);
    }
  }

  async function clearDialog() {
    if (!window.confirm("清空对话记录？已保存的档案和素材会保留。")) return;
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clear_dialog" }),
    });
    if (res.ok) {
      const result = (await res.json()) as StoreMutationResult;
      setAnsweringQuestion(null);
      onStoreUpdated(applyStoreMutation(store, result));
    }
  }

  const latest = lastMessage?.role === "mentor" ? lastMessage : null;
  const history = latest ? dialog.slice(0, -1) : dialog;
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
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-white [overflow-wrap:anywhere] sm:rounded-[24px] lg:grid lg:grid-cols-[minmax(360px,38%)_1fr]">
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
          简历点评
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
              <MaterialVaultPanel materials={materials} onStoreUpdated={onStoreUpdated} />
            </>
          ) : (
            <div className="space-y-6 text-[13px] leading-relaxed">
              <div className="space-y-2">
                <h2 className="text-xl font-semibold leading-snug">{profile.name || "个人档案"}</h2>
                {profile.targetRoles.length > 0 && (
                  <p className="font-medium text-[var(--md-sys-color-primary)]">
                    {profile.targetRoles.join("、")}
                  </p>
                )}
                {profile.education && <p>{profile.education}</p>}
                {tidyContact && <p>{tidyContact}</p>}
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
              </div>
              <details className="group/progress">
                <summary className="flex cursor-pointer list-none items-center gap-3 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                  档案完整度{" "}
                  <md-linear-progress
                    aria-label="档案完整度"
                    value={profile.completeness / 100}
                    className="flex-1"
                  />
                  <span className="tabular-nums">{profile.completeness}%</span>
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
                  <p className="mt-2">在「简历点评」里写下你做过的事，整理后的经历会保存在这里。</p>
                )}
              </section>
              {profile.skills.length > 0 && (
                <section>
                  <h2 className="mb-2 text-sm font-semibold">技能</h2>
                  {profile.skills.join("、")}
                </section>
              )}
              <form
                className="flex items-center gap-2 rounded-xl bg-white px-3 py-1 focus-within:ring-2 focus-within:ring-[var(--md-sys-color-primary)]"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (githubInput.trim())
                    runMentor({
                      customMessage: `扫描我的 GitHub @${githubInput.trim()}`,
                      gh: githubInput.trim(),
                    });
                }}
              >
                <input
                  value={githubInput}
                  name="github"
                  autoComplete="off"
                  aria-label="GitHub 用户名"
                  placeholder="GitHub 用户名…"
                  onChange={(e) => setGithubInput(e.target.value)}
                  className="min-w-0 flex-1 bg-transparent py-2 focus:outline-none"
                />
                {profile.ghfind && (
                  <a
                    href={profile.ghfind.profileUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs hover:underline"
                  >
                    {profile.ghfind.rank} {profile.ghfind.score}
                  </a>
                )}
                <button
                  type="submit"
                  disabled={busy || !githubInput.trim()}
                  className="py-2 font-medium text-[var(--md-sys-color-primary)] hover:underline disabled:opacity-50"
                >
                  扫描
                </button>
              </form>
            </div>
          )}
        </div>
      </section>
      <section
        aria-label="简历点评"
        className={`${showReview ? "flex" : "hidden"} min-h-0 min-w-0 flex-1 flex-col lg:flex lg:h-full`}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 px-5 py-2 sm:px-8 lg:min-h-14">
          <h2 className="hidden text-base font-semibold lg:block">简历点评</h2>
          {history.length > 0 && (
            <button
              type="button"
              aria-expanded={showHistory}
              className="text-[13px] text-[var(--md-sys-color-primary)] hover:underline"
              onClick={() => {
                setShowHistory(!showHistory);
                if (conversation.current) conversation.current.scrollTop = 0;
              }}
            >
              {showHistory ? "返回最新点评" : "历史对话"}
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {analyze}
            {dialog.length > 0 && (
              <button
                type="button"
                aria-label="清空对话"
                title="清空对话"
                disabled={busy}
                onClick={clearDialog}
                className="rounded-full p-2 text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-error-container)]"
              >
                <Trash2 size={17} aria-hidden />
              </button>
            )}
          </div>
        </header>
        <div ref={conversation} className="min-h-0 flex-1 overflow-y-auto px-5 sm:px-8">
          <div className="mx-auto flex min-h-full max-w-[44rem] flex-col gap-6 py-5">
            {showHistory && history.length > 0 && (
              <div className="space-y-7 border-b border-[var(--md-sys-color-outline-variant)] pb-6">
                {history.map((msg) =>
                  msg.role === "user" ? (
                    <p
                      key={msg.id}
                      className="ml-auto max-h-48 w-fit max-w-[90%] overflow-auto whitespace-pre-wrap rounded-2xl bg-[var(--md-sys-color-surface-container-low)] px-4 py-3 text-sm leading-relaxed"
                    >
                      {msg.content}
                    </p>
                  ) : (
                    <Review key={msg.id} msg={msg} question={answeringQuestion} onAnswer={answer} />
                  ),
                )}
              </div>
            )}
            {latest ? (
              <Review key={latest.id} msg={latest} question={answeringQuestion} onAnswer={answer} />
            ) : (
              !busy && (
                <div className="my-auto max-w-md space-y-4 self-center">
                  <h2 className="text-2xl font-semibold leading-snug">最近做过什么项目？</h2>
                  <p className="text-sm leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                    先写你负责的部分和最后交付的东西。课程作业、社团活动和实习都可以。
                  </p>
                  <md-outlined-button onClick={() => quickFileRef.current?.click()}>
                    上传已有简历
                  </md-outlined-button>
                </div>
              )
            )}
            {busy && (
              <div
                role="status"
                className="flex items-center gap-3 py-2 text-sm text-[var(--md-sys-color-primary)]"
              >
                <md-circular-progress indeterminate style={{ width: 18, height: 18 }} />
                {uploading ? "正在读取文件…" : latestStep?.label || "正在整理经历…"}
              </div>
            )}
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
              className="rounded-[inherit] bg-white px-3 py-2"
              onSubmit={(e) => {
                e.preventDefault();
                void runMentor();
              }}
            >
              {answeringQuestion && (
                <div className="mb-1 flex items-start gap-2 rounded-xl bg-[var(--md-sys-color-surface-container-low)] p-2 text-xs leading-relaxed">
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
                aria-label="补充经历"
                rows={2}
                value={message}
                disabled={running}
                placeholder={answeringQuestion ? "写下你的回答…" : "粘贴简历，或写一段经历…"}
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
                className="block max-h-[20dvh] min-h-12 w-full resize-none px-2 py-1 text-base leading-relaxed [field-sizing:content] focus:outline-none sm:text-sm"
              />
              <div className="flex items-center gap-2">
                <input
                  ref={quickFileRef}
                  type="file"
                  multiple
                  accept=".pdf,.docx,.md,.txt,.tex,.html,.htm"
                  className="hidden"
                  onChange={(e) => e.target.files && quickUploadFiles(e.target.files)}
                />
                <button
                  type="button"
                  aria-label="上传素材"
                  title="上传素材"
                  disabled={busy}
                  onClick={() => quickFileRef.current?.click()}
                  className="rounded-full p-2.5 hover:bg-[var(--md-sys-color-surface-container-low)]"
                >
                  <Paperclip size={18} aria-hidden />
                </button>
                {profile.experiences.length > 0 && (
                  <button
                    type="button"
                    onClick={onGoToBuilder}
                    className="py-2 text-[13px] font-medium text-[var(--md-sys-color-primary)] hover:underline"
                  >
                    去写简历
                  </button>
                )}
                <button
                  type="submit"
                  aria-label="发送"
                  title="发送，Shift + Enter 换行"
                  disabled={busy || !message.trim()}
                  className="ml-auto rounded-full bg-[var(--md-sys-color-primary)] p-2.5 text-white hover:opacity-90 disabled:bg-[var(--md-sys-color-surface-container)] disabled:text-[var(--md-sys-color-on-surface-variant)]"
                >
                  <ArrowUp size={19} aria-hidden />
                </button>
              </div>
            </form>
          </div>
        </div>
      </section>
    </div>
  );
}
