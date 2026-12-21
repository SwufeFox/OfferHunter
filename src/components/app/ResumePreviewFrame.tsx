"use client";

import type { ReactNode, Ref } from "react";

export const RESUME_PREVIEW_SANDBOX =
  "allow-same-origin allow-modals allow-popups allow-popups-to-escape-sandbox";

interface ResumePreviewFrameProps {
  iframeRef?: Ref<HTMLIFrameElement>;
  title: string;
  srcDoc: string;
  className?: string;
  containerClassName?: string;
  inert?: boolean;
  overlay?: ReactNode;
}

/**
 * Standardized sandboxed resume preview iframe wrapper:
 * - Permits external target="_blank" links (`allow-popups allow-popups-to-escape-sandbox`)
 *   while keeping `allow-scripts` omitted so untrusted/AI-generated HTML cannot run scripts.
 * - Marks the iframe container `inert` (plus `tabIndex={-1}` fallback) whenever an overlay
 *   such as `DesigningOverlay` covers the preview so keyboard focus never enters hidden content.
 */
export function ResumePreviewFrame({
  iframeRef,
  title,
  srcDoc,
  className,
  containerClassName,
  inert = false,
  overlay,
}: ResumePreviewFrameProps) {
  return (
    <div className={containerClassName ? `relative ${containerClassName}` : "relative"}>
      <div inert={inert} aria-hidden={inert || undefined}>
        <iframe
          ref={iframeRef}
          title={title}
          sandbox={RESUME_PREVIEW_SANDBOX}
          srcDoc={srcDoc}
          tabIndex={inert ? -1 : undefined}
          className={className}
        />
      </div>
      {overlay}
    </div>
  );
}
