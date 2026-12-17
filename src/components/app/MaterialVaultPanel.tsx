"use client";

import { useRef, useState } from "react";
import type { MaterialFormat, MaterialItem, OfferHuntDatabase } from "@/lib/storage/db";

interface MaterialVaultPanelProps {
  materials: MaterialItem[];
  onStoreUpdated: (nextStore: OfferHuntDatabase) => void;
}

function formatIcon(format: MaterialFormat): string {
  switch (format) {
    case "note":
      return "sticky_note_2";
    case "pdf":
      return "picture_as_pdf";
    case "tex":
    case "html":
      return "code";
    default:
      return "description";
  }
}

function formatMeta(item: MaterialItem): string {
  if (item.format === "note") {
    return `${item.extractedText.length} 字`;
  }
  if (item.sizeBytes < 1024) {
    return `${item.sizeBytes} B`;
  }
  if (item.sizeBytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`;
  }
  return `${(item.sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function MaterialVaultPanel({ materials, onStoreUpdated }: MaterialVaultPanelProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [addingNote, setAddingNote] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteText, setNoteText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const enabledCount = materials.filter((m) => m.enabled).length;

  async function uploadFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      for (const f of files) form.append("files", f);
      const res = await fetch("/api/materials", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "导入失败，请稍后重试");
      } else {
        onStoreUpdated(data as OfferHuntDatabase);
        if (Array.isArray(data.warnings) && data.warnings.length > 0) {
          setError(data.warnings.join("；"));
        }
      }
    } catch {
      setError("上传失败，请检查网络或文件格式");
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function submitNote() {
    if (!noteText.trim()) return;
    setUploading(true);
    setError(null);
    try {
      const res = await fetch("/api/materials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "add_note", name: noteTitle, text: noteText }),
      });
      const data = await res.json();
      if (res.ok) {
        onStoreUpdated(data as OfferHuntDatabase);
        setNoteTitle("");
        setNoteText("");
        setAddingNote(false);
      } else {
        setError(data.error || "保存失败");
      }
    } catch {
      setError("保存失败，请稍后重试");
    } finally {
      setUploading(false);
    }
  }

  async function toggleMaterial(id: string, enabled: boolean) {
    const res = await fetch("/api/materials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "toggle", id, enabled }),
    });
    if (res.ok) onStoreUpdated((await res.json()) as OfferHuntDatabase);
  }

  async function deleteMaterial(id: string) {
    if (!window.confirm("从素材库删除这份素材？")) return;
    const res = await fetch("/api/materials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", id }),
    });
    if (res.ok) onStoreUpdated((await res.json()) as OfferHuntDatabase);
  }

  return (
    <div className="space-y-4">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--md-sys-color-on-surface)]">
            个人素材库
          </span>
          <span className="rounded-full bg-[var(--md-sys-color-primary-container)] px-2.5 py-0.5 font-code text-[11px] font-semibold text-[var(--md-sys-color-on-primary-container)]">
            {enabledCount}/{materials.length}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <md-outlined-button
            type="button"
            onClick={() => setAddingNote((v) => !v)}
          >
            <span slot="icon" className="material-symbols-rounded" style={{ fontSize: "17px" }}>
              {addingNote ? "close" : "edit_note"}
            </span>
            {addingNote ? "收起笔记" : "零散笔记"}
          </md-outlined-button>

          <md-filled-tonal-button
            type="button"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
          >
            <span slot="icon" className="material-symbols-rounded" style={{ fontSize: "17px" }}>
              upload_file
            </span>
            上传文件
          </md-filled-tonal-button>

          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".pdf,.docx,.md,.txt,.tex,.html,.htm"
            className="hidden"
            onChange={(e) => e.target.files && uploadFiles(e.target.files)}
          />
        </div>
      </div>

      {/* Expressive M3 Drag-and-Drop Surface */}
      <div
        role="button"
        tabIndex={0}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (e.dataTransfer.files.length > 0) uploadFiles(e.dataTransfer.files);
        }}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        className={`relative flex cursor-pointer flex-col items-center justify-center gap-2 overflow-hidden rounded-[20px] border-[1.5px] border-dashed px-4 py-6 text-center transition duration-200 ${
          dragging
            ? "border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-primary-container)]/45 text-[var(--md-sys-color-on-primary-container)]"
            : "border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-low)]/75 text-[var(--md-sys-color-on-surface-variant)] hover:border-[var(--md-sys-color-primary)]/50 hover:bg-[var(--md-sys-color-surface-container-low)]"
        }`}
      >
        <md-ripple />
        <div
          className={`relative z-10 flex h-10 w-10 items-center justify-center rounded-full transition ${
            dragging
              ? "bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)]"
              : "bg-[var(--md-sys-color-surface-container-lowest)] text-[var(--md-sys-color-primary)]"
          }`}
        >
          {uploading ? (
            <md-circular-progress indeterminate style={{ width: "20px", height: "20px" }} />
          ) : (
            <span className="material-symbols-rounded" style={{ fontSize: "20px" }}>
              cloud_upload
            </span>
          )}
        </div>
        <div className="relative z-10 space-y-0.5">
          <div className="text-[13px] font-medium text-[var(--md-sys-color-on-surface)]">
            {uploading ? "正在解析文件…" : dragging ? "松手即可导入素材" : "拖入或点击上传多个文件"}
          </div>
          <div className="text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
            支持 PDF · DOCX · MD · TEX · TXT · HTML
          </div>
        </div>
      </div>

      {/* Inline Scattered Note Composer */}
      {addingNote && (
        <div className="space-y-3 rounded-[20px] bg-[var(--md-sys-color-surface-container-low)] p-4">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--md-sys-color-on-surface)]">
            <span
              className="material-symbols-rounded text-[var(--md-sys-color-primary)]"
              style={{ fontSize: "18px" }}
            >
              sticky_note_2
            </span>
            记一条零散素材
          </div>
          <input
            type="text"
            value={noteTitle}
            onChange={(e) => setNoteTitle(e.target.value)}
            aria-label="笔记标题"
            placeholder="笔记标题，如实习复盘…"
            className="w-full rounded-[14px] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] px-3.5 py-2 text-xs text-[var(--md-sys-color-on-surface)] placeholder:text-[var(--md-sys-color-on-surface-variant)]/60 focus:border-[var(--md-sys-color-primary)] focus:outline-none"
          />
          <textarea
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            rows={4}
            aria-label="笔记内容"
            placeholder="粘贴项目记录、代码链接或成绩数据…"
            className="w-full resize-none rounded-[14px] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-lowest)] p-3 text-xs leading-relaxed text-[var(--md-sys-color-on-surface)] placeholder:text-[var(--md-sys-color-on-surface-variant)]/60 focus:border-[var(--md-sys-color-primary)] focus:outline-none"
          />
          <div className="flex items-center justify-end gap-2">
            <md-text-button type="button" onClick={() => setAddingNote(false)}>
              取消
            </md-text-button>
            <md-filled-tonal-button
              type="button"
              disabled={uploading || !noteText.trim()}
              onClick={submitNote}
            >
              存入素材库
            </md-filled-tonal-button>
          </div>
        </div>
      )}

      {/* Error / Warning Notice */}
      {error && (
        <div className="flex items-start gap-2 rounded-[16px] bg-[var(--md-sys-color-error-container)] px-3.5 py-2.5 text-xs text-[var(--md-sys-color-error)]">
          <span className="material-symbols-rounded mt-0.5 shrink-0" style={{ fontSize: "16px" }}>
            error_outline
          </span>
          <span className="leading-relaxed">{error}</span>
        </div>
      )}

      {/* Materials List */}
      {materials.length > 0 ? (
        <div className="space-y-3">
          <md-divider />
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
            <span>只分析勾选的素材</span>
            <span>已启用 {enabledCount} 份</span>
          </div>
          <ul className="space-y-2">
            {materials.map((m) => (
              <li
                key={m.id}
                className={`group flex items-center justify-between gap-2.5 rounded-[16px] px-3 py-2 transition ${
                  m.enabled
                    ? "bg-[var(--md-sys-color-surface-container-low)]/85 hover:bg-[var(--md-sys-color-surface-container)]/75"
                    : "bg-[var(--md-sys-color-surface-container-low)]/40 opacity-70 hover:opacity-100"
                }`}
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={m.enabled}
                    onChange={() => toggleMaterial(m.id, !m.enabled)}
                    className="h-4 w-4 shrink-0 cursor-pointer rounded accent-[var(--md-sys-color-primary)]"
                  />
                  <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
                      m.format === "note"
                        ? "bg-[var(--md-sys-color-secondary-container)] text-[var(--md-sys-color-on-secondary-container)]"
                        : "bg-[var(--md-sys-color-primary-container)]/75 text-[var(--md-sys-color-on-primary-container)]"
                    }`}
                  >
                    <span className="material-symbols-rounded" style={{ fontSize: "17px" }}>
                      {formatIcon(m.format)}
                    </span>
                  </span>
                  <div className="min-w-0 flex-1">
                    <div
                      className={`truncate text-xs font-medium ${
                        m.enabled
                          ? "text-[var(--md-sys-color-on-surface)]"
                          : "text-[var(--md-sys-color-on-surface-variant)] line-through"
                      }`}
                    >
                      {m.name}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[var(--md-sys-color-on-surface-variant)]">
                      <span className="font-code uppercase">{m.format}</span>
                      <span>·</span>
                      <span>{formatMeta(m)}</span>
                    </div>
                  </div>
                </label>

                <md-icon-button
                  type="button"
                  aria-label={`删除 ${m.name}`}
                  onClick={() => deleteMaterial(m.id)}
                >
                  <span
                    className="material-symbols-rounded text-[var(--md-sys-color-on-surface-variant)]"
                    style={{ fontSize: "18px" }}
                  >
                    delete_outline
                  </span>
                </md-icon-button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        !addingNote && (
          <div className="rounded-[18px] bg-[var(--md-sys-color-surface-container-low)]/50 px-4 py-5 text-center text-xs text-[var(--md-sys-color-on-surface-variant)]">
            还没有上传素材，拖入旧简历或记一条零散笔记即可开始
          </div>
        )
      )}
    </div>
  );
}
