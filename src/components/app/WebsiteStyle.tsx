"use client";

import { useState } from "react";
import { ChevronDown, PanelsTopLeft } from "lucide-react";
import type { OfferHuntDatabase, StoredOfferRecord } from "@/lib/storage/db";
import { applyMaterialDynamicSeed } from "@/components/material/MaterialProvider";

export function WebsiteStyle({
  offer,
  websiteCaptureSupported = true,
  onStoreUpdated,
}: {
  offer: StoredOfferRecord;
  websiteCaptureSupported?: boolean;
  onStoreUpdated: (store: OfferHuntDatabase) => void;
}) {
  const dna = offer.aestheticDna;
  const design = dna.website;
  const [url, setUrl] = useState(design ? dna.inspectedUrl : offer.companyUrl || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [applied, setApplied] = useState(false);

  return (
    <details className="group/site mb-4 rounded-2xl bg-[var(--md-sys-color-surface-container-low)] text-[13px]">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 hover:text-[var(--md-sys-color-primary)]">
        <PanelsTopLeft size={17} aria-hidden />
        <span className="shrink-0 font-semibold">官网风格</span>
        <span className="truncate text-[var(--md-sys-color-on-surface-variant)]">
          {busy
            ? "正在分析网页截图…"
            : design
              ? dna.vibe
              : !websiteCaptureSupported
                ? "标准排版（云端暂未启用网页截图）"
                : "未分析截图"}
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
          <div className="grid items-start gap-4 sm:grid-cols-[40%_1fr]">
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
                alt={`${offer.company}官网首屏截图`}
                className="mb-2 w-full rounded-lg border border-black/10"
              />
              {new URL(dna.inspectedUrl).hostname}　
              {new Date(design.capturedAt).toLocaleDateString("zh-CN")}
            </a>
            <div className="space-y-2">
              <p className="font-semibold">
                {dna.fontDetected}　
                {{ columns: "分栏", stack: "纵向", panels: "分块" }[design.structure]}排版
              </p>
              {dna.visualSignals.map((signal, i) => (
                <p key={i}>{signal}</p>
              ))}
            </div>
          </div>
        ) : (
          <p>
            {!dna.liveInspected && dna.visualSignals[0]?.includes("失败")
              ? dna.visualSignals[0]
              : "读取公开网页截图，按页面字体、配色和布局调整下方简历。正文不变。"}
          </p>
        )}
        {!websiteCaptureSupported ? (
          <p className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
            当前云端部署环境暂未启用无头浏览器截图，简历将保持清晰标准排版（本地运行版本支持自动提取官网视觉风格）。
          </p>
        ) : (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            setBusy(true);
            setError("");
            setApplied(false);
            try {
              const res = await fetch("/api/website-style", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: offer.id, url: url.trim() }),
              });
              const data = await res.json();
              if (!res.ok) {
                setError(data.error);
                return;
              }
              onStoreUpdated(data);
              const current = (data as OfferHuntDatabase).offers.find((item) => item.id === offer.id);
              if (current && form.isConnected)
                applyMaterialDynamicSeed(current.aestheticDna.primaryColor);
              setApplied(true);
            } catch {
              setError("官网分析请求中断，请稍后重试。");
            } finally {
              setBusy(false);
            }
          }}
        >
          <input
            name="companyUrl"
            type="url"
            aria-label="参考官网地址"
            placeholder="https://…"
            required
            disabled={busy}
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setApplied(false);
            }}
            className="min-w-0 flex-1 basis-56 rounded-xl bg-white px-3 py-2.5"
          />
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
          <p role="alert" className="text-[var(--md-sys-color-error)]">
            {error} 原版式已保留。
          </p>
        )}
        {applied && <p role="status">已更新版式，简历正文保持不变。</p>}
      </div>
    </details>
  );
}
