/**
 * Fast, SSRF-safe public work & GitHub evidence inspector for the Mentor Agent.
 * Allows the agent to actively read candidate repos, PRs, commits, and public portfolio pages
 * instead of repeatedly asking the user for facts already available online.
 */

import { SafeUrlError, safeFetch, validateSafeUrl } from "@/lib/security/safe-fetch";

const GH_HEADERS: Record<string, string> = {
  Accept: "application/vnd.github+json",
  "User-Agent": "OfferHunt-Mentor-Inspector/1.0",
};

async function fetchJson<T>(url: string, timeoutMs = 6500, signal?: AbortSignal): Promise<T | null> {
  if (signal?.aborted) return null;
  try {
    const res = await safeFetch(url, {
      allowedProtocols: ["https:"],
      headers: GH_HEADERS,
      timeoutMs,
      maxRedirects: 3,
      maxBytes: 1_048_576,
      signal,
    });
    if (!res.ok) {
      await res.cancel();
      return null;
    }
    return await res.json<T>();
  } catch {
    return null;
  }
}

async function inspectGithubPrsByAuthor(
  author: string,
  keyword?: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return "";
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
  }>(`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=updated&per_page=6`, 6500, signal);

  if (signal?.aborted) return "";
  if (!data?.items?.length) {
    return `未在 GitHub 公开 PR 中检索到 author:${cleanAuthor}${kw ? ` 关键词「${kw}」` : ""} 的记录。`;
  }

  const lines: string[] = [
    `GitHub PR 检索结果（author:${cleanAuthor}${kw ? `, keyword:${kw}` : ""}，共 ${data.total_count ?? data.items.length} 条）：`,
  ];

  // Enrich top 2 PRs with modified file paths so the agent knows exact modules touched
  const topItems = data.items.slice(0, 5);
  const fileLists = signal?.aborted
    ? []
    : await Promise.all(
        topItems.slice(0, 2).map(async (item) => {
          if (signal?.aborted) return [];
          const repoMatch = item.repository_url?.match(/\/repos\/([^/]+\/[^/]+)$/);
          if (!repoMatch) return [];
          const files = await fetchJson<Array<{ filename: string; additions?: number; deletions?: number }>>(
            `https://api.github.com/repos/${repoMatch[1]}/pulls/${item.number}/files?per_page=10`,
            5000,
            signal,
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

async function inspectGithubUrl(parsed: URL, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return "";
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
      }>(`https://api.github.com/repos/${owner}/${repo}/pulls/${num}`, 6500, signal),
      fetchJson<Array<{ filename: string; additions?: number; deletions?: number }>>(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${num}/files?per_page=12`,
        6500,
        signal,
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
      }>(`https://api.github.com/repos/${owner}/${repo}`, 6500, signal),
      fetchJson<{ content?: string; encoding?: string }>(
        `https://api.github.com/repos/${owner}/${repo}/readme`,
        6500,
        signal,
      ),
      fetchJson<Array<{ commit?: { message?: string; author?: { date?: string } } }>>(
        `https://api.github.com/repos/${owner}/${repo}/commits?per_page=5`,
        6500,
        signal,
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
      6500,
      signal,
    ),
    fetchJson<Array<{ name: string; description?: string; language?: string; stargazers_count?: number; fork?: boolean }>>(
      `https://api.github.com/users/${username}/repos?sort=updated&per_page=6`,
      6500,
      signal,
    ),
    inspectGithubPrsByAuthor(username, undefined, signal),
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

async function inspectGenericWebPage(url: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return "";
  // Always validate the target URL before contacting any third-party reader or opening a socket
  let validatedUrl: string;
  try {
    const validated = await validateSafeUrl(url, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: false,
    });
    validatedUrl = validated.url.href;
  } catch (err) {
    if (err instanceof SafeUrlError) return err.message;
    return "出于安全限制，不允许访问该网址。";
  }

  if (signal?.aborted) return `读取网页 ${validatedUrl} 超时或失败。`;

  // Prefer Jina Reader for clean Markdown extraction; fallback to direct HTML strip
  try {
    const jinaRes = await safeFetch(`https://r.jina.ai/${validatedUrl}`, {
      allowedProtocols: ["https:"],
      headers: { Accept: "text/plain", "User-Agent": "OfferHunt-Mentor-Inspector/1.0" },
      timeoutMs: 7000,
      maxRedirects: 3,
      maxBytes: 512_000,
      truncateBody: true,
      signal,
    });
    if (jinaRes.ok) {
      const text = (await jinaRes.text()).trim();
      if (text.length > 80) {
        return `网页内容摘录（${validatedUrl}）：\n${text.slice(0, 2800)}`;
      }
    } else {
      await jinaRes.cancel();
    }
  } catch {
    // fallback below
  }

  if (signal?.aborted) {
    return `读取网页 ${validatedUrl} 超时或失败。`;
  }

  try {
    const res = await safeFetch(validatedUrl, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: false,
      headers: { "User-Agent": "OfferHunt-Mentor-Inspector/1.0" },
      timeoutMs: 6000,
      maxRedirects: 3,
      maxBytes: 512_000,
      truncateBody: true,
      signal,
    });
    if (!res.ok) {
      await res.cancel();
      return `无法读取网页（HTTP ${res.status}）。`;
    }
    const html = await res.text();
    const stripped = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return stripped
      ? `网页文本摘录（${res.url || validatedUrl}）：\n${stripped.slice(0, 2400)}`
      : `网页 ${validatedUrl} 未提取到可读正文。`;
  } catch (err) {
    if (err instanceof SafeUrlError && err.code !== "NETWORK_ERROR" && err.code !== "TIMEOUT") {
      return err.message;
    }
    return `读取网页 ${validatedUrl} 超时或失败。`;
  }
}

export async function inspectPublicWork(params: {
  url?: string;
  githubAuthor?: string;
  repoKeyword?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const signal = params.signal;
  if (signal?.aborted) return "";

  if (params.githubAuthor?.trim()) {
    return inspectGithubPrsByAuthor(params.githubAuthor, params.repoKeyword, signal);
  }

  const rawUrl = (params.url ?? "").trim();
  if (!rawUrl || !URL.canParse(rawUrl)) {
    return "请提供有效的公开 HTTPS 链接，或提供 githubAuthor 查询开源 PR。";
  }

  let validated;
  try {
    validated = await validateSafeUrl(rawUrl, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: false,
    });
  } catch (err) {
    if (err instanceof SafeUrlError) return err.message;
    return "出于安全限制，不允许访问内网或本机地址。";
  }

  if (signal?.aborted) return "";

  const parsed = validated.url;
  if (parsed.hostname === "github.com" || parsed.hostname === "www.github.com") {
    return inspectGithubUrl(parsed, signal);
  }

  return inspectGenericWebPage(parsed.href, signal);
}
