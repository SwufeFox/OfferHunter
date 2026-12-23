"use client";

import { useEffect, useState } from "react";

function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
  if (!match) return null;
  const mime = match[1] || "application/octet-stream";
  const isBase64 = Boolean(match[2]);
  const raw = match[3] ?? "";
  try {
    if (isBase64) {
      const binary = atob(raw);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mime });
    }
    return new Blob([decodeURIComponent(raw)], { type: mime });
  } catch {
    return null;
  }
}

/**
 * Converts a `data:image/...` URL into a memoized `blob:` URL for lightweight
 * iframe preview hydration, revoking the object URL automatically on change or unmount.
 * Falls back to the original `dataUrl` when running outside a browser or if decoding fails.
 */
export function useAvatarPreviewUrl(dataUrl?: string | null): string | undefined {
  const [blobState, setBlobState] = useState<{ source: string; url: string } | null>(null);

  useEffect(() => {
    if (!dataUrl || !dataUrl.startsWith("data:image/")) {
      return;
    }
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return;
    }
    const blob = dataUrlToBlob(dataUrl);
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    setBlobState({ source: dataUrl, url: objectUrl });
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [dataUrl]);

  if (!dataUrl) return undefined;
  if (!dataUrl.startsWith("data:image/")) return dataUrl;
  if (blobState && blobState.source === dataUrl) return blobState.url;
  return dataUrl;
}
