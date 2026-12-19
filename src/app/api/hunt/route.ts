import { guard, type Event } from "@/lib/agent-loop-dsl/dsl";
import {
  buildCandidateBasePrefix,
  buildDynamicStateSnapshot,
  UNIFIED_BASE_SYSTEM,
} from "@/lib/llm-session";
import {
  createOfferHuntTools,
  OFFER_HUNTER_SYSTEM,
  offerHunterProgram,
  type OfferHuntState,
} from "@/lib/programs/offer-hunter";
import { guardApiRequest } from "@/lib/security/access";
import { readStore, updateStore } from "@/lib/storage/db";
import { indexResumeSources, materialLimits } from "@/lib/resume-evidence";
import { recordTelemetryEvent } from "@/lib/telemetry/events";
import { neutralAesthetic } from "@/lib/tools/employer-vision";
import {
  resolveCompanyWebsiteUrl,
  searchInternetOffers,
  type CompanyScale,
  type RawWebOffer,
} from "@/lib/tools/web-tools";
import type { EmployerAestheticDNA, ProgressStepEvent, RunSummary } from "@/lib/types";
import { createOpenAIWorld } from "@/lib/world/openai-world";

const ENG_QUERY_RE = /开发|研发|工程|算法|后端|前端|全栈|大模型|llm|agent|ai\s*应用|software|engineer|developer|swe|ml/i;
const NON_ENG_ROLE_RE = /\b(?:brand|graphic|visual|ui|ux|product)\s+designer\b|\b(?:sales|account\s+executive|recruiter|talent\s+acquisition|legal|counsel|copywriter|marketing\s+manager|hr)\b|品牌设计|平面设计|视觉设计|销售|招聘专员|法务/i;

function isCrossDomainMismatch(raw: RawWebOffer, searchQuery: string): boolean {
  return ENG_QUERY_RE.test(searchQuery) && NON_ENG_ROLE_RE.test(raw.role);
}

function scoreToTier(score: number): "S" | "A" | "B" {
  return score >= 85 ? "S" : score >= 70 ? "A" : "B";
}

