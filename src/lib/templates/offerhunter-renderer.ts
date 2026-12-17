import type { EmployerAestheticDNA, ResumeHeaderProposal, TailoredProject } from "@/lib/types";

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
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
  const ink = readableInk(dna?.inkColor ?? "#192431", paper);
  const title = readableInk(design?.headingColor ?? accent, "#ffffff");
  const link = readableInk(accent, paper);
  const gap = design?.density === "compact" ? 9 : design?.density === "airy" ? 18 : 13;
  const rule =
    design?.divider === "bold"
      ? `3px solid ${accent}`
      : design?.divider === "none"
        ? "none"
        : `1px solid ${title}30`;
  const radius = design?.radius ?? 0;
  const columns = design?.structure === "columns";
  const panels = design?.structure === "panels";
  const headingFont =
    dna?.fontStyle === "serif"
      ? 'Georgia,"Songti SC","Noto Serif SC",serif'
      : dna?.fontStyle === "mono-editorial"
        ? 'Consolas,"JetBrains Mono",monospace'
        : '"Segoe UI","PingFang SC",system-ui,sans-serif';
  const family =
    dna?.fontDetected && /^[\p{L}\d _-]{1,60}$/u.test(dna.fontDetected) ? `"${dna.fontDetected}",` : "";
  return `
    @page { size:A4; margin:11mm }
    * { box-sizing:border-box }
    body { max-width:210mm; margin:0 auto; padding:11mm; color:#20242b; background:white; overflow-wrap:anywhere; font:10pt/${gap < 10 ? 1.38 : 1.5} "Segoe UI","PingFang SC","Noto Sans SC",system-ui,sans-serif; print-color-adjust:exact; -webkit-print-color-adjust:exact }
    header { color:${ink}; background:${paper}; text-align:${design?.alignment ?? "left"}; padding:${paper.toLowerCase() === "#ffffff" ? `0 0 ${gap}px` : `${gap + 5}px ${gap + 9}px`}; border-radius:${radius}px; border-bottom:${rule}; display:flex; align-items:flex-start; justify-content:space-between; gap:18px }
    header .header-main { flex:1; min-width:0 }
    header .header-avatar { width:72px; height:88px; object-fit:cover; border-radius:${Math.min(12, Math.max(6, radius))}px; border:1px solid ${title}26; flex-shrink:0 }
    h1,h2,h4,.project-title { font-family:${family}${headingFont}; font-weight:${design?.headingWeight ?? 650}; margin:0; line-height:1.25 }
    h1 { font-size:${(design?.titleScale ?? 2) * 10}pt; letter-spacing:-.02em; margin-bottom:7px }
    header p { margin:4px 0 }
    header a, .profile { color:${link}; text-underline-offset:3px }
    .highlight { font-weight:600 }
    .section-title { color:${title}; margin:${gap + 4}px 0 ${gap}px; font-size:13pt; text-align:${design?.alignment ?? "left"} }
    .resume-project { margin:0 0 ${gap}px; ${panels ? `border:1px solid ${secondary}44; border-radius:${radius}px; padding:${gap}px; background:${secondary}06;` : `border-top:${rule}; padding-top:${Math.round(gap * 0.65)}px;`} }
    .proj-head { display:flex; align-items:baseline; flex-wrap:wrap; justify-content:space-between; gap:4px 10px; margin-bottom:6px }
    .project-title { font-size:11.5pt; color:${title} }
    .employer { font-size:9pt; color:#464d56 }
    .star { margin:0; padding:0; list-style:none }
    .star>li { margin:3px 0 }
    .star-action { padding-inline-start:1.3em; margin:2px 0; list-style:disc }
    .star-action li::marker { color:${accent} }
    .result-row strong { color:${readableInk(secondary, "#ffffff")} }
    ${columns ? `@media (min-width:580px), print { .resume-project { display:grid; grid-template-columns:26% 1fr; gap:18px } .proj-head { display:block } .employer { display:block; margin-top:6px } }` : ""}
    @media screen and (max-width:580px) { body { padding:16px } }
    @media print { body { max-width:none; margin:0; padding:0 } h1,h2,h3,h4,.proj-head { break-after:avoid } li,.resume-project { break-inside:avoid } }
  `;
}

export function restyleResumeHtml(html: string, dna: EmployerAestheticDNA) {
  return html.replace(/<style>[\s\S]*?<\/style>/i, () => `<style>${resumeStyles(dna)}</style>`);
}

export function renderOfferHunterHtml(input: RenderResumeInput): string {
  const linksHtml = input.header.links
    .map((l) => `<a href="${escHtml(l.url)}" target="_blank" rel="noreferrer">${escHtml(l.label)}</a>`)
    .join(" ｜ ");

  const projectsHtml = input.projects
    .map(
      (p) => `
      <article class="resume-project">
        <div class="proj-head">
          <h4 class="project-title">${escHtml(p.title)}</h4>
          <span class="employer">${escHtml(p.contextLine)}</span>
        </div>
        <ul class="star">
          ${p.situation ? `<li>${escHtml(p.situation)}</li>` : ""}
          ${p.task ? `<li class="responsibility">${escHtml(p.task)}</li>` : ""}
          ${p.action.length ? `<li><ul class="star-action">
              ${p.action.map((a) => `<li>${escHtml(a)}</li>`).join("\n              ")}
            </ul></li>` : ""}
          ${p.result ? `<li class="result-row"><strong>结果</strong> · ${escHtml(p.result)}</li>` : ""}
        </ul>
      </article>`,
    )
    .join("\n");

  const avatarHtml =
    input.header.avatarUrl && input.header.avatarUrl.startsWith("data:image/")
      ? `<img class="header-avatar" src="${escHtml(input.header.avatarUrl)}" alt="${escHtml(input.header.name)}" />`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escHtml(input.header.name)} - ${escHtml(input.header.targetRole)}</title>
  <style>${resumeStyles(input.aesthetic)}</style>
</head>
<body>
  <header>
    <div class="header-main">
      <h1>${escHtml(input.header.name)}</h1>
      <p class="highlight">${escHtml(input.header.highlight)}</p>
      <p>${input.header.contact ? `${escHtml(input.header.contact)} ｜ ` : ""}<span class="profile">${escHtml(input.header.targetRole)}</span></p>
      ${linksHtml ? `<p class="open-source">${linksHtml}</p>` : ""}
      <p class="intro">${escHtml(input.header.oneLineIntro)}</p>
      ${input.header.education ? `<p>${escHtml(input.header.education)}</p>` : ""}
    </div>
    ${avatarHtml}
  </header>
  <main>
    <section>
      <h2 class="section-title">${escHtml(input.sectionTitle || "项目与经历")}</h2>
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
      return `### ${p.contextLine}\n**${p.title}**\n- **背景**：${p.situation}\n- **我的职责**：${p.task}\n- **行动**：\n${actions}\n- **结果**：${p.result}`;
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
