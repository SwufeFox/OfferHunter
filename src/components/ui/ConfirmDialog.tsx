"use client";

import { useRef, type RefObject } from "react";
import { AlertTriangle } from "lucide-react";
import { AccessibleDialog } from "@/components/ui/AccessibleDialog";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确定",
  cancelLabel = "取消",
  destructive = true,
  busy = false,
  fallbackFocusRef,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <AccessibleDialog
      open={open}
      onClose={onCancel}
      role="alertdialog"
      hasDescription={Boolean(description)}
      busy={busy}
      initialFocusRef={cancelButtonRef}
      fallbackFocusRef={fallbackFocusRef}
      backdropClassName="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
      panelClassName="w-full max-w-sm rounded-[24px] border border-[var(--md-sys-color-outline-variant)]/70 bg-white p-6 shadow-xl"
      backdropMotionProps={{
        initial: { opacity: 0 },
        animate: { opacity: 1 },
        exit: { opacity: 0 },
        transition: { duration: 0.15 },
      }}
      panelMotionProps={{
        initial: { opacity: 0, scale: 0.95, y: 8 },
        animate: { opacity: 1, scale: 1, y: 0 },
        exit: { opacity: 0, scale: 0.96, y: 6 },
        transition: { type: "spring", stiffness: 420, damping: 30 },
      }}
    >
      {({ titleId, descriptionId }) => (
        <>
          <div className="flex items-start gap-3.5">
            {destructive && (
              <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[var(--md-sys-color-error-container)] text-[var(--md-sys-color-error)]">
                <AlertTriangle className="size-5" aria-hidden />
              </span>
            )}
            <div className="min-w-0 flex-1">
              <h2
                id={titleId}
                className="text-[15px] font-semibold leading-snug text-[var(--md-sys-color-on-surface)]"
              >
                {title}
              </h2>
              {description && (
                <p
                  id={descriptionId}
                  className="mt-1.5 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]"
                >
                  {description}
                </p>
              )}
            </div>
          </div>

          <div className="mt-6 flex items-center justify-end gap-2">
            <button
              ref={cancelButtonRef}
              type="button"
              disabled={busy}
              onClick={onCancel}
              className="rounded-full px-4 py-2 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container)] disabled:opacity-50"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onConfirm()}
              className={`rounded-full px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 ${
                destructive
                  ? "bg-[var(--md-sys-color-error)]"
                  : "bg-[var(--md-sys-color-primary)]"
              }`}
            >
              {busy ? "处理中…" : confirmLabel}
            </button>
          </div>
        </>
      )}
    </AccessibleDialog>
  );
}
