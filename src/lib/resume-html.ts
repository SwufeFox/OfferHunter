import { AVATAR_PLACEHOLDER, hasAvatarSource } from "@/lib/avatar-placeholder";

/**
 * Semantic A4 Resume HTML renderer + safe CSS sanitizer.
 * Decouples verified resume content (Markdown) from AI-generated visual language (CSS),
 * ensuring the AI can freely craft any layout/typography/palette while never altering facts.
 */

export type ResumeDocumentLanguage = "en" | "zh-CN";

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_CHAR_RE = /[A-Za-z]/g;
const URL_RE = /https?:\/\/[^\s)>]+/gi;

/**
 * Determines the primary document language ("en" or "zh-CN") from CJK and Latin
 * character ratios, honoring an explicit override when provided.
 */
export function detectDocumentLanguage(
  text: string,
  override?: ResumeDocumentLanguage,
): ResumeDocumentLanguage {
  if (override === "en" || override === "zh-CN") {
    return override;
  }

  const cleaned = text.replace(URL_RE, " ");
  const cjkCount = (cleaned.match(CJK_CHAR_RE) ?? []).length;
  const latinCount = (cleaned.match(LATIN_CHAR_RE) ?? []).length;

  if (latinCount === 0) {
    return "zh-CN";
  }

  const cjkRatio = cjkCount / (cjkCount + latinCount);
  return cjkCount === 0 || cjkRatio < 0.08 ? "en" : "zh-CN";
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripMetaNoise(text: string): string {
  return text
    .replace(/[（(][^）)]*(?:HTTP\s*\d+|公开可核验|公开可访问|HR\s*可直接查看)[^）)]*[）)]/gi, "")
    .trim();
}

function formatInlineHtml(text: string): string {
  return escapeHtml(stripMetaNoise(text))
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      `<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>`,
    )
    .replace(/\*\*(.+?)\*\*/g, `<strong>$1</strong>`);
}

