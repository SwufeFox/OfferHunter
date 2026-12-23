import { combineAbortSignal } from "@/lib/abort-signal";
import type { OfferHuntDatabase } from "@/lib/storage/db";
import type { CompanyScale, RawWebOffer } from "./web-tools";

export interface ChatGptPickedOffer {
  raw: RawWebOffer;
  matchScore: number;
  gap: string;
  isAlternate?: boolean;
}

interface SearchConstraints {
  locations: string[];
  employmentTypes: string[];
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
  matchesLocation: boolean;
  matchesEmploymentType: boolean;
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
  signal?: AbortSignal;
}): Promise<T | null> {
  params.signal?.throwIfAborted();
  try {
    const res = await fetch(`${params.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      signal: combineAbortSignal(params.timeoutMs ?? 9000, params.signal),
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
  } catch (err) {
    if (params.signal?.aborted) throw err;
    return null;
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
  signal?: AbortSignal;
}): Promise<{ queries: string[]; constraints: SearchConstraints }> {
  const { searchQuery, companyScale, db, targetCompanies, excludeCompanies, apiKey, baseUrl, model, signal } = params;
  signal?.throwIfAborted();
  const scaleHint =
    companyScale === "startup"
      ? "偏向初创/小而美/独立团队"
      : companyScale === "bigtech"
        ? "偏向大厂/独角兽官方校招或社招"
        : "不限公司体量，优先真实可直投的在招岗位";

  const prompt = [
    "你是求职搜索引擎的查询规划器。请模仿 ChatGPT Search 的方式，先从用户搜索词中提取硬约束（城市 locations、岗位性质 employmentTypes 如 实习/校招/社招），再生成 3 条互补的高精准网页搜索 query，用来找到真实正在招聘的岗位详情页（不要简历模板、不要攻略文章）。",
    `用户搜索词：${searchQuery}`,
    `公司体量偏好：${scaleHint}`,
    db.profile.education ? `教育背景：${db.profile.education}` : "",
    db.profile.skills.length ? `核心技能：${db.profile.skills.slice(0, 8).join("、")}` : "",
    db.profile.preferences?.length ? `个人偏好：${db.profile.preferences.slice(0, 4).join("、")}` : "",
    targetCompanies.length ? `指定目标公司：${targetCompanies.join("、")}` : "",
    excludeCompanies.length ? `尽量避开已搜过的公司：${excludeCompanies.slice(0, 8).join("、")}` : "",
    "要求：",
    "- 如果用户指定了国内城市（如上海/北京/深圳/杭州等），所有 3 条 query 都必须严格带该城市名并聚焦国内招聘渠道（如 site:zhipin.com/job_detail -site:cv.zhipin.com、国内大厂校招官网、牛客/实习僧），禁止去搜海外英文站。",
    "- 如果用户指定了实习或校招，所有 query 必须明确带上「实习」或「校招」限定词。",
    "- 每条 query 简短精准，不要堆砌过多布尔条件。",
    '仅返回严格 JSON：{"constraints":{"locations":["上海"],"employmentTypes":["实习"]},"queries":["query1","query2","query3"]}',
  ]
    .filter(Boolean)
    .join("\n");

  const parsed = await callLlmJson<{
    queries?: unknown;
    constraints?: { locations?: unknown; employmentTypes?: unknown };
  }>({
    apiKey,
    baseUrl,
    model,
    prompt,
    maxTokens: 350,
    timeoutMs: 7000,
    signal,
  });

  const locations = Array.isArray(parsed?.constraints?.locations)
    ? parsed.constraints.locations
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  const employmentTypes = Array.isArray(parsed?.constraints?.employmentTypes)
    ? parsed.constraints.employmentTypes
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter(Boolean)
        .slice(0, 4)
    : [];

  const planned = Array.isArray(parsed?.queries)
    ? parsed.queries
        .map((q) => (typeof q === "string" ? q.trim() : ""))
        .filter((q) => q.length >= 2)
        .slice(0, 3)
    : [];

  return {
    constraints: { locations, employmentTypes },
    queries:
      planned.length > 0
        ? planned
        : [
            `site:zhipin.com/job_detail ${searchQuery} -site:cv.zhipin.com`,
            `${searchQuery} 官方招聘 岗位职责`,
            `${searchQuery} 招聘`,
          ],
  };
}

async function runDeepSeekSearch(
  queries: string[],
  oriQuestion: string,
  signal?: AbortSignal,
): Promise<RawSearchHit[]> {
  signal?.throwIfAborted();
  const dsKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!dsKey) return [];
  const baseHost = (process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com")
    .replace(/\/v1\/?$/i, "")
    .replace(/\/+$/, "");
  const endpoint = `${baseHost}/v1/tools/search`;

  const batches = await Promise.all(
    queries.map(async (q) => {
      signal?.throwIfAborted();
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${dsKey}`,
          },
          signal: combineAbortSignal(8000, signal),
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
      } catch (err) {
        if (signal?.aborted) throw err;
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

function violatesLocationHardConstraint(
  item: { location: string; title: string; snippet: string },
  requiredLocations: string[],
): boolean {
  if (requiredLocations.length === 0) return false;
  const hay = `${item.location} ${item.title} ${item.snippet}`.toLowerCase();
  const hasRequired = requiredLocations.some((loc) => hay.includes(loc.toLowerCase()));
  if (hasRequired) return false;
  const asksChinaCity = requiredLocations.some((loc) => /[\u4e00-\u9fa5]/.test(loc));
  if (
    asksChinaCity &&
    /\b(?:us only|united states|usa|paris|london|europe|emea|new york|san francisco|seattle|austin|boston|berlin|toronto|uk|remote\s*\(us\))\b/i.test(
      hay,
    )
  ) {
    return true;
  }
  // If location is explicitly stated and doesn't match any required city
  if (item.location.trim().length > 0 && !/不限|全国/.test(item.location)) {
    return true;
  }
  return false;
}

const SINGLE_PASS_HIT_LIMIT = 16;

async function pickAndExtractChunk(params: {
  chunk: RawSearchHit[];
  pickLimit: number;
  searchQuery: string;
  constraints: SearchConstraints;
  db: OfferHuntDatabase;
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens?: number;
  signal?: AbortSignal;
}): Promise<ExtractedPick[]> {
  const { chunk, pickLimit, searchQuery, constraints, db, apiKey, baseUrl, model, maxTokens, signal } = params;
  signal?.throwIfAborted();
  if (chunk.length === 0) return [];

  const listing = chunk
    .map(
      (h, i) =>
        `[${i}] URL: ${h.url}\n标题: ${h.title || "(无标题)"}\n摘要: ${h.snippet || "(无摘要)"}`,
    )
    .join("\n\n");

  const prompt = [
    `候选人搜索目标：${searchQuery}`,
    constraints.locations.length ? `硬约束-城市：${constraints.locations.join(" / ")}` : "",
    constraints.employmentTypes.length ? `硬约束-岗位类型：${constraints.employmentTypes.join(" / ")}` : "",
    db.profile.education ? `教育背景：${db.profile.education}` : "",
    db.profile.skills.length ? `已有技能：${db.profile.skills.slice(0, 8).join("、")}` : "",
    `请从下面 ${chunk.length} 条真实搜索结果中，挑选最符合目标方向的最多 ${pickLimit} 个「真实在招岗位」，优先挑选同时满足城市和岗位类型硬约束的岗位，按推荐程度从高到低排序，尽量保持公司多样性。`,
    "严格筛选标准：",
    "- 直接淘汰：简历模板页、求职攻略、新闻文章、明显偏离目标方向的岗位（如搜 AI 应用开发却出现 Brand Designer、Cloud Support Engineer、纯销售/招聘等）。",
    "- 必须如实填写 matchesLocation（是否符合硬约束城市；若无城市约束填 true）和 matchesEmploymentType（是否符合硬约束实习/校招类型；若无类型约束填 true），严禁把 Paris / US Only / 社招全职标为 true。",
    "- 不要打分，提取干净的 company、role（真实岗位名，不要把薪资当岗位名）、location、salary（可选）、summary（1-2句职责摘要）、gap（若不满足城市或实习约束，或有明显缺口，用 1 句简短中文写明）。",
    '仅返回严格 JSON：{"picked":[{"index":0,"company":"公司名","role":"岗位名","location":"城市","salary":"","summary":"岗位核心职责","gap":"","matchesLocation":true,"matchesEmploymentType":true}]}',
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
      matchesLocation?: boolean;
      matchesEmploymentType?: boolean;
    }>;
  }>({
    apiKey,
    baseUrl,
    model,
    prompt,
    maxTokens: maxTokens ?? 1400,
    timeoutMs: 10000,
    signal,
  });

  if (!Array.isArray(parsed?.picked) || parsed.picked.length === 0) return [];

  const seen = new Set<number>();
  const out: ExtractedPick[] = [];
  for (const row of parsed.picked) {
    if (typeof row.index !== "number" || !Number.isInteger(row.index) || row.index < 0 || row.index >= chunk.length) continue;
    if (seen.has(row.index)) continue;
    seen.add(row.index);
    const hit = chunk[row.index]!;
    const location = (row.location ?? "").trim().slice(0, 32);
    const hardLocViolation = violatesLocationHardConstraint(
      { location, title: hit.title, snippet: hit.snippet },
      constraints.locations,
    );
    const matchesLocation =
      constraints.locations.length === 0
        ? true
        : row.matchesLocation !== false && !hardLocViolation;
    const matchesEmploymentType =
      constraints.employmentTypes.length === 0 ? true : row.matchesEmploymentType !== false;

    let gap = (row.gap ?? "").trim().slice(0, 120);
    if (!matchesLocation && !gap) {
      gap = `地点不符（${location || "非目标城市"}，要求：${constraints.locations.join("/")}），已归入备选。`;
    } else if (!matchesEmploymentType && !gap) {
      gap = `岗位类型可能不符（要求：${constraints.employmentTypes.join("/")}），已归入备选。`;
    }

    out.push({
      url: hit.url,
      title: hit.title,
      snippet: hit.snippet,
      company: (row.company ?? "").trim().slice(0, 40) || detectSourceLabel(hit.url),
      role: (row.role ?? "").trim().slice(0, 64) || hit.title.slice(0, 64) || searchQuery,
      location,
      salary: (row.salary ?? "").trim().slice(0, 32) || undefined,
      summary: (row.summary ?? "").trim().slice(0, 220) || hit.snippet.slice(0, 220),
      gap,
      matchesLocation,
      matchesEmploymentType,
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
  signal?: AbortSignal;
}): Promise<ExtractedPick[]> {
  const { pool, pickLimit, searchQuery, db, apiKey, baseUrl, model, signal } = params;
  signal?.throwIfAborted();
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
    signal,
  });

  if (!Array.isArray(parsed?.indices)) return pool.slice(0, pickLimit);
  const seen = new Set<number>();
  const final: ExtractedPick[] = [];
  for (const idx of parsed.indices) {
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= pool.length || seen.has(idx)) continue;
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
  signal?: AbortSignal;
  onStep?: (badge: string, label: string, detail?: string) => void;
}): Promise<{
  queries: string[];
  totalHits: number;
  picked: ChatGptPickedOffer[];
}> {
  params.signal?.throwIfAborted();
  const pickLimit = params.pickLimit ?? 4;
  if (!process.env.DEEPSEEK_API_KEY?.trim()) {
    return { queries: [], totalHits: 0, picked: [] };
  }

  params.onStep?.("规划", "正在理解硬约束并规划检索词…");
  const { queries, constraints } = await planSearchQueries({
    searchQuery: params.searchQuery,
    companyScale: params.companyScale,
    db: params.db,
    targetCompanies: params.targetCompanies,
    excludeCompanies: params.excludeCompanies,
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    model: params.model,
    signal: params.signal,
  });

  params.signal?.throwIfAborted();
  params.onStep?.("抓岗", `并发检索 ${queries.length} 组关键词…`, queries.join(" · "));
  const hits = await runDeepSeekSearch(
    queries,
    `查找正在招聘的「${params.searchQuery}」真实岗位`,
    params.signal,
  );

  params.signal?.throwIfAborted();
  if (hits.length === 0) {
    return { queries, totalHits: 0, picked: [] };
  }

  const isSinglePass = hits.length <= SINGLE_PASS_HIT_LIMIT;
  params.onStep?.(
    "筛选",
    isSinglePass
      ? `找到 ${hits.length} 条真实结果，正在按硬约束精选…`
      : `找到 ${hits.length} 条真实结果，正在按硬约束分批精选…`,
  );

  const chunks: RawSearchHit[][] = [];
  if (isSinglePass) {
    chunks.push(hits);
  } else {
    for (let i = 0; i < hits.length; i += SINGLE_PASS_HIT_LIMIT) {
      chunks.push(hits.slice(i, i + SINGLE_PASS_HIT_LIMIT));
    }
  }

  const perChunkLimit = isSinglePass ? pickLimit + 2 : Math.max(pickLimit, 4);
  const chunkResults = await Promise.all(
    chunks.map((chunk) =>
      pickAndExtractChunk({
        chunk,
        pickLimit: perChunkLimit,
        searchQuery: params.searchQuery,
        constraints,
        db: params.db,
        apiKey: params.apiKey,
        baseUrl: params.baseUrl,
        model: params.model,
        maxTokens: 1400,
        signal: params.signal,
      }),
    ),
  );

  params.signal?.throwIfAborted();
  const allPicked = chunkResults.flat();
  let exactPool = allPicked.filter((p) => p.matchesLocation && p.matchesEmploymentType);
  const altPool = allPicked.filter((p) => !(p.matchesLocation && p.matchesEmploymentType));

  if (!isSinglePass && exactPool.length > pickLimit) {
    exactPool = await narrowPickedPool({
      pool: exactPool,
      pickLimit,
      searchQuery: params.searchQuery,
      db: params.db,
      apiKey: params.apiKey,
      baseUrl: params.baseUrl,
      model: params.model,
      signal: params.signal,
    });
  }

  const exactOffers: ChatGptPickedOffer[] = exactPool.slice(0, pickLimit).map((item, rank) => ({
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
    matchScore: Math.max(72, 92 - rank * 5),
    gap: item.gap,
    isAlternate: false,
  }));

  // Keep up to 2 alternate (remote/cross-city/non-intern) offers clearly separated from the main list
  const altOffers: ChatGptPickedOffer[] = altPool.slice(0, 2).map((item, rank) => ({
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
    matchScore: Math.max(40, 52 - rank * 6),
    gap: item.gap || "未完全满足城市或岗位类型硬约束，已归入备选。",
    isAlternate: true,
  }));

  return { queries, totalHits: hits.length, picked: [...exactOffers, ...altOffers] };
}
