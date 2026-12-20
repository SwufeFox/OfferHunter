import type { OfferHuntDatabase } from "@/lib/storage/db";
import type { CompanyScale, RawWebOffer } from "./web-tools";

export interface ChatGptPickedOffer {
  raw: RawWebOffer;
  matchScore: number;
  gap: string;
}

interface DsSearchItem {
  rerank_score?: number;
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
}

interface RawSearchHit {
  url: string;
  title: string;
  snippet: string;
  query: string;
  rerankScore: number;
}

interface ExtractedPick {
  url: string;
  title: string;
  snippet: string;
  company: string;
  role: string;
  location: string;
  salary?: string;
  summary: string;
  gap: string;
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/#\d+$/, "").replace(/\/+$/, "");
}

function detectSourceLabel(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
    if (host.includes("zhipin.com")) return "BOSS直聘";
    if (host.includes("bytedance.com")) return "字节跳动招聘";
    if (host.includes("tencent.com")) return "腾讯招聘";
    if (host.includes("xiaohongshu.com")) return "小红书招聘";
    if (host.includes("nowcoder.com")) return "牛客招聘";
    if (host.includes("shixiseng.com")) return "实习僧";
    if (host.includes("greenhouse.io")) return "Greenhouse";
    if (host.includes("ashbyhq.com")) return "Ashby";
    if (host.includes("lever.co")) return "Lever";
    if (host.includes("linkedin.com")) return "LinkedIn";
    if (host.includes("wellfound.com")) return "Wellfound";
    return host;
  } catch {
    return "Web Search";
  }
}

async function callLlmJson<T>(params: {
  apiKey: string;
  baseUrl: string;
  model: string;
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 9000);
  try {
    const res = await fetch(`${params.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        model: params.model,
        temperature: 0.1,
        max_tokens: params.maxTokens ?? 600,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: params.prompt }],
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = (json.choices?.[0]?.message?.content ?? "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim();
    const s = content.indexOf("{");
    const e = content.lastIndexOf("}");
    if (s < 0 || e <= s) return null;
    return JSON.parse(content.slice(s, e + 1)) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function planSearchQueries(params: {
  searchQuery: string;
  companyScale: CompanyScale;
  db: OfferHuntDatabase;
  targetCompanies: string[];
  excludeCompanies: string[];
  apiKey: string;
  baseUrl: string;
  model: string;
}): Promise<string[]> {
  const { searchQuery, companyScale, db, targetCompanies, excludeCompanies, apiKey, baseUrl, model } = params;
  const scaleHint =
    companyScale === "startup"
      ? "偏向初创/小而美/独立团队"
      : companyScale === "bigtech"
        ? "偏向大厂/独角兽官方校招或社招"
        : "不限公司体量，优先真实可直投的在招岗位";

  const prompt = [
    "你是求职搜索引擎的查询规划器。请模仿 ChatGPT Search 的方式，根据用户目标和背景，生成 3 条互补的高精准网页搜索 query，用来找到真实正在招聘的岗位详情页（不要简历模板、不要攻略文章）。",
    `用户搜索词：${searchQuery}`,
    `公司体量偏好：${scaleHint}`,
    db.profile.education ? `教育背景：${db.profile.education}` : "",
    db.profile.skills.length ? `核心技能：${db.profile.skills.slice(0, 8).join("、")}` : "",
    db.profile.preferences?.length ? `个人偏好：${db.profile.preferences.slice(0, 4).join("、")}` : "",
    targetCompanies.length ? `指定目标公司：${targetCompanies.join("、")}` : "",
    excludeCompanies.length ? `尽量避开已搜过的公司：${excludeCompanies.slice(0, 8).join("、")}` : "",
    "要求：",
    "- 3 条 query 覆盖不同渠道：例如 1 条针对 BOSS 直聘真实岗位页（可用 site:zhipin.com/job_detail -site:cv.zhipin.com），1 条针对企业官方招聘页/大厂校招，1 条针对全网真实招聘（英文岗位可搜 Greenhouse/Ashby/Lever/Wellfound）。",
    "- 每条 query 简短精准，不要堆砌过多布尔条件。",
    '仅返回严格 JSON：{"queries":["query1","query2","query3"]}',
  ]
    .filter(Boolean)
    .join("\n");

  const parsed = await callLlmJson<{ queries?: unknown }>({
    apiKey,
    baseUrl,
    model,
    prompt,
    maxTokens: 300,
    timeoutMs: 7000,
  });

  const planned = Array.isArray(parsed?.queries)
    ? parsed.queries
        .map((q) => (typeof q === "string" ? q.trim() : ""))
        .filter((q) => q.length >= 2)
        .slice(0, 3)
    : [];

  if (planned.length > 0) return planned;

  return [
    `site:zhipin.com/job_detail ${searchQuery} -site:cv.zhipin.com`,
    `${searchQuery} 官方招聘 岗位职责`,
    `${searchQuery} 招聘`,
  ];
}

async function runDeepSeekSearch(queries: string[], oriQuestion: string): Promise<RawSearchHit[]> {
  const dsKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!dsKey) return [];
  const baseHost = (process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com")
    .replace(/\/v1\/?$/i, "")
    .replace(/\/+$/, "");
  const endpoint = `${baseHost}/v1/tools/search`;

  const batches = await Promise.all(
    queries.map(async (q) => {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${dsKey}`,
          },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            query: q,
            count: 6,
            ori_question: oriQuestion,
          }),
        });
        if (!res.ok) return [] as RawSearchHit[];
        const data = (await res.json()) as { results?: DsSearchItem[] };
        return (data.results ?? [])
          .map((item) => {
            const url = normalizeUrl(item.url ?? "");
            const title = (item.title ?? "").trim();
            const snippet = (item.summary || item.snippet || "").replace(/\s+/g, " ").trim().slice(0, 480);
            if (!url || !/^https?:\/\//i.test(url)) return null;
            return {
              url,
              title,
              snippet,
              query: q,
              rerankScore: typeof item.rerank_score === "number" ? item.rerank_score : 0,
            } satisfies RawSearchHit;
          })
          .filter((x): x is RawSearchHit => Boolean(x));
      } catch {
        return [] as RawSearchHit[];
      }
    }),
  );

  const seen = new Set<string>();
  const merged: RawSearchHit[] = [];
  for (const batch of batches) {
    for (const hit of batch) {
      const key = hit.url.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(hit);
    }
  }
  return merged.sort((a, b) => b.rerankScore - a.rerankScore).slice(0, 16);
}

