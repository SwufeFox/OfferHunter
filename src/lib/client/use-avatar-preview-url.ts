"use client";

import { useEffect, useState } from "react";
import { isSafeRasterAvatarDataUrl } from "@/lib/avatar-placeholder";

const SAFE_RASTER_PARTS_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

export function dataUrlToBlob(dataUrl: string): Blob | null {
  if (!isSafeRasterAvatarDataUrl(dataUrl)) return null;
  const match = dataUrl.match(SAFE_RASTER_PARTS_RE);
  if (!match) return null;
  const mime = match[1];
  const raw = match[2];
  try {
    const binary = atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

/**
 * Converts a validated raster `data:image/...;base64,...` URL into a memoized `blob:` URL
 * for lightweight iframe preview hydration, revoking the object URL automatically on change
 * or unmount. Falls back to the validated `dataUrl` when running outside a browser or if
 * decoding fails, and returns `undefined` for non-raster or oversized inputs.
 */
export function useAvatarPreviewUrl(dataUrl?: string | null): string | undefined {
  const [blobState, setBlobState] = useState<{ source: string; url: string } | null>(null);

  useEffect(() => {
    if (!dataUrl || !isSafeRasterAvatarDataUrl(dataUrl)) {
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
  if (dataUrl.startsWith("blob:") || dataUrl.startsWith("/api/store?media=")) return dataUrl;
  if (!isSafeRasterAvatarDataUrl(dataUrl)) return undefined;
  if (blobState && blobState.source === dataUrl) return blobState.url;
  return dataUrl;
}