function normalizeOfferUrl(url: string): string {
  return url.trim().replace(/#\d+$/, "").replace(/\/+$/, "").toLowerCase();
}

async function pickChunkWithLlm(params: {
  chunk: Array<{ raw: RawWebOffer; crossDomain: boolean; gap?: string }>;
  pickCount: number;
  searchQuery: string;
  targetRoles: string[];
  skills: string[];
  apiKey: string;
  baseUrl: string;
  model: string;
}): Promise<Array<{ raw: RawWebOffer; crossDomain: boolean; gap: string }>> {
  const { chunk, pickCount, searchQuery, targetRoles, skills, apiKey, model } = params;
  const fallback = () =>
    chunk.slice(0, pickCount).map((item) => ({
      raw: item.raw,
      crossDomain: item.crossDomain,
      gap:
        item.gap ||
        (item.crossDomain
          ? `岗位偏向非研发方向（${item.raw.role}），与「${searchQuery}」跨界较大，不建议优先投递。`
          : ""),
    }));

  if (!apiKey || chunk.length <= pickCount) return fallback();

  const baseUrl = params.baseUrl.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const listing = chunk
      .map(
        (item, idx) =>
          `${idx}. [${item.raw.source}] ${item.raw.company} | ${item.raw.role}${item.raw.location ? ` (${item.raw.location})` : ""}${item.raw.snippet ? ` — ${item.raw.snippet.slice(0, 100)}` : ""}`,
      )
      .join("\n");

    const prompt = [
      `候选人搜索目标：${searchQuery}`,
      targetRoles.length ? `目标方向：${targetRoles.slice(0, 4).join("、")}` : "",
      skills.length ? `已有技能：${skills.slice(0, 8).join("、")}` : "",
      `请从下列 ${chunk.length} 个候选岗位中挑选最匹配的最多 ${pickCount} 个岗位，按推荐顺序从高到低排列；明显跨方向（如搜开发却出现品牌设计/销售/招聘/标注等）直接淘汰不要选。不要打分，只需挑选并给每个入选岗位写一句简短 gap（无明显缺口留空字符串）。`,
      '仅返回严格 JSON：{"picked":[{"index":0,"gap":""}]}',
      listing,
    ]
      .filter(Boolean)
      .join("\n");

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: 450,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (!res.ok) return fallback();
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = (json.choices?.[0]?.message?.content ?? "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim();
    const s = content.indexOf("{");
    const e = content.lastIndexOf("}");
    if (s < 0 || e <= s) return fallback();

    const parsed = JSON.parse(content.slice(s, e + 1)) as {
      picked?: Array<{ index?: number; gap?: string }>;
    };
    if (!Array.isArray(parsed.picked) || parsed.picked.length === 0) return fallback();

    const seen = new Set<number>();
    const chosen: Array<{ raw: RawWebOffer; crossDomain: boolean; gap: string }> = [];
    for (const row of parsed.picked) {
      if (typeof row.index !== "number" || row.index < 0 || row.index >= chunk.length) continue;
      if (seen.has(row.index)) continue;
      seen.add(row.index);
      const item = chunk[row.index]!;
      const gapText = typeof row.gap === "string" ? row.gap.trim().slice(0, 120) : "";
      chosen.push({
        raw: item.raw,
        crossDomain: item.crossDomain,
        gap:
          gapText ||
          item.gap ||
          (item.crossDomain
            ? `岗位偏向非研发方向（${item.raw.role}），与「${searchQuery}」跨界较大，不建议优先投递。`
            : ""),
      });
      if (chosen.length >= pickCount) break;
    }

    return chosen.length > 0 ? chosen : fallback();
  } catch {
    return fallback();
  } finally {
    clearTimeout(timer);
  }
}

async function pickBestOffersWithLlm(params: {
  offers: RawWebOffer[];
  searchQuery: string;
  targetRoles: string[];
  skills: string[];
  apiKey: string;
  baseUrl: string;
  model: string;
  pickLimit?: number;
}): Promise<Array<{ raw: RawWebOffer; matchScore: number; gap: string; crossDomain: boolean }>> {
  const { offers, searchQuery, targetRoles, skills, apiKey, baseUrl, model } = params;
  const pickLimit = params.pickLimit ?? 4;
  const CHUNK_SIZE = 6;

  const annotated = offers.map((raw) => ({
    raw,
    crossDomain: isCrossDomainMismatch(raw, searchQuery),
    gap: "",
  }));

  const eligible = annotated.filter((item) => !item.crossDomain);
  let pool: Array<{ raw: RawWebOffer; crossDomain: boolean; gap: string }> =
    eligible.length > 0 ? eligible : annotated;

  // Divide-and-conquer tournament selection: narrow chunks in parallel, then narrow merged pool
  for (let round = 0; round < 3 && pool.length > pickLimit; round++) {
    if (pool.length <= CHUNK_SIZE) {
      pool = await pickChunkWithLlm({
        chunk: pool,
        pickCount: pickLimit,
        searchQuery,
        targetRoles,
        skills,
        apiKey,
        baseUrl,
        model,
      });
      break;
    }

    const chunks: Array<typeof pool> = [];
    for (let i = 0; i < pool.length; i += CHUNK_SIZE) {
      chunks.push(pool.slice(i, i + CHUNK_SIZE));
    }
    const perChunkPick = Math.max(2, Math.min(pickLimit, Math.ceil(CHUNK_SIZE / 2)));
    const narrowed = await Promise.all(
      chunks.map((chunk) =>
        pickChunkWithLlm({
          chunk,
          pickCount: Math.min(perChunkPick, chunk.length),
          searchQuery,
          targetRoles,
          skills,
          apiKey,
          baseUrl,
          model,
        }),
      ),
    );
    const merged = narrowed.flat();
    if (merged.length >= pool.length) {
      pool = merged.slice(0, pickLimit);
      break;
    }
    pool = merged;
  }

  return pool.slice(0, pickLimit).map((item, rank) => ({
    raw: item.raw,
    matchScore: item.crossDomain ? 35 : Math.max(68, 92 - rank * 6),
    gap:
      item.gap ||
      (item.crossDomain
        ? `岗位偏向非研发方向（${item.raw.role}），与「${searchQuery}」跨界较大，不建议优先投递。`
        : ""),
    crossDomain: item.crossDomain,
  }));
}

export const runtime = "nodejs";
export const maxDuration = 180;

function toFriendlyStep(e: Event, state: OfferHuntState): ProgressStepEvent | null {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const timestamp = Date.now();

  if (e.type === "tool") {
    if (e.call.name === "search_internet_offers") {
      const q = String(e.call.arguments?.query ?? "").trim();
      return {
        id,
        timestamp,
        status: e.res.isError ? "error" : "done",
        label: e.res.isError
          ? "检索失败"
          : `找到 ${state.rawOffers.filter((o) => o.sourceKind === "posting").length} 条招聘、${state.rawOffers.filter((o) => o.sourceKind === "lead").length} 条线索`,
        detail: q || undefined,
        badge: "抓岗",
      };
    }
    if (e.call.name === "inspect_employer_aesthetic") {
      const company = state.rawOffers[Number(e.call.arguments?.offerIndex)]?.company ?? "目标公司";
      const dna = e.res.structuredContent as EmployerAestheticDNA | undefined;
      return {
        id,
        timestamp,
        status: e.res.isError ? "error" : "done",
        label: dna?.liveInspected ? `已分析${company}的网页截图` : `未能读取${company}官网，将使用标准排版`,
        detail: dna?.vibe,
        accentColor: dna?.primaryColor,
        badge: "审美",
      };
    }
    if (e.call.name === "submit_offer_hunt_report") {
      return {
        id,
        timestamp,
        status: e.res.isError ? "error" : "done",
        label: e.res.isError ? "正在核对来源…" : "正在保存定制简历…",
        badge: "入库",
      };
    }
  }
  return null;
}

export async function POST(req: Request) {
  const access = guardApiRequest(req, { rateLimit: "ai" });
  if (!access.ok) return access.response;
  const wid = access.workspaceId;

  const body = (await req.json()) as {
    searchQuery?: string;
    targetCompanies?: string[];
    companyScale?: CompanyScale;
  };
  const companyScale: CompanyScale =
    body.companyScale === "startup" || body.companyScale === "bigtech"
      ? body.companyScale
      : "all";
  const scaleLabel =
    companyScale === "startup"
      ? "小型公司或初创团队"
      : companyScale === "bigtech"
        ? "大型公司或独角兽"
        : "不限规模，优先有招聘原文的相关岗位";

  const currentDb = await readStore(wid);
  const enabledMaterials = currentDb.materials.filter((m) => m.enabled);
  const hasProfile =
    Boolean(currentDb.profile.name) ||
    currentDb.profile.experiences.length > 0 ||
    currentDb.profile.facts.length > 0 ||
    enabledMaterials.length > 0;

  if (!hasProfile) {
    return new Response(
      JSON.stringify({ error: "请先在「建档」里添加经历或上传简历。" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const explicitQuery = (body.searchQuery ?? "").trim();
  const autoExplore = !explicitQuery;
  const fallbackQuery =
    currentDb.profile.targetRoles[0] ||
    currentDb.profile.experiences[0]?.role ||
    currentDb.profile.skills.slice(0, 2).join(" ") ||
    "AI Software Intern";
  const searchQuery = explicitQuery || fallbackQuery;
  const targetCompanies = (body.targetCompanies ?? []).map((c) => c.trim()).filter(Boolean);

  const DIVERSITY_TRACKS = [
    "AI 应用与 Agent 创业团队",
    "开发者工具与开源基础架构",
    "出海消费产品与效率工具",
    "金融科技 / 量化 / 数据智能",
    "智能硬件 / 机器人 / 多模态",
    "垂直行业 SaaS 与企业服务",
  ];
  const shuffledTracks = [...DIVERSITY_TRACKS].sort(() => Math.random() - 0.5).slice(0, 2);

  const apiKey = process.env.OPENAI_API_KEY?.trim() || "";
  const baseUrl = process.env.OPENAI_BASE_URL?.trim() || "http://127.0.0.1:3425/v1";
  const modelId = process.env.LLM_MODEL?.trim() || "minimax-code/MiniMax-M3.1-Flash";
  const contextWindow = Number(process.env.LLM_CONTEXT_WINDOW || 128_000);
  const maxTokens = Math.max(16_384, Number(process.env.LLM_MAX_TOKENS || 16_384));

  if (!apiKey) {
    return new Response(JSON.stringify({ error: "服务端未配置模型密钥" }), { status: 500 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // client disconnected
        }
      };

      const startedAt = Date.now();
      void recordTelemetryEvent({
        workspaceId: wid,
        event: "hunt_started",
        meta: { companyScale },
      });
      const huntSalt = `${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const existingCompanies = currentDb.offers.map((o) => o.company);
      const state: OfferHuntState = { rawOffers: [], aesthetics: {}, report: null };
      const tools = createOfferHuntTools(state, {
        defaultScale: companyScale,
        searchQuery: explicitQuery || undefined,
        targetCompanies,
        salt: huntSalt,
        excludeCompanies: existingCompanies,
      });

      try {
        // Free & Pro: Discovery-only fast scout (user manually clicks to generate one by one, no concurrency)
        if (access.tier !== "ultra") {
          send("trace", {
            id: "start",
            timestamp: Date.now(),
            status: "running",
            label: autoExplore ? "正在按你的素材发现匹配岗位…" : `正在检索「${searchQuery}」…`,
            badge: "启动",
          } satisfies ProgressStepEvent);

          const primaryRes = await searchInternetOffers({
            query: searchQuery,
            companyScale,
            salt: huntSalt,
            excludeCompanies: existingCompanies,
            targetCompanies,
            limit: 12,
          });

          send("trace", {
            id: "scout-1",
            timestamp: Date.now(),
            status: "done",
            label: `找到 ${primaryRes.offers.filter((o) => o.sourceKind === "posting").length} 条招聘、${primaryRes.offers.filter((o) => o.sourceKind === "lead").length} 条线索`,
            detail: searchQuery,
            badge: "抓岗",
          } satisfies ProgressStepEvent);

          if (!primaryRes.offers.length) {
            send("error", { message: "这次没有找到匹配机会，换个关键词或公司体量试试。" });
            return;
          }

          send("trace", {
            id: "pick",
            timestamp: Date.now(),
            status: "running",
            label: "正在从候选岗位中挑选最匹配机会…",
            badge: "筛选",
          } satisfies ProgressStepEvent);

          const picked = await pickBestOffersWithLlm({
            offers: primaryRes.offers.slice(0, 12),
            searchQuery,
            targetRoles: currentDb.profile.targetRoles,
            skills: currentDb.profile.skills,
            apiKey,
            baseUrl,
            model: modelId,
            pickLimit: 4,
          });

          const now = Date.now();
          const resolvedUrls = await Promise.all(
            picked.map(({ raw }) => {
              if (raw.companyUrl) return Promise.resolve(raw.companyUrl);
              if (/zhipin\.com/i.test(raw.sourceUrl) || raw.company === "BOSS直聘在招团队") {
                return Promise.resolve("");
              }
              return resolveCompanyWebsiteUrl(raw.company, raw.sourceUrl).catch(() => "");
            }),
          );
          const discovered = picked.map(({ raw, matchScore, gap }, idx) => {
            const companyUrl = resolvedUrls[idx] || raw.companyUrl || "";
            const tier = scoreToTier(matchScore);
            return {
              id: `off-${now}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
              company: raw.company,
              role: raw.role,
              location: raw.location,
              source: raw.source,
              sourceKind: raw.sourceKind,
              sourceUrl: raw.sourceUrl,
              companyUrl,
              companySize: raw.companySize,
              matchScore,
              tier,
              jdHighlights: raw.snippet ? [raw.snippet.slice(0, 220)] : (raw.tags ?? []),
              missingGaps: gap ? [gap] : [],
              aestheticDna: neutralAesthetic(companyUrl || raw.sourceUrl, "点击下方按钮生成专属定制投递包"),
              tailoredResume: {
                adaptationNotes: [],
                highlight: "",
                oneLineIntro: "",
                projects: [],
                markdown: "",
                html: "",
              },
              outreach: {
                bossGreeting: "",
                coldEmailSubject: "",
                coldEmailBody: "",
                applyChannel: raw.sourceUrl || companyUrl || "官网直投",
              },
            };
          });

          const updatedDb = await updateStore(wid, (draft) => {
            const freshOffers = discovered
              .filter((offer) => {
                const normUrl = offer.sourceUrl ? normalizeOfferUrl(offer.sourceUrl) : "";
                const stableKey = `${offer.company.toLowerCase()}::${offer.role.toLowerCase()}`;
                return !draft.offers.some((o) => {
                  if (normUrl && o.sourceUrl && normalizeOfferUrl(o.sourceUrl) === normUrl) {
                    return true;
                  }
                  if (!normUrl && `${o.company.toLowerCase()}::${o.role.toLowerCase()}` === stableKey) {
                    return true;
                  }
                  return false;
                });
              })
              .map((offer) => ({
                ...offer,
                packageReady: false,
                stage: "saved" as const,
                notes: "",
                savedAt: now,
                updatedAt: now,
                huntQuery: searchQuery,
              }));
            draft.offers = [...freshOffers, ...draft.offers];
          });

          const summary: RunSummary = { turns: 1, durationMs: Date.now() - startedAt };
          send("trace", {
            id: "done",
            timestamp: Date.now(),
            status: "done",
            label: `已发现 ${discovered.length} 个机会，点选公司逐家生成`,
            badge: "完成",
          } satisfies ProgressStepEvent);

          send("result", {
            report: {
              candidateSummary: {
                coreStrengths: currentDb.profile.skills.slice(0, 5),
                targetRoles: currentDb.profile.targetRoles,
                searchQueriesUsed: [searchQuery],
              },
              discoveredOffers: discovered,
              batchPlaybook: currentDb.latestPlaybook ?? {
                strategySummary: "已发现匹配机会，请从左侧逐家点选并生成定制简历与打招呼话术。",
                dailyCadence: [],
                channelTactics: [],
                followUpRules: [],
                csvHeaders: [],
                csvRows: [],
              },
            },
            summary,
            store: updatedDb,
          });
          void recordTelemetryEvent({
            workspaceId: wid,
            event: "hunt_completed",
            meta: {
              tier: access.tier,
              companyScale,
              offersCount: discovered.length,
              durationMs: summary.durationMs,
            },
          });
          return;
        }

        // Ultra: Full autonomous multi-angle hunting + parallel tailored package generation
        const world = createOpenAIWorld({
          apiKey,
          baseUrl,
          modelId,
          contextWindow,
          maxTokens,
          tools,
          baseSystem: UNIFIED_BASE_SYSTEM,
          basePrefix: buildCandidateBasePrefix(currentDb),
          sessionId: wid,
        });

        const io = guard(world, {
          fuel: 32,
          emit(e) {
            const step = toFriendlyStep(e, state);
            if (step) send("trace", step);
          },
        });

        send("trace", {
          id: "start",
          timestamp: Date.now(),
          status: "running",
          label: autoExplore ? "正在按你的素材多角度开猎…" : `正在检索「${searchQuery}」…`,
          badge: "启动",
        } satisfies ProgressStepEvent);

        // Layer 2 (Dynamic Profile State + Hunt Task) placed AFTER cached Layer 0+1 prefix
        const taskPrompt = [
          buildDynamicStateSnapshot(currentDb),
          `【当前分支任务：多角度猎寻与定制投递】\n${OFFER_HUNTER_SYSTEM}`,
          autoExplore
            ? `用户未指定具体关键词：请直接从根会话的素材与档案中提炼 2 个不同角度的搜索关键词（例如：角度1贴合核心技术/项目方向，角度2拓展交叉赛道或英文/远程岗位），分别调用 search_internet_offers 以最大化公司与赛道多样性。`
            : `用户指定主搜索方向：${searchQuery}（第 1 次按此方向检索，第 2 次可用相邻/英文变体关键词补充不同来源与行业）。`,
          `目标公司规模偏好：${scaleLabel}（companyScale="${companyScale}"）`,
          `本轮多样性探索倾向赛道：${shuffledTracks.join("、")}（优先挑选来源、行业、地区互不相同的公司）`,
          targetCompanies.length > 0
            ? `重点目标公司官网：${targetCompanies.join(", ")}`
            : "",
          existingCompanies.length > 0
            ? `必须避开已保存的公司：${existingCompanies.slice(0, 16).join("、")}`
            : "",
          `本轮随机探索盐值：${huntSalt}`,
        ]
          .filter(Boolean)
          .join("\n\n");

        const result = await offerHunterProgram(taskPrompt, { io, window: contextWindow });

        if (!state.report) {
          throw new Error("未完整输出定制方案，请重试。");
        }

        const report = state.report;
        if (!report.discoveredOffers.length) {
          send("error", { message: "这次没有找到符合方向和经验要求的机会。可以换个关键词或调整公司规模。" });
          return;
        }
        const now = Date.now();

        const sources = indexResumeSources(currentDb, materialLimits.hunt);
        const packages = report.discoveredOffers.map((offer) => ({
          ...offer, evidence: sources.snapshot(offer.tailoredResume.markdown),
        }));
        const updatedDb = await updateStore(wid, (draft) => {
          for (const offer of packages) {
            const stableKey = `${offer.company.toLowerCase()}::${offer.role.toLowerCase()}`;
            const existingIdx = draft.offers.findIndex(
              (o) => `${o.company.toLowerCase()}::${o.role.toLowerCase()}` === stableKey &&
                (o.sourceKind !== "posting" || offer.sourceKind === "posting")
            );
            if (existingIdx >= 0) {
              const prev = draft.offers[existingIdx]!;
              draft.offers[existingIdx] = {
                ...offer,
                id: prev.id,
                packageReady: true,
                stage: prev.stage,
                notes: prev.notes,
                savedAt: prev.savedAt,
                updatedAt: now,
                huntQuery: searchQuery,
              };
            } else {
              draft.offers.unshift({
                ...offer,
                id: `off-${now}-${Math.random().toString(36).slice(2, 6)}`,
                packageReady: true,
                stage: "saved",
                notes: "",
                savedAt: now,
                updatedAt: now,
                huntQuery: searchQuery,
              });
            }
          }
          draft.latestPlaybook = report.batchPlaybook;
        });

        const summary: RunSummary = {
          turns: result.turns,
          durationMs: Date.now() - startedAt,
        };

        send("trace", {
          id: "done",
          timestamp: Date.now(),
          status: "done",
          label: `已入库 ${report.discoveredOffers.length} 家公司`,
          badge: "完成",
        } satisfies ProgressStepEvent);

        send("result", { report, summary, store: updatedDb });
        void recordTelemetryEvent({
          workspaceId: wid,
          event: "hunt_completed",
          meta: {
            companyScale,
            offersCount: report.discoveredOffers.length,
            durationMs: summary.durationMs,
            turns: summary.turns,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void recordTelemetryEvent({
          workspaceId: wid,
          event: "hunt_error",
          meta: { companyScale, durationMs: Date.now() - startedAt, message: message.slice(0, 100) },
        });
        send("error", { message });
      } finally {
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
  });

  const headers = new Headers({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "private, no-cache, no-transform",
    Connection: "keep-alive",
  });
  if (access.workspaceCookie) headers.append("Set-Cookie", access.workspaceCookie);
  return new Response(stream, { headers });
}