export function sanitizeResumeCss(raw: string): string {
  let css = raw;
  let prev: string;
  do {
    prev = css;
    css = css
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<\/?style[^>]*>/gi, "")
      .replace(/</g, "")
      .replace(/>/g, " ")
      .replace(/@import\b[^;]*;?/gi, "")
      .replace(/expression\s*\(/gi, "")
      .replace(/javascript\s*:/gi, "")
      .replace(/url\s*\(\s*(?!['"]?\s*data:image\/)[^)]*\)/gi, "none");
  } while (css !== prev);

  return css.trim().slice(0, 14_000);
}

export const DEFAULT_RESUME_CSS = `
@page { size: A4; margin: 13mm 15mm; }
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #1f2329;
  font-family: "PingFang SC", "Noto Sans SC", "Segoe UI", system-ui, -apple-system, sans-serif;
  font-size: 10pt;
  line-height: 1.55;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.resume-sheet {
  max-width: 210mm;
  margin: 0 auto;
  padding: 26px 34px;
}
@media print {
  .resume-sheet { max-width: none; padding: 0; }
}
.resume-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding-bottom: 14px;
  border-bottom: 1.5px solid #0b57d0;
}
.resume-header-main { flex: 1; min-width: 0; }
.resume-name {
  margin: 0 0 6px;
  font-size: 21pt;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: #0f172a;
  line-height: 1.2;
}
.resume-highlight {
  margin: 0 0 8px;
  font-size: 10pt;
  font-weight: 600;
  color: #0b57d0;
}
.resume-meta {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 9.2pt;
  color: #475569;
}
.resume-meta a {
  color: #0b57d0;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.resume-avatar {
  width: 72px;
  height: 90px;
  object-fit: cover;
  border-radius: 8px;
  border: 1px solid #e2e8f0;
  flex-shrink: 0;
}
.resume-body { margin-top: 16px; }
.resume-section { margin-bottom: 14px; }
.section-heading {
  margin: 0 0 10px;
  padding-bottom: 4px;
  font-size: 11.5pt;
  font-weight: 700;
  color: #0b57d0;
  border-bottom: 1px solid #dbe4f0;
  letter-spacing: 0.02em;
}
.exp-item {
  margin-bottom: 13px;
  break-inside: avoid;
}
.exp-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 12px;
  margin-bottom: 5px;
}
.exp-title {
  margin: 0;
  font-size: 10.5pt;
  font-weight: 700;
  color: #0f172a;
}
.exp-context {
  font-size: 9pt;
  color: #475569;
  font-weight: 500;
}
.exp-bullets {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3.5px;
}
.bullet-row {
  position: relative;
  padding-left: 12px;
  font-size: 9.6pt;
  color: #272e3b;
}
.bullet-row::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0.62em;
  width: 4px;
  height: 4px;
  border-radius: 999px;
  background: #0b57d0;
}
.bullet-key {
  color: #0f172a;
  font-weight: 650;
  margin-right: 4px;
}
.bullet-row a {
  color: #0b57d0;
  text-decoration: underline;
}
.resume-para {
  margin: 4px 0;
  font-size: 9.6pt;
  color: #334155;
}
.resume-quote {
  margin: 6px 0;
  padding: 5px 10px;
  border-left: 2px solid #0b57d0;
  background: #f8fafc;
  color: #475569;
  font-size: 9.4pt;
}
@media (max-width: 480px) {
  .resume-sheet {
    padding: 16px 14px;
  }
  .resume-header {
    flex-wrap: wrap;
    gap: 12px;
  }
  .resume-name {
    font-size: 17pt;
    overflow-wrap: anywhere;
  }
  .resume-avatar {
    width: 56px;
    height: 70px;
  }
  .resume-meta,
  .resume-meta a,
  .bullet-row,
  .bullet-row a,
  .resume-para,
  .resume-quote,
  .exp-title,
  .exp-context {
    overflow-wrap: anywhere;
    word-break: break-word;
  }
}
@media print {
  .resume-sheet { max-width: none; padding: 0; }
}
`;

interface ParsedSection {
  heading: string;
  items: Array<{
    context: string;
    title: string;
    bullets: Array<{ key?: string; text: string }>;
    paras: string[];
  }>;
  looseParas: string[];
}

function buildSemanticResumeBody(
  markdown: string,
  avatarUrl?: string,
  lang: ResumeDocumentLanguage = "zh-CN",
): string {
  const lines = markdown.split(/\r?\n/);

  let name = "";
  let highlight = "";
  const metaItems: Array<{ cls: string; html: string }> = [];
  const sections: ParsedSection[] = [];
  let currentSection: ParsedSection | null = null;
  let currentContext = "";
  let currentItem: ParsedSection["items"][number] | null = null;

  const defaultSectionHeading = lang === "en" ? "Experience" : "核心经历";
  const ensureSection = (heading = defaultSectionHeading) => {
    if (!currentSection) {
      currentSection = { heading, items: [], looseParas: [] };
      sections.push(currentSection);
    }
    return currentSection;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("# ") && !line.startsWith("##")) {
      name = line.slice(2).trim();
      continue;
    }

    if (line.startsWith("## ")) {
      currentItem = null;
      currentContext = "";
      currentSection = { heading: line.slice(3).trim(), items: [], looseParas: [] };
      sections.push(currentSection);
      continue;
    }

    if (!currentSection) {
      if (/^(?:-\s+|\*\s+)亮点[:：]/.test(line)) {
        highlight = line.replace(/^(?:-\s+|\*\s+)/, "");
      } else if (/^\*\*个人亮点\*\*\s*[·:：]/.test(line)) {
        highlight = line.replace(/^\*\*个人亮点\*\*\s*[·:：]\s*/, "");
      } else if (/^>\s+/.test(line)) {
        metaItems.push({ cls: "meta-intro", html: formatInlineHtml(line.replace(/^>\s+/, "")) });
      } else if (/^(?:-\s+|\*\s+)联系[:：]/.test(line)) {
        metaItems.push({ cls: "meta-contact", html: formatInlineHtml(line.replace(/^(?:-\s+|\*\s+)/, "")) });
      } else if (/^(?:-\s+|\*\s+)链接[:：]/.test(line)) {
        metaItems.push({ cls: "meta-links", html: formatInlineHtml(line.replace(/^(?:-\s+|\*\s+)/, "")) });
      } else if (/^(?:-\s+|\*\s+)简介[:：]/.test(line)) {
        metaItems.push({ cls: "meta-intro", html: formatInlineHtml(line.replace(/^(?:-\s+|\*\s+)/, "")) });
      } else if (/^(?:-\s+|\*\s+)学历[:：]/.test(line)) {
        metaItems.push({ cls: "meta-edu", html: formatInlineHtml(line.replace(/^(?:-\s+|\*\s+)/, "")) });
      } else if (/^(?:-\s+|\*\s+)/.test(line)) {
        metaItems.push({ cls: "meta-other", html: formatInlineHtml(line.replace(/^(?:-\s+|\*\s+)/, "")) });
      } else {
        metaItems.push({ cls: "meta-other", html: formatInlineHtml(line) });
      }
      continue;
    }

    if (line.startsWith("### ")) {
      currentContext = line.slice(4).trim();
      currentItem = null;
      continue;
    }

    if (line.startsWith("#### ")) {
      const sec = ensureSection();
      currentItem = {
        context: currentContext,
        title: line.slice(5).trim(),
        bullets: [],
        paras: [],
      };
      sec.items.push(currentItem);
      continue;
    }

    // Backwards-compatible support for legacy offerhunter-renderer Markdown (`**Project Title**` after `### context`)
    const boldTitleMatch: RegExpMatchArray | null = !currentItem
      ? line.match(/^\*\*([^*]+)\*\*$/)
      : null;
    if (boldTitleMatch) {
      const sec = ensureSection();
      currentItem = {
        context: currentContext,
        title: boldTitleMatch[1]!.trim(),
        bullets: [],
        paras: [],
      };
      sec.items.push(currentItem);
      continue;
    }

    if (line.startsWith("> ")) {
      const sec = ensureSection();
      const quoteHtml = `<blockquote class="resume-quote">${formatInlineHtml(line.slice(2))}</blockquote>`;
      if (currentItem) currentItem.paras.push(quoteHtml);
      else sec.looseParas.push(quoteHtml);
      continue;
    }

    if (/^(?:-\s+|\*\s+)/.test(line)) {
      const content = line.replace(/^(?:-\s+|\*\s+)/, "");
      const boldMatch = content.match(/^\*\*(.+?)\*\*[:：]?\s*(.*)$/);
      const bullet = boldMatch
        ? { key: boldMatch[1].trim(), text: boldMatch[2].trim() }
        : { text: content };
      if (!currentItem) {
        const sec = ensureSection();
        currentItem = { context: currentContext, title: "", bullets: [], paras: [] };
        sec.items.push(currentItem);
      }
      currentItem.bullets.push(bullet);
      continue;
    }

    const sec = ensureSection();
    const paraHtml = `<p class="resume-para">${formatInlineHtml(line)}</p>`;
    if (currentItem) currentItem.paras.push(paraHtml);
    else sec.looseParas.push(paraHtml);
  }

  const fallbackAvatarAlt = lang === "en" ? "Avatar" : "头像";
  const avatarHtml = hasAvatarSource(avatarUrl)
    ? `<img class="resume-avatar" src="${AVATAR_PLACEHOLDER}" alt="${escapeHtml(name || fallbackAvatarAlt)}" />`
    : "";

  const headerHtml = `
  <header class="resume-header">
    <div class="resume-header-main">
      ${name ? `<h1 class="resume-name">${escapeHtml(name)}</h1>` : ""}
      ${highlight ? `<p class="resume-highlight">${formatInlineHtml(highlight)}</p>` : ""}
      ${
        metaItems.length > 0
          ? `<ul class="resume-meta">${metaItems.map((m) => `<li class="${m.cls}">${m.html}</li>`).join("")}</ul>`
          : ""
      }
    </div>
    ${avatarHtml}
  </header>`;

  const sectionsHtml = sections
    .map((sec) => {
      const itemsHtml = sec.items
        .map((item) => {
          const bulletsHtml =
            item.bullets.length > 0
              ? `<ul class="exp-bullets">${item.bullets
                  .map(
                    (b) =>
                      `<li class="bullet-row"${b.key ? ` data-key="${escapeHtml(b.key)}"` : ""}>${
                        b.key ? `<strong class="bullet-key">${escapeHtml(b.key)}</strong>` : ""
                      }<span class="bullet-text">${formatInlineHtml(b.text)}</span></li>`,
                  )
                  .join("")}</ul>`
              : "";
          return `
          <article class="exp-item">
            ${
              item.title || item.context
                ? `<div class="exp-head">
                    ${item.title ? `<h3 class="exp-title">${escapeHtml(item.title)}</h3>` : ""}
                    ${item.context ? `<span class="exp-context">${escapeHtml(item.context)}</span>` : ""}
                  </div>`
                : ""
            }
            ${bulletsHtml}
            ${item.paras.join("")}
          </article>`;
        })
        .join("");

      return `
      <section class="resume-section">
        <h2 class="section-heading">${escapeHtml(sec.heading)}</h2>
        ${sec.looseParas.join("")}
        ${itemsHtml}
      </section>`;
    })
    .join("");

  return `<div class="resume-sheet">${headerHtml}<main class="resume-body">${sectionsHtml}</main></div>`;
}

export function buildResumeDocumentHtml(
  markdown: string,
  options: {
    title?: string;
    avatarUrl?: string;
    customCss?: string;
    lang?: ResumeDocumentLanguage;
  } = {},
): string {
  const lang = detectDocumentLanguage(markdown, options.lang);
  const fallbackTitle = lang === "en" ? "OfferHunt Tailored Resume" : "OfferHunt 定制简历";
  const safeCustom = options.customCss ? sanitizeResumeCss(options.customCss) : "";
  const css = safeCustom
    ? `${DEFAULT_RESUME_CSS}\n/* --- AI Custom Visual Language --- */\n${safeCustom}`
    : DEFAULT_RESUME_CSS;

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: blob:;" />
  <title>${escapeHtml(options.title || fallbackTitle)}</title>
  <style>${css}</style>
</head>
<body>
${buildSemanticResumeBody(markdown, options.avatarUrl, lang)}
</body>
</html>`;
}
