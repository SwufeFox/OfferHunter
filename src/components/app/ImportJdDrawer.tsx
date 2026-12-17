"use client";

import { useState } from "react";
import { buildPlatformSearchLinks } from "@/lib/job-platforms";
import type { OfferHuntDatabase } from "@/lib/storage/db";

const PLATFORMS = ["BOSS直聘", "实习僧", "牛客", "脉脉", "公司官网", "LinkedIn"] as const;

export function ImportJdDrawer({
  query,
  hasData,
  onImported,
}: {
  query: string;
  hasData: boolean;
  onImported: (store: OfferHuntDatabase, offerId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState<string>("BOSS直聘");
  const [jdUrl, setJdUrl] = useState("");
  const [jdText, setJdText] = useState("");
  const [jdImage, setJdImage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const platformLinks = buildPlatformSearchLinks({ query: query || "AI 实习" });

  function handlePaste(e: React.ClipboardEvent) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imgItem = items.find((it) => it.type.startsWith("image/"));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setJdImage(reader.result);
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || (!jdText.trim() && !jdUrl.trim() && !jdImage)) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/import-jd", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          jdUrl: jdUrl.trim() || undefined,
          jdText: jdText.trim() || undefined,
          jdImageDataUrl: jdImage ?? undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        store?: OfferHuntDatabase;
        offerId?: string;
        error?: string;
      };
      if (!res.ok || !data.store || !data.offerId) {
        setError(data.error || "导入 JD 定制失败，请重试。");
        return;
      }
      setJdUrl("");
      setJdText("");
      setJdImage(null);
      setOpen(false);
      onImported(data.store, data.offerId);
    } catch {
      setError("网络请求失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="rounded-[16px] bg-white px-3.5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-[var(--md-sys-color-on-surface-variant)]">
            直达平台搜岗：
          </span>
          {platformLinks.map((p) => (
            <a
              key={p.id}
              href={p.url}
              target="_blank"
              rel="noreferrer"
              title={p.purpose}
              className="inline-flex items-center gap-0.5 rounded-full bg-[var(--md-sys-color-surface-container-low)] px-2.5 py-1 text-[11px] font-medium text-[var(--md-sys-color-on-surface)] transition-colors hover:bg-[var(--md-sys-color-primary-container)] hover:text-[var(--md-sys-color-on-primary-container)]"
            >
              <span>{p.shortName}</span>
              <span aria-hidden className="text-[10px] opacity-60">↗</span>
            </a>
          ))}
        </div>
        <button
          type="button"
          disabled={!hasData}
          onClick={() => setOpen((v) => !v)}
          className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-45 ${
            open
              ? "bg-[var(--md-sys-color-primary)] text-white"
              : "bg-[var(--md-sys-color-primary-container)]/75 text-[var(--md-sys-color-on-primary-container)] hover:bg-[var(--md-sys-color-primary-container)]"
          }`}
        >
          <span>{open ? "收起导入" : "+ 导入外部 JD / 截图定制"}</span>
        </button>
      </div>

      {open && (
        <form onSubmit={handleSubmit} className="mt-3 space-y-2.5 border-t border-[var(--md-sys-color-outline-variant)]/60 pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {PLATFORMS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPlatform(p)}
                className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  platform === p
                    ? "bg-zinc-900 text-white"
                    : "bg-[var(--md-sys-color-surface-container-low)] text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
                }`}
              >
                {p}
              </button>
            ))}
            <input
              type="url"
              value={jdUrl}
              onChange={(e) => setJdUrl(e.target.value)}
              placeholder="可选：粘贴公开岗位链接（https://...）"
              className="min-w-[200px] flex-1 rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3 py-1.5 text-xs outline-none focus:ring-1 focus:ring-[var(--md-sys-color-primary)]"
            />
          </div>

          <textarea
            rows={3}
            value={jdText}
            onChange={(e) => setJdText(e.target.value)}
            onPaste={handlePaste}
            placeholder={`把在 ${platform} 看到的岗位 JD 复制粘贴到这里，或直接 Ctrl+V 粘贴岗位截图…`}
            className="w-full rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3.5 py-2.5 text-xs leading-relaxed outline-none focus:ring-1 focus:ring-[var(--md-sys-color-primary)]"
          />

          {jdImage && (
            <div className="flex items-center gap-3 rounded-xl border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-low)]/50 p-2">
              <img src={jdImage} alt="JD 截图预览" className="h-14 w-auto rounded-lg object-cover" />
              <span className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
                已附带 JD 截图（AI 将直接识图提取岗位要求）
              </span>
              <button
                type="button"
                onClick={() => setJdImage(null)}
                className="ml-auto text-xs text-[var(--md-sys-color-error)] hover:underline"
              >
                移除
              </button>
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-[var(--md-sys-color-error)]">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
              自动提取公司官网风格 + OfferHunter 四行 STAR 简历 + BOSS 打招呼语
            </span>
            <button
              type="submit"
              disabled={submitting || (!jdText.trim() && !jdUrl.trim() && !jdImage)}
              className="rounded-full bg-[var(--md-sys-color-primary)] px-4 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {submitting ? "正在按 JD 定制投递包…" : "一键定制投递包"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
