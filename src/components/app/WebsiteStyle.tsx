"use client";

import { useId, useState } from "react";
import { ChevronDown, PanelsTopLeft } from "lucide-react";
import { AccessibleInput, FormField } from "@/components/ui/FormField";
import type { StoredOfferRecord } from "@/lib/storage/db";
import {
  applyStoreMutation,
  type StoreMutationResult,
  type StoreUpdater,
} from "@/lib/store-mutations";
import { applyMaterialDynamicSeed } from "@/components/material/MaterialProvider";
import { useAbortableStreams } from "@/lib/client/use-abortable-streams";
import { isAbortError } from "@/lib/sse";

export function WebsiteStyle({
  offer,
  websiteCaptureSupported = true,
  resetSignal,
  onStoreUpdated,
}: {
  offer: StoredOfferRecord;
  websiteCaptureSupported?: boolean;
  resetSignal?: number;
  onStoreUpdated: StoreUpdater;
}) {
  const dna = offer.aestheticDna;
  const design = dna.website;
  const [url, setUrl] = useState(design ? dna.inspectedUrl : offer.companyUrl || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [applied, setApplied] = useState(false);
  const errorId = useId();
  const streams = useAbortableStreams(resetSignal);

  return (
    <details className="group/site mb-4 rounded-2xl bg-[var(--md-sys-color-surface-container-low)] text-[13px]">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 hover:text-[var(--md-sys-color-primary)]">
        <PanelsTopLeft size={17} aria-hidden />
        <span className="shrink-0 font-semibold">官网风格</span>
        <span className="truncate text-[var(--md-sys-color-on-surface-variant)]">
          {busy
            ? "正在提取官网配色与版式…"
            : design
              ? dna.vibe
              : "未提取官网风格"}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {design &&
            [dna.backgroundColor, dna.primaryColor, dna.secondaryColor, dna.inkColor].map((color, i) => (
              <span
                key={i}
                title={color}
                className="size-3.5 rounded-full border border-black/10"
                style={{ background: color }}
              />
            ))}
          <ChevronDown size={16} aria-hidden className="group-open/site:rotate-180" />
        </span>
      </summary>
      <div className="space-y-4 px-4 pb-4 leading-relaxed">
        {design ? (
          <div className={design.thumbnail ? "grid items-start gap-4 sm:grid-cols-[40%_1fr]" : "space-y-2.5"}>
            {design.thumbnail ? (
              <a
                href={dna.inspectedUrl}
                target="_blank"
                rel="noreferrer"
                className="block text-xs text-[var(--md-sys-color-primary)] hover:underline"
              >
                <img
                  src={design.thumbnail}
                  width="560"
                  height="350"
                  loading="lazy"
                  alt={`${offer.company}官网首屏截图`}
                  className="mb-2 w-full rounded-lg border border-black/10"
                />
                {new URL(dna.inspectedUrl).hostname}　
                {new Date(design.capturedAt).toLocaleDateString("zh-CN")}
              </a>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <a
                  href={dna.inspectedUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-[var(--md-sys-color-primary)] hover:underline"
                >
                  {(() => {
                    try {
                      return new URL(dna.inspectedUrl).hostname;
                    } catch {
                      return dna.inspectedUrl;
                    }
                  })()} ↗
                </a>
                <span className="text-[var(--md-sys-color-on-surface-variant)]">
                  已从官网提取品牌色与版式 · {new Date(design.capturedAt).toLocaleDateString("zh-CN")}
                </span>
              </div>
            )}
            <div className="space-y-2">
              <p className="font-semibold">
                {dna.fontDetected ? `${dna.fontDetected}　` : ""}
                {{ columns: "分栏", stack: "纵向", panels: "分块" }[design.structure]}排版
              </p>
              {dna.visualSignals.map((signal, i) => (
                <p key={i}>{signal}</p>
              ))}
            </div>
          </div>
        ) : (
          <p>
            输入目标公司官网地址，自动提取品牌配色、字体和排版风格应用到下方简历，正文内容不变。
          </p>
        )}
        {websiteCaptureSupported && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const controller = streams.start("website-style");
            setBusy(true);
            setError("");
            setApplied(false);
            try {
              const res = await fetch("/api/website-style", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: offer.id, url: url.trim() }),
                signal: controller.signal,
              });
              if (controller.signal.aborted) return;
              const data = (await res.json()) as StoreMutationResult & { error?: string };
              if (controller.signal.aborted) return;
              if (!res.ok) {
                setError(data.error || "官网风格提取失败。");
                return;
              }
              onStoreUpdated((prev) => applyStoreMutation(prev, data));
              if (data.patch.action === "upsert_offer" && form.isConnected) {
                applyMaterialDynamicSeed(data.patch.offer.aestheticDna.primaryColor);
              }
              setApplied(true);
            } catch (err) {
              if (!isAbortError(err)) {
                setError("官网分析请求中断，请稍后重试。");
              }
            } finally {
              if (streams.release("website-style", controller)) {
                setBusy(false);
              }
            }
          }}
        >
          <FormField
            label="参考官网地址"
            layout="inline"
            invalid={Boolean(error)}
            describedBy={error ? errorId : undefined}
            className="min-w-0 flex-1 basis-64"
            labelClassName="shrink-0 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)]"
          >
            {(controlProps) => (
              <AccessibleInput
                {...controlProps}
                name="companyUrl"
                type="url"
                placeholder="https://…"
                required
                disabled={busy}
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setApplied(false);
                }}
                className="min-w-0 flex-1 rounded-xl bg-white px-3 py-2.5"
              />
            )}
          </FormField>
          <button
            type="submit"
            disabled={busy || !url.trim()}
            className="rounded-full bg-[var(--md-sys-color-primary)] px-4 py-2.5 font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "分析中…" : "读取并应用版式"}
          </button>
        </form>
        )}
        {error && (
          <p id={errorId} role="alert" className="text-[var(--md-sys-color-error)]">
            {error} 原版式已保留。
          </p>
        )}
        {applied && <p role="status">已更新版式，简历正文保持不变。</p>}
      </div>
    </details>
  );
}
