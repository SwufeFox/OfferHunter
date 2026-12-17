"use client";

import { type ReactNode, useRef, useState } from "react";
import { ResumeEvidence } from "@/components/app/ResumeEvidence";
import { applyStoreMutation, type StoreMutationResult } from "@/lib/store-mutations";
import type { GeneratedResumeRecord, OfferHuntDatabase } from "@/lib/storage/db";

type VisualTheme = "offerhunter" | "minimal" | "academic";

const THEMES: Record<
  VisualTheme,
  {
    label: string;
    accent: string;
    headingClass: string;
    bodyClass: string;
    printFontHeading: string;
    printFontBody: string;
    printH3Bg: string;
  }
> = {
  offerhunter: {
    label: "经典蓝",
    accent: "#0b57d0",
    headingClass: "font-editorial",
    bodyClass: "font-editorial",
    printFontHeading: '"Newsreader", "Georgia", "Songti SC", "Noto Serif SC", serif',
    printFontBody: '"Newsreader", "Georgia", "Songti SC", "Noto Serif SC", serif',
    printH3Bg: "#f0f4f9",
  },
  minimal: {
    label: "极简黑白",
    accent: "#111827",
    headingClass: "font-sans",
    bodyClass: "font-sans",
    printFontHeading: '"Roboto Flex", "PingFang SC", "Noto Sans SC", system-ui, sans-serif',
    printFontBody: '"Roboto Flex", "PingFang SC", "Noto Sans SC", system-ui, sans-serif',
    printH3Bg: "#f5f5f5",
  },
  academic: {
    label: "等宽标题",
    accent: "#0f172a",
    headingClass: "font-code",
    bodyClass: "font-sans",
    printFontHeading: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    printFontBody: '"Roboto Flex", "PingFang SC", "Noto Sans SC", system-ui, sans-serif',
    printH3Bg: "#f1f5f9",
  },
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripMetaNoise(text: string): string {
  return text
    .replace(/[（(][^）)]*(?:HTTP\s*\d+|公开可核验|公开可访问|HR\s*可直接查看)[^）)]*[）)]/gi, "")
    .trim();
}

function formatInlineHtml(text: string, accent: string): string {
  return escapeHtml(stripMetaNoise(text))
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      `<a href="$2" target="_blank" rel="noreferrer" style="color:${accent};text-decoration:underline;">$1</a>`,
    )
    .replace(/\*\*(.+?)\*\*/g, `<strong style="color:${accent};font-weight:700;">$1</strong>`);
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

/**
 * Generates a crisp, theme-aware, A4 print-ready HTML document directly from the
 * user's live/edited Markdown outline so PDF export always reflects the active
 * theme and every live edit.
 */
