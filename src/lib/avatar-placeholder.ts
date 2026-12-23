export const AVATAR_PLACEHOLDER = "{{OFFERHUNT_AVATAR}}";

const INLINED_IMG_AVATAR_RE = /(<img\b[^>]*?\bsrc=)(["'])data:image\/[^"']+\2([^>]*>)/gi;
const PLACEHOLDER_IMG_TAG_RE = /<img\b[^>]*\bsrc=(["'])\{\{OFFERHUNT_AVATAR\}\}\1[^>]*\/?>/gi;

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
      (avatarUrl.startsWith("data:image/") ||
        avatarUrl.startsWith("blob:") ||
        avatarUrl.startsWith("/api/store?media=")),
  );
}

/**
 * Returns true if the supplied avatar URL is a valid image source or placeholder token.
 */
export function hasAvatarSource(avatarUrl?: string | null): boolean {
  return avatarUrl === AVATAR_PLACEHOLDER || isSafeAvatarSrc(avatarUrl);
}

/**
 * Replaces the deterministic avatar placeholder token in resume/offer HTML
 * with a live `blob:` URL, an authenticated `/api/store?media=` URL (for iframe previews),
 * or an inline `data:image/` URL (for standalone HTML downloads and server-side Playwright rendering).
 * When no avatar URL is available, removes the placeholder `<img>` element cleanly.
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
