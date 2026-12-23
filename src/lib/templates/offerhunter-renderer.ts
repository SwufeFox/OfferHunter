import { AVATAR_PLACEHOLDER, hasAvatarSource } from "@/lib/avatar-placeholder";
import {
  detectDocumentLanguage,
  sanitizeResumeCss,
  type ResumeDocumentLanguage,
} from "@/lib/resume-html";
import type { EmployerAestheticDNA, ResumeHeaderProposal, TailoredProject } from "@/lib/types";

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function toSafeHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function escLatex(s: string): string {
  return s
    .replace(/\\/g, "\\textbackslash{}")
    .replace(/([&%$#_{}])/g, "\\$1")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}");
}

export interface RenderResumeInput {
  header: ResumeHeaderProposal;
  projects: TailoredProject[];
  sectionTitle?: string;
  aesthetic?: EmployerAestheticDNA;
  lang?: ResumeDocumentLanguage;
}

function readableInk(ink: string, paper: string) {
  function luminance(hex: string) {
    const channels = [1, 3, 5]
      .map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }
  const a = luminance(ink),
    b = luminance(paper);
  if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5) return ink;
  return b > 0.179 ? "#000000" : "#ffffff";
}

function resumeStyles(dna?: EmployerAestheticDNA) {
  const design = dna?.website;
  const accent = dna?.primaryColor ?? "#174add";
  const secondary = dna?.secondaryColor ?? "#35516b";
  const paper = dna?.backgroundColor ?? "#ffffff";
  const isDarkHeader =
    paper.toLowerCase() !== "#ffffff" &&
    readableInk("#ffffff", paper) === "#ffffff";
  const ink = readableInk(dna?.inkColor ?? "#192431", paper);
  const title = readableInk(design?.headingColor ?? accent, "#ffffff");
  const link = isDarkHeader ? readableInk(accent, paper) : readableInk(accent, "#ffffff");
  const gap = design?.density === "compact" ? 10 : design?.density === "airy" ? 18 : 13;
  const rule =
    design?.divider === "bold"
      ? `2.5px solid ${accent}`
      : design?.divider === "none"
        ? "none"
        : `1px solid ${title}24`;
  const radius = design?.radius ?? 0;
  const columns = design?.structure === "columns";
  const panels = design?.structure === "panels";
  const headingFont =
    dna?.fontStyle === "serif"
      ? 'Georgia,"Songti SC","Noto Serif SC",serif'
      : dna?.fontStyle === "mono-editorial"
        ? 'Consolas,"JetBrains Mono",monospace'
        : '"Segoe UI","PingFang SC","Noto Sans SC",system-ui,sans-serif';
  const family =
    dna?.fontDetected && /^[\p{L}\d _-]{1,60}$/u.test(dna.fontDetected) ? `"${dna.fontDetected}",` : "";
  return `
    @page { size:A4; margin:11mm }
    * { box-sizing:border-box }
    body { max-width:210mm; margin:0 auto; padding:11mm; color:#1f242c; background:#ffffff; overflow-wrap:anywhere; font:9.8pt/${gap < 11 ? 1.44 : 1.54} "Segoe UI","PingFang SC","Noto Sans SC",system-ui,sans-serif; print-color-adjust:exact; -webkit-print-color-adjust:exact }
    header { position:relative; color:${ink}; background:${paper}; text-align:left; padding:${isDarkHeader ? "24px 28px 22px" : paper.toLowerCase() === "#ffffff" ? `0 0 ${gap + 2}px` : `${gap + 8}px ${gap + 12}px`}; border-radius:${radius}px; border-bottom:${isDarkHeader ? `3px solid ${accent}` : rule}; display:flex; align-items:flex-start; justify-content:space-between; gap:20px; overflow:hidden }
    header .header-main { flex:1; min-width:0; position:relative; z-index:1 }
    header .header-avatar { width:72px; height:88px; object-fit:cover; border-radius:${Math.min(12, Math.max(2, radius))}px; border:1px solid ${isDarkHeader ? "rgba(255,255,255,0.22)" : `${title}26`}; flex-shrink:0; position:relative; z-index:1 }
    h1,h2,h3,h4,.project-title { font-family:${family}${headingFont}; font-weight:${design?.headingWeight ?? 700}; margin:0; line-height:1.22 }
    h1 { font-size:${Math.min(28, Math.max(19, (design?.titleScale ?? 2.1) * 10))}pt; letter-spacing:-0.025em; margin-bottom:8px }
    header p { margin:4px 0; font-size:9.3pt; line-height:1.48 }
    header .highlight { font-weight:600; font-size:9.8pt; opacity:${isDarkHeader ? "0.95" : "1"}; margin-bottom:7px }
    header .contact-line { opacity:${isDarkHeader ? "0.86" : "0.88"} }
    header .open-source { display:flex; flex-wrap:wrap; gap:6px 12px; margin:7px 0 6px }
    header .open-source a { color:${link}; text-decoration:none; border-bottom:1px solid ${link}55; padding-bottom:1px; font-weight:500 }
    header .profile { color:${link}; font-weight:600 }
    header .intro { opacity:${isDarkHeader ? "0.82" : "0.85"}; margin-top:6px }
    header .education-line { opacity:${isDarkHeader ? "0.75" : "0.78"}; font-size:8.9pt; margin-top:5px }
    .section-title { color:${title}; margin:${gap + 8}px 0 ${gap}px; font-size:12pt; letter-spacing:0.04em; text-transform:uppercase; display:flex; align-items:center; gap:8px }
    .section-title::before { content:""; display:inline-block; width:4px; height:14px; background:${accent}; border-radius:${Math.min(2, radius)}px; flex-shrink:0 }
    .resume-project { margin:0 0 ${gap + 2}px; ${panels ? `border:1px solid ${secondary}33; border-radius:${radius}px; padding:${gap + 1}px; background:${secondary}05;` : `border-top:${rule}; padding-top:${Math.round(gap * 0.75)}px;`} }
    .proj-head { display:flex; align-items:baseline; flex-wrap:wrap; justify-content:space-between; gap:4px 12px; margin-bottom:6px }
    .project-title { font-size:11pt; color:${title} }
    .employer { font-size:8.8pt; color:#525b66 }
    .star { margin:0; padding:0; list-style:none }
    .star>li { margin:3.5px 0 }
    .star-action { padding-inline-start:1.25em; margin:3px 0; list-style:disc }
    .star-action li::marker { color:${accent} }
    .result-row strong { color:${readableInk(secondary, "#ffffff")} }
    ${columns ? `@media (min-width:580px), print { .resume-project { display:grid; grid-template-columns:27% 1fr; gap:18px } .proj-head { display:block } .employer { display:block; margin-top:5px } }` : ""}
    @media screen and (max-width:580px) { body { padding:16px } }
    @media print { body { max-width:none; margin:0; padding:0 } h1,h2,h3,h4,.proj-head { break-after:avoid } li,.resume-project { break-inside:avoid } }
  `;
}

export function restyleResumeHtml(html: string, dna: EmployerAestheticDNA) {
  return html.replace(/<style>[\s\S]*?<\/style>/i, () => `<style>${resumeStyles(dna)}</style>`);
}

export function applyCustomCssToOfferHtml(html: string, customCss: string): string {
  const safe = sanitizeResumeCss(customCss);
  if (!safe) return html;
  if (/<style>[\s\S]*?<\/style>/i.test(html)) {
    return html.replace(/<style>[\s\S]*?<\/style>/i, () => `<style>\n${safe}\n</style>`);
  }
  return html.replace(/<\/head>/i, () => `<style>\n${safe}\n</style>\n</head>`);
}

export function renderOfferHunterHtml(input: RenderResumeInput): string {
  const sampleText = [
    input.header.name,
    input.header.targetRole,
    input.header.highlight,
    input.header.oneLineIntro,
    input.header.education,
    input.sectionTitle,
    ...input.projects.flatMap((p) => [
      p.title,
      p.contextLine,
      p.situation,
      p.task,
      ...p.action,
      p.result,
    ]),
  ]
    .filter(Boolean)
    .join(" ");
  const lang = detectDocumentLanguage(sampleText, input.lang);
  const isEnglish = lang === "en";

  const linksHtml = input.header.links
    .map((l) => {
      const safeUrl = toSafeHttpUrl(l.url);
      if (!safeUrl) {
        return l.label ? `<span>${escHtml(l.label)}</span>` : "";
      }
      return `<a href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(l.label)}</a>`;
    })
    .filter(Boolean)
    .join(" ｜ ");

  const resultLabel = isEnglish ? "Result" : "结果";
  const defaultSectionTitle = isEnglish ? "Experience & Projects" : "项目与经历";

  const projectsHtml = input.projects
    .map(
      (p) => `
      <article class="resume-project">
        <div class="proj-head">
          <h3 class="project-title">${escHtml(p.title)}</h3>
          <span class="employer">${escHtml(p.contextLine)}</span>
        </div>
        <ul class="star">
          ${p.situation ? `<li>${escHtml(p.situation)}</li>` : ""}
          ${p.task ? `<li class="responsibility">${escHtml(p.task)}</li>` : ""}
          ${p.action.length ? `<li><ul class="star-action">
              ${p.action.map((a) => `<li>${escHtml(a)}</li>`).join("\n              ")}
            </ul></li>` : ""}
          ${p.result ? `<li class="result-row"><strong>${resultLabel}</strong> · ${escHtml(p.result)}</li>` : ""}
        </ul>
      </article>`,
    )
    .join("\n");

  const avatarHtml = hasAvatarSource(input.header.avatarUrl)
    ? `<img class="header-avatar" src="${AVATAR_PLACEHOLDER}" alt="${escHtml(input.header.name || (isEnglish ? "Avatar" : "头像"))}" />`
    : "";

  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: blob:;">
  <title>${escHtml(input.header.name)} - ${escHtml(input.header.targetRole)}</title>
  <style>${resumeStyles(input.aesthetic)}</style>
</head>
<body>
  <header>
    <div class="header-main">
      <h1>${escHtml(input.header.name)}</h1>
      <p class="highlight">${escHtml(input.header.highlight)}</p>
      <p class="contact-line">${input.header.contact ? `${escHtml(input.header.contact)} ｜ ` : ""}<span class="profile">${escHtml(input.header.targetRole)}</span></p>
      ${linksHtml ? `<p class="open-source">${linksHtml}</p>` : ""}
      <p class="intro">${escHtml(input.header.oneLineIntro)}</p>
      ${input.header.education ? `<p class="education-line">${escHtml(input.header.education)}</p>` : ""}
    </div>
    ${avatarHtml}
  </header>
  <main>
    <section>
      <h2 class="section-title">${escHtml(
        isEnglish && (!input.sectionTitle || input.sectionTitle === "核心经历" || input.sectionTitle === "项目与经历")
          ? defaultSectionTitle
          : input.sectionTitle || defaultSectionTitle,
      )}</h2>
      ${projectsHtml}
    </section>
  </main>
</body>
</html>`;
}

export function renderOfferHunterMarkdown(input: RenderResumeInput): string {
  const linksMd = input.header.links.map((l) => `[${l.label}](${l.url})`).join(" ｜ ");
  const projectsMd = input.projects
    .map((p) => {
      const actions = p.action.map((a) => `  - ${a}`).join("\n");
      return `### ${p.contextLine}\n#### ${p.title}\n- **背景**：${p.situation}\n- **我的职责**：${p.task}\n- **行动**：\n${actions}\n- **结果**：${p.result}`;
    })
    .join("\n\n");

  return [
    `# ${input.header.name}`,
    `**个人亮点** · ${input.header.highlight}`,
    `${input.header.contact} ｜ **${input.header.targetRole}**`,
    linksMd,
    `> ${input.header.oneLineIntro}`,
    input.header.education,
    "",
    `## ${input.sectionTitle || "核心经历与项目"}`,
    "",
    projectsMd,
  ]
    .filter(Boolean)
    .join("\n");
}

