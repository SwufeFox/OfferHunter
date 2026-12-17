/**
 * Fast, SSRF-safe public work & GitHub evidence inspector for the Mentor Agent.
 * Allows the agent to actively read candidate repos, PRs, commits, and public portfolio pages
 * instead of repeatedly asking the user for facts already available online.
 */

const GH_HEADERS: Record<string, string> = {
  Accept: "application/vnd.github+json",
  "User-Agent": "OfferHunt-Mentor-Inspector/1.0",
};

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === "localhost" ||
    h.endsWith(".local") ||
    h === "0.0.0.0" ||
    h.startsWith("127.") ||
    h.startsWith("10.") ||
    h.startsWith("192.168.") ||
    h.startsWith("169.254.") ||
    h === "::1"
  ) {
    return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

async function fetchJson<T>(url: string, timeoutMs = 6500): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: GH_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function inspectGithubPrsByAuthor(author: string, keyword?: string): Promise<string> {
  const cleanAuthor = author.trim().replace(/^@/, "");
  if (!/^[a-zA-Z0-9-]{1,39}$/.test(cleanAuthor)) {
    return "无效的 GitHub 用户名。";
  }
  const kw = (keyword ?? "").trim().slice(0, 60);
  const q = kw
    ? `is:pr author:${cleanAuthor} ${kw}`
    : `is:pr author:${cleanAuthor}`;

  const data = await fetchJson<{
    total_count?: number;
    items?: Array<{
      number: number;
      title: string;
      state: string;
      html_url: string;
      repository_url?: string;
      pull_request?: { merged_at?: string | null };
      body?: string | null;
      created_at?: string;
    }>;
  }>(`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=updated&per_page=6`);

  if (!data?.items?.length) {
    return `未在 GitHub 公开 PR 中检索到 author:${cleanAuthor}${kw ? ` 关键词「${kw}」` : ""} 的记录。`;
  }

  const lines: string[] = [
    `GitHub PR 检索结果（author:${cleanAuthor}${kw ? `, keyword:${kw}` : ""}，共 ${data.total_count ?? data.items.length} 条）：`,
  ];

  // Enrich top 2 PRs with modified file paths so the agent knows exact modules touched
  const topItems = data.items.slice(0, 5);
  const fileLists = await Promise.all(
    topItems.slice(0, 2).map(async (item) => {
      const repoMatch = item.repository_url?.match(/\/repos\/([^/]+\/[^/]+)$/);
      if (!repoMatch) return [];
      const files = await fetchJson<Array<{ filename: string; additions?: number; deletions?: number }>>(
        `https://api.github.com/repos/${repoMatch[1]}/pulls/${item.number}/files?per_page=10`,
        5000,
      );
      return (files ?? []).map((f) => `${f.filename}(+${f.additions ?? 0}/-${f.deletions ?? 0})`);
    }),
  );

  topItems.forEach((item, idx) => {
    const repo = item.repository_url?.replace(/^https:\/\/api\.github\.com\/repos\//, "") ?? "";
    const status = item.pull_request?.merged_at ? "MERGED" : item.state.toUpperCase();
    const bodySnippet = (item.body ?? "")
      .replace(/\r?\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 280);
    const touchedFiles = idx < 2 && fileLists[idx]?.length ? `\n  改动文件：${fileLists[idx]!.join(", ")}` : "";
    lines.push(
      `- [${status}] ${repo}#${item.number}: ${item.title}\n  URL: ${item.html_url}${touchedFiles}${bodySnippet ? `\n  PR 说明：${bodySnippet}` : ""}`,
    );
  });

  return lines.join("\n");
}

async function inspectGithubUrl(parsed: URL): Promise<string> {
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (parts.length === 0) return "未提供具体的 GitHub 用户名或仓库路径。";

  // Case 1: Specific PR URL -> github.com/owner/repo/pull/123
  if (parts.length >= 4 && parts[2] === "pull" && /^\d+$/.test(parts[3]!)) {
    const [owner, repo, , num] = parts;
    const [pr, files] = await Promise.all([
      fetchJson<{
        title?: string;
        state?: string;
        merged?: boolean;
        body?: string;
        user?: { login?: string };
        additions?: number;
        deletions?: number;
        changed_files?: number;
      }>(`https://api.github.com/repos/${owner}/${repo}/pulls/${num}`),
      fetchJson<Array<{ filename: string; additions?: number; deletions?: number }>>(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${num}/files?per_page=12`,
      ),
    ]);
    if (!pr) return `无法读取 PR ${owner}/${repo}#${num}。`;
    const fileSummary = (files ?? [])
      .map((f) => `${f.filename}(+${f.additions ?? 0}/-${f.deletions ?? 0})`)
      .join(", ");
    return [
      `GitHub PR ${owner}/${repo}#${num}`,
      `标题：${pr.title ?? ""}`,
      `状态：${pr.merged ? "MERGED" : pr.state ?? ""} ｜ 作者：${pr.user?.login ?? ""} ｜ 改动：${pr.changed_files ?? 0} 文件 (+${pr.additions ?? 0}/-${pr.deletions ?? 0})`,
      fileSummary ? `涉及模块/文件：${fileSummary}` : "",
      pr.body ? `说明：${pr.body.replace(/\s+/g, " ").trim().slice(0, 800)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  // Case 2: Repository URL -> github.com/owner/repo
  if (parts.length >= 2) {
    const [owner, repo] = parts;
    const [meta, readmeObj, commits] = await Promise.all([
      fetchJson<{
        full_name?: string;
        description?: string;
        language?: string;
        stargazers_count?: number;
        topics?: string[];
      }>(`https://api.github.com/repos/${owner}/${repo}`),
      fetchJson<{ content?: string; encoding?: string }>(
        `https://api.github.com/repos/${owner}/${repo}/readme`,
      ),
      fetchJson<Array<{ commit?: { message?: string; author?: { date?: string } } }>>(
        `https://api.github.com/repos/${owner}/${repo}/commits?per_page=5`,
      ),
    ]);
    if (!meta) return `无法读取 GitHub 仓库 ${owner}/${repo}（可能为私有仓库或不存在）。`;
    let readmeText = "";
    if (readmeObj?.content && readmeObj.encoding === "base64") {
      try {
        readmeText = Buffer.from(readmeObj.content, "base64")
          .toString("utf-8")
          .replace(/\r?\n{3,}/g, "\n\n")
          .trim()
          .slice(0, 2200);
      } catch {
        readmeText = "";
      }
    }
    const commitLines = (commits ?? [])
      .map((c) => `- ${(c.commit?.message ?? "").split("\n")[0]?.slice(0, 100)}`)
      .filter(Boolean)
      .join("\n");

    return [
      `GitHub 仓库：${meta.full_name ?? `${owner}/${repo}`}`,
      `简介：${meta.description || "无"} ｜ 主语言：${meta.language || "未知"} ｜ Stars: ${meta.stargazers_count ?? 0}`,
      meta.topics?.length ? `标签：${meta.topics.join(", ")}` : "",
      commitLines ? `最近提交：\n${commitLines}` : "",
      readmeText ? `README 摘录：\n${readmeText}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  // Case 3: User profile URL -> github.com/username
  const username = parts[0]!;
  const [user, repos, prSummary] = await Promise.all([
    fetchJson<{ login?: string; name?: string; bio?: string; public_repos?: number }>(
      `https://api.github.com/users/${username}`,
    ),
    fetchJson<Array<{ name: string; description?: string; language?: string; stargazers_count?: number; fork?: boolean }>>(
      `https://api.github.com/users/${username}/repos?sort=updated&per_page=6`,
    ),
    inspectGithubPrsByAuthor(username),
  ]);

  const repoLines = (repos ?? [])
    .filter((r) => !r.fork)
    .slice(0, 5)
    .map((r) => `- ${r.name} (${r.language || "未知"}, ★${r.stargazers_count ?? 0}): ${r.description || "无简介"}`)
    .join("\n");

  return [
    `GitHub 用户：${user?.login ?? username}${user?.name ? ` (${user.name})` : ""}`,
    user?.bio ? `简介：${user.bio}` : "",
    repoLines ? `公开原创仓库：\n${repoLines}` : "",
    prSummary,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function inspectGenericWebPage(url: string): Promise<string> {
  // Prefer Jina Reader for clean Markdown extraction; fallback to direct HTML strip
  try {
    const jinaRes = await fetch(`https://r.jina.ai/${url}`, {
      headers: { Accept: "text/plain", "User-Agent": "OfferHunt-Mentor-Inspector/1.0" },
      signal: AbortSignal.timeout(7000),
    });
    if (jinaRes.ok) {
      const text = (await jinaRes.text()).trim();
      if (text.length > 80) {
        return `网页内容摘录（${url}）：\n${text.slice(0, 2800)}`;
      }
    }
  } catch {
    // fallback below
  }

  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "OfferHunt-Mentor-Inspector/1.0" },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return `无法读取网页（HTTP ${res.status}）。`;
    const html = await res.text();
    const stripped = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return stripped
      ? `网页文本摘录（${url}）：\n${stripped.slice(0, 2400)}`
      : `网页 ${url} 未提取到可读正文。`;
  } catch {
    return `读取网页 ${url} 超时或失败。`;
  }
}

export async function inspectPublicWork(params: {
  url?: string;
  githubAuthor?: string;
  repoKeyword?: string;
}): Promise<string> {
  if (params.githubAuthor?.trim()) {
    return inspectGithubPrsByAuthor(params.githubAuthor, params.repoKeyword);
  }

  const rawUrl = (params.url ?? "").trim();
  if (!rawUrl || !URL.canParse(rawUrl)) {
    return "请提供有效的公开 HTTPS 链接，或提供 githubAuthor 查询开源 PR。";
  }

  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "仅支持 HTTP/HTTPS 公开链接。";
  }
  if (isPrivateHost(parsed.hostname)) {
    return "出于安全限制，不允许访问内网或本机地址。";
  }

  if (parsed.hostname === "github.com" || parsed.hostname === "www.github.com") {
    return inspectGithubUrl(parsed);
  }

  return inspectGenericWebPage(rawUrl);
}
