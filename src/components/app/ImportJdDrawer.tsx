"use client";

import { useEffect, useId, useState } from "react";
import { AccessibleInput, AccessibleTextarea, FormField } from "@/components/ui/FormField";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import { useAbortableStreams } from "@/lib/client/use-abortable-streams";
import { isAbortError } from "@/lib/sse";
import type { StoreMutationResult } from "@/lib/store-mutations";

const PLATFORMS = ["BOSS直聘", "实习僧", "牛客", "脉脉", "公司官网", "LinkedIn"] as const;

export function ImportJdDrawer({
  id,
  open,
  resetSignal,
  onClose,
  onImported,
}: {
  id?: string;
  open: boolean;
  resetSignal?: number;
  onClose: () => void;
  onImported: (result: StoreMutationResult, offerId: string) => void;
}) {
  const [platform, setPlatform] = useState<string>("BOSS直聘");
  const [jdUrl, setJdUrl] = useState("");
  const [jdText, setJdText] = useState("");
  const [jdImage, setJdImage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const announcePolite = useAnnounce("polite");
  const streams = useAbortableStreams(resetSignal);

  useEffect(() => {
    if (!open) {
      streams.abortAll();
    }
  }, [open, streams]);

  if (!open) return null;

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
        announcePolite("已附带 JD 截图，AI 将直接识图提取岗位要求");
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || (!jdText.trim() && !jdUrl.trim() && !jdImage)) return;
    const controller = streams.start("import-jd");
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
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const data = (await res.json().catch(() => ({}))) as Partial<StoreMutationResult> & {
        offerId?: string;
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (!res.ok || !data.patch || typeof data.updatedAt !== "number" || !data.offerId) {
        setError(data.error || "导入 JD 定制失败，请重试。");
        return;
      }
      setJdUrl("");
      setJdText("");
      setJdImage(null);
      onClose();
      onImported({ patch: data.patch, updatedAt: data.updatedAt }, data.offerId);
    } catch (err) {
      if (!isAbortError(err)) {
        setError("网络请求失败，请重试。");
      }
    } finally {
      if (streams.release("import-jd", controller)) {
        setSubmitting(false);
      }
    }
  }

  return (
    <form
      id={id}
      onSubmit={handleSubmit}
      className="space-y-2.5 rounded-[16px] border border-[var(--md-sys-color-outline-variant)]/70 bg-white p-3.5"
    >
          <div className="flex flex-wrap items-center gap-1.5">
            {PLATFORMS.map((p) => (
              <button
                key={p}
                type="button"
                aria-pressed={platform === p}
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
            <FormField
              label="岗位链接（选填）"
              layout="inline"
              invalid={Boolean(error)}
              describedBy={error ? errorId : undefined}
              className="min-w-[240px] flex-1"
            >
              {(controlProps) => (
                <AccessibleInput
                  {...controlProps}
                  type="url"
                  value={jdUrl}
                  onChange={(e) => setJdUrl(e.target.value)}
                  placeholder="粘贴公开岗位链接（https://...）"
                  className="min-w-0 flex-1 rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3 py-1.5 text-xs focus:ring-1 focus:ring-[var(--md-sys-color-primary)]"
                />
              )}
            </FormField>
          </div>

          <FormField
            label="岗位描述（JD）"
            invalid={Boolean(error)}
            describedBy={error ? errorId : undefined}
          >
            {(controlProps) => (
              <AccessibleTextarea
                {...controlProps}
                rows={3}
                value={jdText}
                onChange={(e) => setJdText(e.target.value)}
                onPaste={handlePaste}
                placeholder={`把在 ${platform} 看到的岗位 JD 复制粘贴到这里，或直接 Ctrl+V 粘贴岗位截图…`}
                className="w-full rounded-xl bg-[var(--md-sys-color-surface-container-low)] px-3.5 py-2.5 text-xs leading-relaxed focus:ring-1 focus:ring-[var(--md-sys-color-primary)]"
              />
            )}
          </FormField>

          {jdImage && (
            <div className="flex items-center gap-3 rounded-xl border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-low)]/50 p-2">
              <img src={jdImage} alt="JD 截图预览" className="h-14 w-auto rounded-lg object-cover" />
              <span className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
                已附带 JD 截图（AI 将直接识图提取岗位要求）
              </span>
              <button
                type="button"
                onClick={() => {
                  setJdImage(null);
                  announcePolite("已移除 JD 截图");
                }}
                className="compact-target-tight ml-auto shrink-0 rounded-md px-1 text-xs text-[var(--md-sys-color-error)] hover:underline"
              >
                移除
              </button>
            </div>
          )}

          {error && (
            <p id={errorId} role="alert" className="text-xs text-[var(--md-sys-color-error)]">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
              支持粘贴文字或 Ctrl+V 截图，自动按目标公司定制投递包
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-full px-3 py-1.5 text-xs text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-low)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting || (!jdText.trim() && !jdUrl.trim() && !jdImage)}
                className="rounded-full bg-[var(--md-sys-color-primary)] px-4 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                {submitting ? "定制中…" : "一键定制"}
              </button>
            </div>
          </div>
        </form>
  );
}
