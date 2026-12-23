export const AVATAR_PLACEHOLDER = "{{OFFERHUNT_AVATAR}}";

export const MAX_AVATAR_BYTES = 5 * 1024 * 1024; // 5 MB (consistent with MAX_FILE_BYTES)
export const MAX_AVATAR_DATA_URL_LENGTH = MAX_AVATAR_BYTES;

const RASTER_AVATAR_PREFIX_RE = /^data:image\/(png|jpeg|webp|gif);base64,/;
const SAFE_RASTER_AVATAR_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

const INLINED_IMG_AVATAR_RE = /(<img\b[^>]*?\bsrc=)(["'])data:image\/[^"']+\2([^>]*>)/gi;
const PLACEHOLDER_IMG_TAG_RE = /<img\b[^>]*\bsrc=(["'])\{\{OFFERHUNT_AVATAR\}\}\1[^>]*\/?>/gi;

export type RasterAvatarValidationResult =
  | { ok: true }
  | { ok: false; reason: "invalid_type" | "too_large" };

/**
 * Validates that a string is a base64-encoded raster image data URL
 * (PNG, JPEG, WebP, or GIF) within the maximum allowed payload length.
 */
export function validateRasterAvatarDataUrl(
  value?: string | null,
): RasterAvatarValidationResult {
  if (typeof value !== "string" || !RASTER_AVATAR_PREFIX_RE.test(value)) {
    return { ok: false, reason: "invalid_type" };
  }
  if (value.length > MAX_AVATAR_DATA_URL_LENGTH) {
    return { ok: false, reason: "too_large" };
  }
  if (!SAFE_RASTER_AVATAR_RE.test(value)) {
    return { ok: false, reason: "invalid_type" };
  }
  return { ok: true };
}

/**
 * Returns true if the supplied string is a validated base64 raster avatar data URL
 * (PNG, JPEG, WebP, or GIF) within the 5 MB limit.
 */
export function isSafeRasterAvatarDataUrl(value?: string | null): boolean {
  return validateRasterAvatarDataUrl(value).ok;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isSafeAvatarSrc(avatarUrl?: string | null): avatarUrl is string {
  return Boolean(
    avatarUrl &&
      (isSafeRasterAvatarDataUrl(avatarUrl) ||
        avatarUrl.startsWith("blob:") ||
        avatarUrl.startsWith("/api/store?media=")),
  );
}

const BLOB_REF_AVATAR_RE = /^offerhunt-blob:\/\/[a-f0-9]+$/i;

function isBlobRefAvatar(avatarUrl?: string | null): boolean {
  return typeof avatarUrl === "string" && BLOB_REF_AVATAR_RE.test(avatarUrl);
}

/**
 * Returns true if the supplied avatar URL is a valid image source, externalized blob reference, or placeholder token.
 */
export function hasAvatarSource(avatarUrl?: string | null): boolean {
  return avatarUrl === AVATAR_PLACEHOLDER || isBlobRefAvatar(avatarUrl) || isSafeAvatarSrc(avatarUrl);
}

/**
 * Replaces the deterministic avatar placeholder token in resume/offer HTML
 * with a live `blob:` URL, an authenticated `/api/store?media=` URL (for iframe previews),
 * or a validated inline raster `data:image/` URL (for standalone HTML downloads and server-side Playwright rendering).
 * When no valid avatar URL is available, removes the placeholder `<img>` element cleanly.
 */
export function hydrateAvatarHtml(html: string, avatarUrl?: string | null): string {
  if (!html || !html.includes(AVATAR_PLACEHOLDER)) return html;
  if (isSafeAvatarSrc(avatarUrl)) {
    const safeUrl = escapeHtmlAttr(avatarUrl);
    return html.replaceAll(AVATAR_PLACEHOLDER, safeUrl);
  }
  return html.replace(PLACEHOLDER_IMG_TAG_RE, "").replaceAll(AVATAR_PLACEHOLDER, "");
}

/**
 * Strips any legacy verbatim `data:image/...` avatar strings inside `<img>` tags
 * back to `{{OFFERHUNT_AVATAR}}` during workspace normalization.
 */
export function stripInlinedAvatarHtml(html: string): string {
  if (!html || !html.includes("data:image/")) return html;
  return html.replace(INLINED_IMG_AVATAR_RE, `$1$2${AVATAR_PLACEHOLDER}$2$3`);
}

/**
 * Resolves a material's `dataUrl`, expanding `{{OFFERHUNT_AVATAR}}` back to
 * `profileAvatarUrl` when the material's image bytes were deduplicated against the profile avatar.
 */
export function resolveMaterialImageUrl(
  dataUrl?: string | null,
  profileAvatarUrl?: string | null,
): string | undefined {
  if (!dataUrl) return undefined;
  if (dataUrl === AVATAR_PLACEHOLDER) {
    return profileAvatarUrl || undefined;
  }
  return dataUrl;
}