export function renderOfferHunterLatex(input: RenderResumeInput): string {
  const projectsTex = input.projects
    .map(
      (p) => `\\subsection*{${escLatex(p.contextLine)}}
\\textbf{${escLatex(p.title)}}
\\begin{itemize}[leftmargin=1.4em, itemsep=2pt, topsep=3pt]
  \\item \\textbf{背景} · ${escLatex(p.situation)}
  \\item \\textbf{我的职责} · ${escLatex(p.task)}
  \\item \\textbf{行动} · ${escLatex(p.action.join("；"))}
  \\item \\textbf{结果} · ${escLatex(p.result)}
\\end{itemize}`,
    )
    .join("\n\n");

  return `% Compile with XeLaTeX (OfferHunter Single-Column Editorial Template)
\\documentclass[10.5pt,a4paper]{ctexart}
\\usepackage[margin=12mm]{geometry}
\\usepackage{enumitem}
\\usepackage[hidelinks]{hyperref}
\\pagestyle{empty}

\\begin{document}
{\\LARGE\\bfseries ${escLatex(input.header.name)}} \\\\[4pt]
\\textbf{个人亮点} · ${escLatex(input.header.highlight)} \\\\
${escLatex(input.header.contact)} $|$ \\textbf{${escLatex(input.header.targetRole)}} \\\\
${escLatex(input.header.oneLineIntro)} \\\\
${escLatex(input.header.education)}

\\section*{${escLatex(input.sectionTitle || "核心经历与项目")}}
${projectsTex}
\\end{document}`;
}
