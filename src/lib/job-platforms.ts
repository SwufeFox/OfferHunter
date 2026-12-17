/**
 * Unified Job Platform Connector & OfferHunter (LofiSu/OfferHunter) delivery helpers.
 * Connects domestic & global hiring platforms via clean deep-search URLs,
 * mailto launchers, ATS-friendly plain-text resume copy, and standardized PDF filenames.
 */

export type JobPlatformId =
  | "boss"
  | "shixiseng"
  | "nowcoder"
  | "maimai"
  | "linkedin"
  | "xiaohongshu";

export interface PlatformLinkItem {
  id: JobPlatformId;
  name: string;
  shortName: string;
  purpose: string;
  url: string;
}

export function buildPlatformSearchLinks(params: {
  query: string;
  company?: string;
}): PlatformLinkItem[] {
  const q = [params.company?.trim(), params.query.trim()].filter(Boolean).join(" ").trim() || "AI 实习";
  const enc = encodeURIComponent(q);
  const compEnc = encodeURIComponent(params.company?.trim() || q);

  return [
    {
      id: "boss",
      name: "BOSS直聘",
      shortName: "BOSS",
      purpose: "直聊业务负责人 / HRBP",
      url: `https://www.zhipin.com/web/geek/job?query=${enc}`,
    },
    {
      id: "shixiseng",
      name: "实习僧",
      shortName: "实习僧",
      purpose: "日常实习 / 校招直通",
      url: `https://www.shixiseng.com/interns?keyword=${enc}`,
    },
    {
      id: "nowcoder",
      name: "牛客",
      shortName: "牛客",
      purpose: "内推码 / 技术面经 / 校招",
      url: `https://www.nowcoder.com/search/all?query=${enc}`,
    },
    {
      id: "maimai",
      name: "脉脉",
      shortName: "脉脉",
      purpose: "找同部门同学求内推",
      url: `https://maimai.cn/web/search_center?type=feed&query=${compEnc}&highlight=true`,
    },
    {
      id: "linkedin",
      name: "LinkedIn",
      shortName: "LinkedIn",
      purpose: "外企 / 出海 / 全球岗位",
      url: `https://www.linkedin.com/jobs/search/?keywords=${enc}`,
    },
    {
      id: "xiaohongshu",
      name: "小红书",
      shortName: "小红书",
      purpose: "团队直招 / 急招内推帖",
      url: `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(`${q} 招聘 内推`)}`,
    },
  ];
}

export function buildMailtoUrl(params: {
  to?: string;
  subject: string;
  body: string;
}): string {
  const to = (params.to ?? "").trim();
  const q = new URLSearchParams();
  if (params.subject.trim()) q.set("subject", params.subject.trim());
  if (params.body.trim()) q.set("body", params.body.trim());
  return `mailto:${encodeURIComponent(to)}?${q.toString().replace(/\+/g, "%20")}`;
}

/**
 * Generates an OfferHunter-recommended standardized PDF filename:
 * `姓名-目标岗位-学校` (clean of illegal filename characters).
 */
export function buildStandardResumeFilename(params: {
  name?: string;
  role?: string;
  company?: string;
  education?: string;
}): string {
  const clean = (s?: string) =>
    (s ?? "")
      .replace(/[\\/:*?"<>|\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const school = clean(params.education).split(/[·|｜,，\s]/)[0] ?? "";
  const parts = [clean(params.name) || "候选人", clean(params.role) || "简历", clean(params.company), school]
    .filter(Boolean)
    .slice(0, 3);
  return parts.join("-");
}

/**
 * Strips Markdown syntax into clean, paste-ready plain text for
 * BOSS直聘 / 实习僧 / 牛客 / 大厂官网 online resume forms.
 */
export function toOnlineFormPlainText(markdown: string): string {
  return markdown
    .replace(/^#{1,4}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1（$2）")
    .replace(/^[-*]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