function buildPrintableResumeHtml(markdown: string, theme: VisualTheme, title: string): string {
  const t = THEMES[theme];
  const lines = markdown.split(/\r?\n/);

  const bodyParts = lines.map((raw) => {
    const line = raw.trim();
    if (!line) return `<div class="spacer"></div>`;

    if (line.startsWith("# ") && !line.startsWith("##")) {
      return `<h1>${escapeHtml(line.slice(2))}</h1>`;
    }
    if (line.startsWith("## ")) {
      return `<h2>${escapeHtml(line.slice(3))}</h2>`;
    }
    if (line.startsWith("### ")) {
      return `<h3>${escapeHtml(line.slice(4))}</h3>`;
    }
    if (line.startsWith("#### ")) {
      return `<h4>${escapeHtml(line.slice(5))}</h4>`;
    }
    if (line.startsWith("> ")) {
      return `<blockquote style="margin:6px 0;padding:4px 10px;border-left:2px solid ${t.accent};color:#444746;">${formatInlineHtml(line.slice(2), t.accent)}</blockquote>`;
    }
    if (/^(?:-\s+|\*\s+)亮点[:：]/.test(line)) {
      return `<p class="highlight">${formatInlineHtml(line.replace(/^(?:-\s+|\*\s+)/, ""), t.accent)}</p>`;
    }
    if (/^(?:-\s+|\*\s+)/.test(line)) {
      const content = line.replace(/^(?:-\s+|\*\s+)/, "");
      const boldMatch = content.match(/^\*\*(.+?)\*\*[:：]?\s*(.*)$/);
      if (boldMatch) {
        return `<div class="bullet"><span class="dot"></span><p><strong class="key">${escapeHtml(
          boldMatch[1],
        )}</strong>${boldMatch[2] ? ` · ${formatInlineHtml(boldMatch[2], t.accent)}` : ""}</p></div>`;
      }
      return `<div class="bullet"><span class="dot"></span><p>${formatInlineHtml(content, t.accent)}</p></div>`;
    }
    return `<p class="para">${formatInlineHtml(line, t.accent)}</p>`;
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    @page { size: A4; margin: 14mm 16mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      color: #1f1f1f;
      background: #ffffff;
      font-family: ${t.printFontBody};
      font-size: 13px;
      line-height: 1.6;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .sheet {
      max-width: 780px;
      margin: 0 auto;
      padding: 28px 36px;
    }
    @media print {
      .sheet { max-width: none; padding: 0; }
    }
    .spacer { height: 6px; }
    h1 {
      margin: 0 0 6px 0;
      font-family: ${t.printFontHeading};
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #0f172a;
    }
    h2 {
      margin: 18px 0 8px 0;
      padding-bottom: 4px;
      font-family: ${t.printFontHeading};
      font-size: 15px;
      font-weight: 700;
      color: ${t.accent};
      border-bottom: 2px solid ${t.accent};
    }
    h3 {
      margin: 12px 0 6px 0;
      padding: 4px 10px;
      font-size: 13px;
      font-weight: 600;
      color: #1f1f1f;
      background: ${t.printH3Bg};
      border-left: 3px solid ${t.accent};
      border-radius: 3px;
    }
    h4 {
      margin: 10px 0 4px 0;
      font-size: 13.5px;
      font-weight: 700;
      color: ${t.accent};
    }
    p { margin: 2px 0; }
    p.highlight {
      margin: 4px 0 6px 0;
      font-weight: 600;
      color: ${t.accent};
    }
    p.para { color: #374151; }
    .bullet {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding-left: 6px;
      margin: 3px 0;
      color: #374151;
    }
    .bullet .dot {
      margin-top: 8px;
      width: 4px;
      height: 4px;
      border-radius: 9999px;
      background: #94a3b8;
      flex-shrink: 0;
    }
    .bullet strong.key {
      color: ${t.accent};
      font-weight: 700;
    }
  </style>
</head>
<body>
  <article class="sheet">
    ${bodyParts.join("\n    ")}
  </article>
</body>
</html>`;
}

/**
 * Renders the live streaming or user-edited Markdown outline directly as crisp, styled HTML DOM
 * so the user watches every heading, highlight, and STAR bullet materialize live.
 */
function LiveHtmlOutline({
  markdown,
  theme,
  streaming,
  compact = false,
}: {
  markdown: string;
  theme: VisualTheme;
  streaming: boolean;
  compact?: boolean;
}) {
  const t = THEMES[theme];
  const lines = markdown.split(/\r?\n/);

  return (
    <article
      className={`mx-auto min-h-[600px] w-full rounded-[24px] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] text-[var(--md-sys-color-on-surface)] shadow-xs ${
        compact ? "px-6 py-7" : "max-w-[780px] px-5 py-8 sm:px-10"
      } ${t.bodyClass}`}
    >
      <div className="space-y-1.5 text-[13.5px] leading-relaxed [overflow-wrap:anywhere]">
        {lines.map((raw, idx) => {
          const line = raw.trim();
          if (!line) return <div key={idx} className="h-1.5" />;

          if (line.startsWith("# ") && !line.startsWith("##")) {
            return (
              <h1
                key={idx}
                className={`text-2xl font-bold tracking-tight text-[var(--md-sys-color-on-surface)] ${t.headingClass}`}
              >
                {line.slice(2)}
              </h1>
            );
          }

          if (line.startsWith("## ")) {
            return (
              <h2
                key={idx}
                style={{ color: t.accent, borderColor: t.accent }}
                className={`mt-5 border-b-2 pb-1 text-base font-bold ${t.headingClass}`}
              >
                {line.slice(3)}
              </h2>
            );
          }

          if (line.startsWith("### ")) {
            return (
              <h3
                key={idx}
                style={{ borderLeftColor: t.accent }}
                className="mt-3.5 rounded-r-md border-l-[3px] bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-1 text-[13px] font-semibold text-[var(--md-sys-color-on-surface)]"
              >
                {line.slice(4)}
              </h3>
            );
          }

          if (line.startsWith("#### ")) {
            return (
              <h4 key={idx} style={{ color: t.accent }} className="mt-2.5 text-[13.5px] font-bold">
                {line.slice(5)}
              </h4>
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
        })}

        {streaming && (
          <span
            style={{ backgroundColor: t.accent }}
            className="inline-block h-4 w-1.5 animate-pulse align-middle"
          />
        )}
      </div>
    </article>
  );
}

interface ResumeBuilderViewProps {
  store: OfferHuntDatabase;
  onStoreUpdated: (next: OfferHuntDatabase) => void;
  onGoToProfile: () => void;
}

export function ResumeBuilderView({ store, onStoreUpdated, onGoToProfile }: ResumeBuilderViewProps) {
  const [roleInput, setRoleInput] = useState<string>();
  const targetRole = roleInput ?? store.profile.targetRoles[0] ?? "";
  const [targetJd, setTargetJd] = useState("");
  const [theme, setTheme] = useState<VisualTheme>("offerhunter");
  const [streaming, setStreaming] = useState(false);
  const [liveMarkdown, setLiveMarkdown] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(store.generatedResumes[0]?.id ?? null);
  const [viewMode, setViewMode] = useState<"outline" | "latex">("outline");
  const [isEditing, setIsEditing] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [editedById, setEditedById] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);

  const selected: GeneratedResumeRecord | null =
    store.generatedResumes.find((r) => r.id === selectedId) ?? store.generatedResumes[0] ?? null;

  const isModified = Boolean(
    selected && editedById[selected.id] !== undefined && editedById[selected.id] !== selected.markdown,
  );

  const activeMarkdown = streaming
    ? liveMarkdown
    : selected
      ? (editedById[selected.id] ?? selected.markdown)
      : "";

  const hasData = Boolean(
    store.profile.name ||
      store.profile.experiences.length ||
      store.profile.facts.length ||
      store.materials.some((m) => m.enabled),
  );

  async function handleBuild() {
    setStreaming(true);
    setLiveMarkdown("");
    setError(null);
    setViewMode("outline");
    setIsEditing(false);

    try {
      const res = await fetch("/api/build-resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetRole, targetJd, style: theme }),
      });

      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({ error: "生成失败" }));
        setError(err.error || "生成失败");
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";

        for (const frame of frames) {
          let evName = "";
          let dataStr = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          const parsed = JSON.parse(dataStr);
          if (evName === "delta" && parsed.text) {
            setLiveMarkdown((prev) => prev + parsed.text);
          } else if (evName === "result") {
            onStoreUpdated(parsed.store as OfferHuntDatabase);
            setSelectedId(parsed.id);
          } else if (evName === "error") {
            setError(parsed.message || "生成出错");
          }
        }
      }
    } catch {
      setError("流式连接中断");
    } finally {
      setStreaming(false);
    }
  }

  function exportPdf() {
    if (!activeMarkdown.trim()) return;
    const printHtml = buildPrintableResumeHtml(
      activeMarkdown,
      theme,
      selected ? `${selected.targetRole} - 定制简历` : "OfferHunt 简历",
    );
    const printWin = window.open("", "_blank", "width=860,height=1020");
    if (!printWin) return;
    printWin.document.write(printHtml);
    printWin.document.close();
    printWin.focus();
    setTimeout(() => printWin.print(), 250);
  }

  async function handleDelete(id: string) {
    if (!window.confirm("删除这个简历版本和对应的编辑内容？")) return;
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
      onStoreUpdated(applyStoreMutation(store, (await res.json()) as StoreMutationResult));
    }
  }

  return (
    <div className="space-y-4">
      <div className="gemini-spark-box" data-active={streaming}>
        <div className="flex flex-wrap items-end gap-3 rounded-[inherit] bg-white p-4">
          <label className="flex min-w-0 basis-full flex-col gap-1.5 text-[13px] font-medium sm:basis-56">
            目标岗位
            <input
              name="role"
              value={targetRole}
              disabled={streaming}
              onChange={(e) => setRoleInput(e.target.value)}
              placeholder="如前端开发实习生…"
              className="rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3 py-2.5 text-sm font-normal"
            />
          </label>
          <label className="flex min-w-0 flex-1 basis-56 flex-col gap-1.5 text-[13px] font-medium">
            岗位要求（选填）
            <textarea
              name="requirements"
              rows={1}
              value={targetJd}
              disabled={streaming}
              onChange={(e) => setTargetJd(e.target.value)}
              placeholder="粘贴招聘原文或关键词…"
              className="max-h-36 resize-none rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3 py-2.5 text-sm font-normal [field-sizing:content]"
            />
          </label>
          {hasData ? (
            <md-filled-button disabled={streaming || !targetRole.trim()} onClick={handleBuild}>
              {streaming ? "正在生成…" : "生成简历"}
            </md-filled-button>
          ) : (
            <md-outlined-button onClick={onGoToProfile}>去建档</md-outlined-button>
          )}
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2.5 rounded-[20px] bg-[var(--md-sys-color-error-container)] px-4 py-3 text-xs text-[var(--md-sys-color-error)]">
          <span className="material-symbols-rounded text-[18px]">error</span>
          <span>{error}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left: Only show History List when there are multiple versions */}
        {store.generatedResumes.length > 1 && (
          <aside className="xl:col-span-3">
            <div className="overflow-hidden rounded-[24px] bg-[var(--md-sys-color-surface-container-lowest)] shadow-xs">
              <div className="flex items-center justify-between border-b border-[var(--md-sys-color-outline-variant)]/60 px-4 py-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--md-sys-color-on-surface)]">
                  <span className="material-symbols-rounded text-[18px] text-[var(--md-sys-color-primary)]">
                    history
                  </span>
                  已生成版本
                </div>
                <span className="rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
                  {store.generatedResumes.length}
                </span>
              </div>
              <div className="space-y-1 p-2">
                {store.generatedResumes.map((rec) => {
                  const isActive = !streaming && selected?.id === rec.id;
                  const hasLocalEdit =
                    editedById[rec.id] !== undefined && editedById[rec.id] !== rec.markdown;
                  return (
                    <div
                      key={rec.id}
                      className={`group flex items-center justify-between gap-1 rounded-[18px] px-3 py-2 text-xs transition-colors ${
                        isActive
                          ? "bg-[var(--md-sys-color-primary-container)]/60 text-[var(--md-sys-color-on-primary-container)]"
                          : "hover:bg-[var(--md-sys-color-surface-container-low)]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedId(rec.id);
                        }}
                        className="relative min-w-0 flex-1 overflow-hidden rounded-xl py-0.5 text-left"
                      >
                        <md-ripple />
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-semibold text-[var(--md-sys-color-on-surface)]">
                            {rec.targetRole}
                          </span>
                          {hasLocalEdit && (
                            <span className="shrink-0 rounded-full bg-[var(--md-sys-color-primary)]/15 px-1.5 py-0.5 text-[10px] font-medium text-[var(--md-sys-color-primary)]">
                              已编辑
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
                          {new Date(rec.createdAt).toLocaleTimeString("zh-CN", {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </div>
                      </button>
                      <md-icon-button aria-label="删除版本" onClick={() => handleDelete(rec.id)}>
                        <span className="material-symbols-rounded text-[18px] text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-error)]">
                          delete
                        </span>
                      </md-icon-button>
                    </div>
                  );
                })}
              </div>
            </div>
          </aside>
        )}

        {/* Right: Dynamic Live HTML Outline Canvas */}
        <section className={store.generatedResumes.length > 1 ? "xl:col-span-9" : "xl:col-span-12"}>
          {!selected && !streaming ? (
            <div className="mx-auto max-w-[780px] rounded-[20px] bg-white p-8 sm:p-12">
              <h2 className="text-xl font-semibold">{store.profile.name || "简历预览"}</h2>
              <p className="mt-2 text-sm leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                {hasData
                  ? "填写目标岗位后生成简历。你可以逐段修改，再导出 PDF。"
                  : "先去建档，上传简历或写一段经历。"}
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
              {/* Dynamic Style & Export Toolbar */}
              <div className="overflow-hidden rounded-[24px] bg-[var(--md-sys-color-surface-container-lowest)] shadow-xs">
                {streaming && <md-linear-progress indeterminate four-color className="w-full" />}
                <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(Object.keys(THEMES) as VisualTheme[]).map((k) => {
                      const active = theme === k;
                      return (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setTheme(k)}
                          className={`relative inline-flex items-center gap-1.5 overflow-hidden rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                            active
                              ? "bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]"
                              : "bg-[var(--md-sys-color-surface-container-low)] text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container)]"
                          }`}
                        >
                          <md-ripple />
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: THEMES[k].accent }}
                          />
                          {THEMES[k].label}
                        </button>
                      );
                    })}
                    {!streaming && isModified && (
                      <span className="ml-1 inline-flex items-center gap-1 rounded-full bg-[var(--md-sys-color-secondary-container)] px-2.5 py-1 text-[11px] font-medium text-[var(--md-sys-color-on-secondary-container)]">
                        <span className="material-symbols-rounded text-[14px]">edit_note</span>
                        本页已修改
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
                          <md-filled-tonal-button onClick={() => setIsEditing((v) => !v)}>
                            <span slot="icon" className="material-symbols-rounded text-[18px]">
                              {isEditing ? "check" : "edit"}
                            </span>
                            {isEditing ? "完成" : "编辑"}
                          </md-filled-tonal-button>
                        </>
                      )}
                      <md-icon-button
                        aria-label={viewMode === "outline" ? "切换 LaTeX 源码" : "返回 HTML 大纲"}
                        onClick={() => {
                          const nextMode = viewMode === "outline" ? "latex" : "outline";
                          setViewMode(nextMode);
                          if (nextMode === "latex") setIsEditing(false);
                        }}
                      >
                        <span className="material-symbols-rounded text-[20px]">
                          {viewMode === "outline" ? "code" : "article"}
                        </span>
                      </md-icon-button>
                      <md-icon-button
                        aria-label="复制内容"
                        onClick={async () => {
                          await navigator.clipboard.writeText(
                            viewMode === "latex" ? selected.latex : activeMarkdown,
                          );
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1500);
                        }}
                      >
                        <span className="material-symbols-rounded text-[20px]">
                          {copied ? "check" : "content_copy"}
                        </span>
                      </md-icon-button>
                      <md-filled-button onClick={exportPdf}>
                        <span slot="icon" className="material-symbols-rounded text-[18px]">
                          print
                        </span>
                        PDF
                      </md-filled-button>
                    </div>
                  )}
                </div>
              </div>

              {viewMode === "outline" || streaming ? (
                !streaming && isEditing && selected ? (
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    {/* Live Markdown Editor Pane */}
                    <div className="flex flex-col overflow-hidden rounded-[24px] bg-[var(--md-sys-color-surface-container-lowest)] shadow-xs">
                      <div className="flex items-center justify-between border-b border-[var(--md-sys-color-outline-variant)]/60 bg-[var(--md-sys-color-surface-container-low)] px-4 py-2.5">
                        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--md-sys-color-on-surface)]">
                          <span className="material-symbols-rounded text-[18px] text-[var(--md-sys-color-primary)]">
                            edit_document
                          </span>
                          编辑简历（刷新后还原）
                        </div>
                        {isModified && (
                          <md-text-button
                            onClick={() =>
                              setEditedById((prev) => {
                                const next = { ...prev };
                                delete next[selected.id];
                                return next;
                              })
                            }
                          >
                            恢复原稿
                          </md-text-button>
                        )}
                      </div>
                      <textarea
                        ref={editor}
                        value={activeMarkdown}
                        onChange={(e) =>
                          setEditedById((prev) => ({
                            ...prev,
                            [selected.id]: e.target.value,
                          }))
                        }
                        spellCheck={false}
                        aria-label="编辑简历内容"
                        placeholder="编辑 Markdown 大纲…"
                        className="font-code min-h-[600px] w-full flex-1 resize-y bg-[var(--md-sys-color-surface-container-lowest)] p-5 text-xs leading-relaxed text-[var(--md-sys-color-on-surface)] focus:outline-none"
                      />
                    </div>

                    {/* Live Preview Pane */}
                    <LiveHtmlOutline markdown={activeMarkdown} theme={theme} streaming={false} compact />
                  </div>
                ) : (
                  <LiveHtmlOutline markdown={activeMarkdown} theme={theme} streaming={streaming} />
                )
              ) : (
                <pre className="font-code max-h-[620px] overflow-auto rounded-[24px] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] p-6 text-xs leading-relaxed text-[var(--md-sys-color-on-surface)]">
                  {selected?.latex}
                </pre>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
