"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  AlertCircle,
  Braces,
  CloudUpload,
  Code2,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FileUp,
  Image as ImageIcon,
  NotebookPen,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useMaterialElements } from "@/components/material/MaterialProvider";
import { AccessibleInput, AccessibleTextarea, FormField } from "@/components/ui/FormField";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import { resolveMaterialImageUrl } from "@/lib/avatar-placeholder";
import { buildMaterialsFormData } from "@/lib/client/extract-material";
import type { ClientMaterialItem, MaterialFormat } from "@/lib/storage/db";
import {
  applyStoreMutation,
  type StoreMutationResult,
  type StoreUpdater,
} from "@/lib/store-mutations";

interface MaterialVaultPanelProps {
  materials: ClientMaterialItem[];
  avatarUrl?: string;
  onStoreUpdated: StoreUpdater;
}

function renderFormatIcon(format: MaterialFormat) {
  switch (format) {
    case "note":
      return <StickyNote className="size-4" />;
    case "pdf":
      return <FileText className="size-4" />;
    case "image":
      return <ImageIcon className="size-4" />;
    case "csv":
      return <FileSpreadsheet className="size-4" />;
    case "json":
      return <Braces className="size-4" />;
    case "tex":
    case "html":
      return <Code2 className="size-4" />;
    default:
      return <FileCode2 className="size-4" />;
  }
}