async function pickAndExtractChunk(params: {
  chunk: RawSearchHit[];
  pickLimit: number;
  searchQuery: string;
  db: OfferHuntDatabase;
  apiKey: string;
  baseUrl: string;
  model: string;
}): Promise<ExtractedPick[]> {
  const { chunk, pickLimit, searchQuery, db, apiKey, baseUrl, model } = params;
  if (chunk.length === 0) return [];

  const listing = chunk
    .map(
      (h, i) =>
        `[${i}] URL: ${h.url}\n标题: ${h.title || "(无标题)"}\n摘要: ${h.snippet || "(无摘要)"}`,
    )
    .join("\n\n");

  const prompt = [
    `候选人搜索目标：${searchQuery}`,
    db.profile.education ? `教育背景：${db.profile.education}` : "",
    db.profile.skills.length ? `已有技能：${db.profile.skills.slice(0, 8).join("、")}` : "",
    `请从下面 ${chunk.length} 条真实搜索结果中，挑选最符合目标方向的最多 ${pickLimit} 个「真实在招岗位」，按推荐程度从高到低排序。`,
    "严格筛选标准：",
    "- 直接淘汰：简历模板页、求职攻略、新闻文章、明显跨方向的岗位（如搜开发却出现品牌设计/销售/招聘/标注等）。",
    "- 不要打分，只挑选真正值得投递的岗位，并从标题和摘要里提取干净的 company（若摘要未写明则填页面平台+团队描述，不编造）、role（真实岗位名，不要把薪资当岗位名）、location、salary（可选）、summary（1-2句真实岗位职责摘要）、gap（可选：1句简短缺口提示，匹配良好留空）。",
    '仅返回严格 JSON：{"picked":[{"index":0,"company":"公司名","role":"岗位名","location":"城市或远程","salary":"","summary":"岗位核心职责","gap":""}]}',
    listing,
  ]
    .filter(Boolean)
    .join("\n\n");

  const parsed = await callLlmJson<{
    picked?: Array<{
      index?: number;
      company?: string;
      role?: string;
      location?: string;
      salary?: string;
      summary?: string;
      gap?: string;
    }>;
  }>({
    apiKey,
    baseUrl,
    model,
    prompt,
    maxTokens: 900,
    timeoutMs: 10000,
  });

  if (!Array.isArray(parsed?.picked) || parsed.picked.length === 0) return [];

  const seen = new Set<number>();
  const out: ExtractedPick[] = [];
  for (const row of parsed.picked) {
    if (typeof row.index !== "number" || row.index < 0 || row.index >= chunk.length) continue;
    if (seen.has(row.index)) continue;
    seen.add(row.index);
    const hit = chunk[row.index]!;
    out.push({
      url: hit.url,
      title: hit.title,
      snippet: hit.snippet,
      company: (row.company ?? "").trim().slice(0, 40) || detectSourceLabel(hit.url),
      role: (row.role ?? "").trim().slice(0, 64) || hit.title.slice(0, 64) || searchQuery,
      location: (row.location ?? "").trim().slice(0, 32),
      salary: (row.salary ?? "").trim().slice(0, 32) || undefined,
      summary: (row.summary ?? "").trim().slice(0, 220) || hit.snippet.slice(0, 220),
      gap: (row.gap ?? "").trim().slice(0, 120),
    });
    if (out.length >= pickLimit) break;
  }
  return out;
}

async function narrowPickedPool(params: {
  pool: ExtractedPick[];
  pickLimit: number;
  searchQuery: string;
  db: OfferHuntDatabase;
  apiKey: string;
  baseUrl: string;
  model: string;
}): Promise<ExtractedPick[]> {
  const { pool, pickLimit, searchQuery, db, apiKey, baseUrl, model } = params;
  if (pool.length <= pickLimit) return pool;

  const listing = pool
    .map(
      (p, i) =>
        `[${i}] ${p.company} | ${p.role}${p.location ? ` (${p.location})` : ""}${p.salary ? ` · ${p.salary}` : ""}\n摘要: ${p.summary}`,
    )
    .join("\n\n");

  const prompt = [
    `候选人搜索目标：${searchQuery}`,
    db.profile.skills.length ? `已有技能：${db.profile.skills.slice(0, 8).join("、")}` : "",
    `请从以下 ${pool.length} 个初选岗位中，最终精选出最匹配的 ${pickLimit} 个岗位，按推荐顺序从高到低排列，尽量保持公司多样性。不要打分。`,
    '仅返回严格 JSON：{"indices":[0,1,2,3]}',
    listing,
  ]
    .filter(Boolean)
    .join("\n\n");

  const parsed = await callLlmJson<{ indices?: unknown }>({
    apiKey,
    baseUrl,
    model,
    prompt,
    maxTokens: 200,
    timeoutMs: 8000,
  });

  if (!Array.isArray(parsed?.indices)) return pool.slice(0, pickLimit);
  const seen = new Set<number>();
  const final: ExtractedPick[] = [];
  for (const idx of parsed.indices) {
    if (typeof idx !== "number" || idx < 0 || idx >= pool.length || seen.has(idx)) continue;
    seen.add(idx);
    final.push(pool[idx]!);
    if (final.length >= pickLimit) break;
  }
  return final.length > 0 ? final : pool.slice(0, pickLimit);
}

export async function runChatGptStyleJobSearch(params: {
  searchQuery: string;
  companyScale: CompanyScale;
  db: OfferHuntDatabase;
  targetCompanies: string[];
  excludeCompanies: string[];
  apiKey: string;
  baseUrl: string;
  model: string;
  pickLimit?: number;
  onStep?: (badge: string, label: string, detail?: string) => void;
}): Promise<{
  queries: string[];
  totalHits: number;
  picked: ChatGptPickedOffer[];
}> {
  const pickLimit = params.pickLimit ?? 4;
  if (!process.env.DEEPSEEK_API_KEY?.trim()) {
    return { queries: [], totalHits: 0, picked: [] };
  }

  params.onStep?.("规划", "正在理解岗位需求并规划检索词…");
  const queries = await planSearchQueries({
    searchQuery: params.searchQuery,
    companyScale: params.companyScale,
    db: params.db,
    targetCompanies: params.targetCompanies,
    excludeCompanies: params.excludeCompanies,
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    model: params.model,
  });

  params.onStep?.("抓岗", `并发检索 ${queries.length} 组关键词…`, queries.join(" · "));
  const hits = await runDeepSeekSearch(
    queries,
    `查找正在招聘的「${params.searchQuery}」真实岗位`,
  );

  if (hits.length === 0) {
    return { queries, totalHits: 0, picked: [] };
  }

  params.onStep?.("筛选", `找到 ${hits.length} 条真实结果，正在分批精选最匹配岗位…`);
  const CHUNK_SIZE = 8;
  const chunks: RawSearchHit[][] = [];
  for (let i = 0; i < hits.length; i += CHUNK_SIZE) {
    chunks.push(hits.slice(i, i + CHUNK_SIZE));
  }

  const perChunkLimit = chunks.length === 1 ? pickLimit : 3;
  const chunkResults = await Promise.all(
    chunks.map((chunk) =>
      pickAndExtractChunk({
        chunk,
        pickLimit: perChunkLimit,
        searchQuery: params.searchQuery,
        db: params.db,
        apiKey: params.apiKey,
        baseUrl: params.baseUrl,
        model: params.model,
      }),
    ),
  );

  let pool = chunkResults.flat();
  if (pool.length > pickLimit) {
    pool = await narrowPickedPool({
      pool,
      pickLimit,
      searchQuery: params.searchQuery,
      db: params.db,
      apiKey: params.apiKey,
      baseUrl: params.baseUrl,
      model: params.model,
    });
  }

  const picked: ChatGptPickedOffer[] = pool.slice(0, pickLimit).map((item, rank) => ({
    raw: {
      company: item.company,
      role: item.role,
      location: item.location,
      ...(item.salary ? { salary: item.salary } : {}),
      sourceKind: "posting",
      source: detectSourceLabel(item.url),
      sourceUrl: item.url,
      companyUrl: "",
      snippet: item.summary,
      tags: [params.searchQuery, detectSourceLabel(item.url)],
    },
    matchScore: Math.max(70, 92 - rank * 6),
    gap: item.gap,
  }));

  return { queries, totalHits: hits.length, picked };
}