function formatMeta(item: ClientMaterialItem): string {
  if (item.format === "note") {
    return `${item.extractedTextLength ?? item.extractedText?.length ?? 0} 字`;
  }
  if (item.sizeBytes < 1024) {
    return `${item.sizeBytes} B`;
  }
  if (item.sizeBytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`;
  }
  return `${(item.sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

const MATERIAL_VAULT_ELEMENTS = [
  "md-outlined-button",
  "md-filled-tonal-button",
  "md-text-button",
  "md-icon-button",
  "md-circular-progress",
  "md-ripple",
  "md-divider",
] as const;

export function MaterialVaultPanel({
  materials,
  avatarUrl,
  onStoreUpdated,
}: MaterialVaultPanelProps) {
  useMaterialElements(MATERIAL_VAULT_ELEMENTS);
  const inputRef = useRef<HTMLInputElement>(null);
  const uploadDropzoneRef = useRef<HTMLDivElement | null>(null);
  const noteFormId = useId();
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [addingNote, setAddingNote] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteText, setNoteText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const announcePolite = useAnnounce("polite");
  const announceAssertive = useAnnounce("assertive");
  const prevErrorRef = useRef<string | null>(null);

  useEffect(() => {
    if (!prevErrorRef.current && error) {
      announceAssertive(error);
    }
    prevErrorRef.current = error;
  }, [error, announceAssertive]);

  const enabledCount = materials.filter((m) => m.enabled).length;

  async function uploadFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    if (files.length > 5) {
      setError("单次最多上传 5 个文件，请分批上传。");
      if (inputRef.current) inputRef.current.value = "";
      return;
    }
    const oversized = files.find((f) => f.size > 5 * 1024 * 1024);
    if (oversized) {
      setError(`${oversized.name} 超过单文件 5 MB 限制。`);
      if (inputRef.current) inputRef.current.value = "";
      return;
    }
    setUploading(true);
    setError(null);
    announcePolite("正在解析上传的文件");
    try {
      const prepared = await buildMaterialsFormData(files);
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
        setError(data.error || "导入失败，请稍后重试");
      } else {
        onStoreUpdated((prev) => applyStoreMutation(prev, data));
        announcePolite("文件上传并解析完成");
        const warnings = [
          ...prepared.clientErrors,
          ...(Array.isArray(data.warnings) ? data.warnings : []),
        ];
        if (warnings.length > 0) {
          setError(warnings.join("；"));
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
    announcePolite("正在保存笔记");
    try {
      const res = await fetch("/api/materials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "add_note", name: noteTitle, text: noteText }),
      });
      const data = (await res.json()) as StoreMutationResult & { error?: string };
      if (res.ok) {
        onStoreUpdated((prev) => applyStoreMutation(prev, data));
        announcePolite("笔记已存入素材库");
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
    if (res.ok) {
      const result = (await res.json()) as StoreMutationResult;
      onStoreUpdated((prev) => applyStoreMutation(prev, result));
    }
  }

  async function confirmDeleteMaterial(id: string) {
    const res = await fetch("/api/materials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", id }),
    });
    if (res.ok) {
      const result = (await res.json()) as StoreMutationResult;
      onStoreUpdated((prev) => applyStoreMutation(prev, result));
    }
    setPendingDeleteId(null);
  }

  async function setAsAvatar(nextUrl: string | null, materialId?: string) {
    const res = await fetch("/api/store", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        nextUrl && materialId
          ? { action: "set_avatar", materialId }
          : { action: "set_avatar", avatarUrl: nextUrl },
      ),
    });
    if (res.ok) {
      const result = (await res.json()) as StoreMutationResult;
      onStoreUpdated((prev) => applyStoreMutation(prev, result, { avatarUrl: nextUrl }));
    }
  }

  function deleteMaterial(id: string) {
    setPendingDeleteId(id);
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
            aria-expanded={addingNote ? "true" : "false"}
            aria-controls={addingNote ? noteFormId : undefined}
            onClick={() => setAddingNote((v) => !v)}
          >
            <span slot="icon" className="inline-flex items-center">
              {addingNote ? <X className="size-4" /> : <NotebookPen className="size-4" />}
            </span>
            {addingNote ? "收起笔记" : "零散笔记"}
          </md-outlined-button>

          <md-filled-tonal-button
            type="button"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
          >
            <span slot="icon" className="inline-flex items-center">
              <FileUp className="size-4" />
            </span>
            上传文件
          </md-filled-tonal-button>

          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".pdf,.docx,.png,.jpg,.jpeg,.webp,.gif,.md,.markdown,.txt,.rtf,.csv,.tsv,.json,.yaml,.yml,.tex,.html,.htm,.xml,.rst,.org,.log,.adoc,image/*"
            className="hidden"
            onChange={(e) => e.target.files && uploadFiles(e.target.files)}
          />
        </div>
      </div>

      {/* Expressive M3 Drag-and-Drop Surface */}
      <div
        ref={uploadDropzoneRef}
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
            <md-circular-progress
              indeterminate
              aria-hidden="true"
              style={{ width: "20px", height: "20px" }}
            />
          ) : (
            <CloudUpload aria-hidden="true" className="size-5" />
          )}
        </div>
        <div className="relative z-10 space-y-0.5">
          <div className="text-[13px] font-medium text-[var(--md-sys-color-on-surface)]">
            {uploading ? "正在解析…" : dragging ? "松手导入" : "拖入、粘贴或点击上传"}
          </div>
          <div className="text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
            PDF / Word / 图片截图 / Markdown / TXT（≤ 5MB）
          </div>
        </div>
      </div>

      {/* Inline Scattered Note Composer */}
      {addingNote && (
        <div
          id={noteFormId}
          className="space-y-3 rounded-[20px] bg-[var(--md-sys-color-surface-container-low)] p-4"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--md-sys-color-on-surface)]">
            <StickyNote className="size-4 text-[var(--md-sys-color-primary)]" />
            记一条零散素材
          </div>
          <FormField label="笔记标题">
            {(controlProps) => (
              <AccessibleInput
                {...controlProps}
                type="text"
                value={noteTitle}
                onChange={(e) => setNoteTitle(e.target.value)}
                placeholder="如实习复盘…"
                className="w-full rounded-[14px] bg-[var(--md-sys-color-surface-container-lowest)] px-3.5 py-2 text-xs text-[var(--md-sys-color-on-surface)]"
              />
            )}
          </FormField>
          <FormField label="笔记内容">
            {(controlProps) => (
              <AccessibleTextarea
                {...controlProps}
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                rows={4}
                placeholder="粘贴项目记录、代码链接或成绩数据…"
                className="w-full resize-none rounded-[14px] bg-[var(--md-sys-color-surface-container-lowest)] p-3 text-xs leading-relaxed text-[var(--md-sys-color-on-surface)]"
              />
            )}
          </FormField>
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
        <div
          role="alert"
          aria-live="off"
          className="flex items-start gap-2 rounded-[16px] bg-[var(--md-sys-color-error-container)] px-3.5 py-2.5 text-xs text-[var(--md-sys-color-error)]"
        >
          <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span className="leading-relaxed">{error}</span>
        </div>
      )}

      {/* Materials List */}
      {materials.length > 0 ? (
        <div className="space-y-3">
          <md-divider />
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
            <span>已勾选参与分析</span>
            <span>{enabledCount} 份</span>
          </div>
          <ul className="space-y-2">
            {materials.map((m) => {
              const resolvedImageUrl =
                m.format === "image"
                  ? (m.imageUrl ?? resolveMaterialImageUrl(m.dataUrl, avatarUrl))
                  : undefined;
              const isCurrentAvatar = Boolean(
                avatarUrl &&
                  (m.isAvatar || (resolvedImageUrl && avatarUrl === resolvedImageUrl)),
              );
              return (
              <li
                key={m.id}
                className={`group flex items-center justify-between gap-2.5 rounded-[16px] px-3 py-2 transition ${
                  m.enabled
                    ? "bg-[var(--md-sys-color-surface-container-low)]/85 hover:bg-[var(--md-sys-color-surface-container)]/75"
                    : "bg-[var(--md-sys-color-surface-container-low)]/40 hover:bg-[var(--md-sys-color-surface-container-low)]/85"
                }`}
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={m.enabled}
                    onChange={() => toggleMaterial(m.id, !m.enabled)}
                    className="h-4 w-4 shrink-0 cursor-pointer rounded accent-[var(--md-sys-color-primary)]"
                  />
                  {resolvedImageUrl ? (
                    <img
                      src={resolvedImageUrl}
                      alt={m.name}
                      loading="lazy"
                      className="h-8 w-8 shrink-0 rounded-lg border border-[var(--md-sys-color-outline-variant)] object-cover"
                    />
                  ) : (
                    <span
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
                        m.format === "note"
                          ? "bg-[var(--md-sys-color-secondary-container)] text-[var(--md-sys-color-on-secondary-container)]"
                          : "bg-[var(--md-sys-color-primary-container)]/75 text-[var(--md-sys-color-on-primary-container)]"
                      }`}
                    >
                      {renderFormatIcon(m.format)}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div
                      className={`truncate text-xs font-medium ${
                        m.enabled
                          ? "text-[var(--md-sys-color-on-surface)]"
                          : "text-[var(--app-color-text-muted)] line-through"
                      }`}
                    >
                      {m.name}
                    </div>
                    <div
                      className={`mt-0.5 flex items-center gap-1.5 text-[10.5px] ${
                        m.enabled
                          ? "text-[var(--md-sys-color-on-surface-variant)]"
                          : "text-[var(--app-color-text-muted)]"
                      }`}
                    >
                      <span className="font-code uppercase">{m.format}</span>
                      <span>·</span>
                      <span>{formatMeta(m)}</span>
                    </div>
                  </div>
                </label>

                {resolvedImageUrl && (
                  <button
                    type="button"
                    aria-pressed={isCurrentAvatar}
                    aria-label={
                      isCurrentAvatar
                        ? `取消将 ${m.name} 设为简历头像`
                        : `将 ${m.name} 设为头像`
                    }
                    onClick={() => void setAsAvatar(isCurrentAvatar ? null : resolvedImageUrl, m.id)}
                    className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      isCurrentAvatar
                        ? "bg-[var(--md-sys-color-primary)] text-white"
                        : "bg-white text-[var(--md-sys-color-primary)] ring-1 ring-[var(--md-sys-color-outline-variant)] hover:bg-[var(--md-sys-color-primary-container)]/50"
                    }`}
                  >
                    {isCurrentAvatar ? "简历头像" : "设为头像"}
                  </button>
                )}

                <md-icon-button
                  type="button"
                  aria-label={`删除 ${m.name}`}
                  onClick={() => deleteMaterial(m.id)}
                >
                  <Trash2 className="size-4 text-[var(--md-sys-color-on-surface-variant)]" />
                </md-icon-button>
              </li>
              );
            })}
          </ul>
        </div>
      ) : (
        !addingNote && (
          <div className="rounded-[18px] bg-[var(--md-sys-color-surface-container-low)]/50 px-4 py-5 text-center text-xs text-[var(--md-sys-color-on-surface-variant)]">
            还没有上传素材，拖入旧简历或记一条零散笔记即可开始
          </div>
        )
      )}
      <ConfirmDialog
        open={Boolean(pendingDeleteId)}
        cssScope="material-vault"
        title="从素材库删除这份素材？"
        description="删除后将不再参与后续的简历点评和生成。"
        confirmLabel="删除"
        fallbackFocusRef={uploadDropzoneRef}
        onCancel={() => setPendingDeleteId(null)}
        onConfirm={() => {
          if (pendingDeleteId) void confirmDeleteMaterial(pendingDeleteId);
        }}
      />
    </div>
  );
}
