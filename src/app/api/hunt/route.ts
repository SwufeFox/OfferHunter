import { createRouteAbortController, isTimeoutError } from "@/lib/abort-signal";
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
import { acquireRunSlot, buildRunSlotBusyResponse } from "@/lib/security/rate-limit";
import { projectClientOffer, readStore, updateStore } from "@/lib/storage/db";
import { indexResumeSources, materialLimits } from "@/lib/resume-evidence";
import { recordTelemetryEvent } from "@/lib/telemetry/events";
import { neutralAesthetic } from "@/lib/tools/employer-vision";
import { runChatGptStyleJobSearch } from "@/lib/tools/chatgpt-job-search";
import {
  searchInternetOffers,
  type CompanyScale,
  type RawWebOffer,
} from "@/lib/tools/web-tools";
import type { EmployerAestheticDNA, ProgressStepEvent, RunSummary } from "@/lib/types";
import { createOpenAIWorld } from "@/lib/world/openai-world";

function scoreToTier(score: number): "S" | "A" | "B" {
  return score >= 85 ? "S" : score >= 70 ? "A" : "B";
}

function normalizeOfferUrl(url: string): string {
  return url.trim().replace(/#\d+$/, "").replace(/\/+$/, "").toLowerCase();
}

function pickLeadOfferId(
  offers: readonly { id: string; isAlternate?: boolean; searchSessionId?: string }[],
  searchSessionId?: string,
): string | undefined {
  const sessionId =
    searchSessionId ??
    offers.find((o) => o.searchSessionId)?.searchSessionId ??
    null;
  const sessionOffers = sessionId
    ? offers.filter((o) => o.searchSessionId === sessionId)
    : offers;
  return (
    sessionOffers.find((o) => !o.isAlternate) ??
    sessionOffers[0] ??
    offers[0]
  )?.id;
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
  const access = await guardApiRequest(req, { rateLimit: "ai" });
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

  const releaseRunSlot = acquireRunSlot(wid);
  if (!releaseRunSlot) {
    return buildRunSlotBusyResponse(access.workspaceCookie);
  }

  const routeAbort = createRouteAbortController(req.signal);
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    cancel() {
      routeAbort.abort();
      releaseRunSlot();
    },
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

          // Primary: ChatGPT-style search paradigm (LLM plans queries -> DeepSeek Search -> divide-and-conquer LLM pick & extract, zero regexes)
          let picked: Array<{ raw: RawWebOffer; matchScore: number; gap: string; isAlternate?: boolean }> = [];

          if (process.env.DEEPSEEK_API_KEY?.trim()) {
            const cgResult = await runChatGptStyleJobSearch({
              searchQuery,
              companyScale,
              db: currentDb,
              targetCompanies,
              excludeCompanies: existingCompanies,
              apiKey,
              baseUrl,
              model: modelId,
              pickLimit: 4,
              signal: routeAbort.signal,
              onStep(badge, label, detail) {
                send("trace", {
                  id: `cg-${badge}-${Date.now()}`,
                  timestamp: Date.now(),
                  status: badge === "抓岗" ? "done" : "running",
                  label,
                  ...(detail ? { detail } : {}),
                  badge,
                } satisfies ProgressStepEvent);
              },
            });
            picked = cgResult.picked;
          }

          // Fallback when DEEPSEEK_API_KEY is unset or returned no usable postings
          if (routeAbort.signal.aborted) return;
          if (picked.length === 0) {
            const primaryRes = await searchInternetOffers({
              query: searchQuery,
              companyScale,
              salt: huntSalt,
              excludeCompanies: existingCompanies,
              targetCompanies,
              limit: 12,
              signal: routeAbort.signal,
            });
            if (routeAbort.signal.aborted) return;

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

            picked = primaryRes.offers.slice(0, 4).map((raw, rank) => ({
              raw,
              matchScore: Math.max(68, 86 - rank * 5),
              gap: "",
            }));
          }

          const now = Date.now();
          // Defer live company homepage probing to /api/tailor-offer so /api/hunt stays well under CF subrequest limits
          const discovered = picked.map(({ raw, matchScore, gap, isAlternate }, idx) => {
            const companyUrl = raw.companyUrl || "";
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
              isAlternate: Boolean(isAlternate),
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

          if (routeAbort.signal.aborted) return;
          let touchedOfferIds = new Set<string>();
          const updatedDb = await updateStore(wid, (draft) => {
            const nextTouchedIds = new Set<string>();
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
              .map((offer) => {
                nextTouchedIds.add(offer.id);
                return {
                  ...offer,
                  packageReady: false,
                  stage: "saved" as const,
                  notes: "",
                  savedAt: now,
                  updatedAt: now,
                  huntQuery: searchQuery,
                  searchSessionId: huntSalt,
                };
              });
            draft.offers = [...freshOffers, ...draft.offers];
            touchedOfferIds = nextTouchedIds;
          });

          const touchedOffers = updatedDb.offers.filter((o) => touchedOfferIds.has(o.id));
          const leadOfferId = pickLeadOfferId(touchedOffers, huntSalt);
          const upsertedOffers = touchedOffers.map((o) =>
            projectClientOffer(o, { includeBody: o.id === leadOfferId }),
          );

          const summary: RunSummary = { turns: 1, durationMs: Date.now() - startedAt };
          send("trace", {
            id: "done",
            timestamp: Date.now(),
            status: "done",
            label: `已发现 ${discovered.length} 个机会，点选公司逐家生成`,
            badge: "完成",
          } satisfies ProgressStepEvent);

          send("result", {
            patch: {
              action: "hunt_results",
              upsertedOffers,
              totalOffersCount: updatedDb.offers.length,
              latestPlaybook: updatedDb.latestPlaybook,
            },
            updatedAt: updatedDb.profile.updatedAt,
            searchSessionId: huntSalt,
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

        const result = await offerHunterProgram(taskPrompt, {
          io,
          window: contextWindow,
          signal: routeAbort.signal,
        });

        if (routeAbort.signal.aborted) return;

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
        let touchedOfferIds = new Set<string>();
        const updatedDb = await updateStore(wid, (draft) => {
          const nextTouchedIds = new Set<string>();
          for (const offer of packages) {
            const stableKey = `${offer.company.toLowerCase()}::${offer.role.toLowerCase()}`;
            const existingIdx = draft.offers.findIndex(
              (o) => `${o.company.toLowerCase()}::${o.role.toLowerCase()}` === stableKey &&
                (o.sourceKind !== "posting" || offer.sourceKind === "posting")
            );
            if (existingIdx >= 0) {
              const prev = draft.offers[existingIdx]!;
              nextTouchedIds.add(prev.id);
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
              const newId = `off-${now}-${Math.random().toString(36).slice(2, 6)}`;
              nextTouchedIds.add(newId);
              draft.offers.unshift({
                ...offer,
                id: newId,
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
          touchedOfferIds = nextTouchedIds;
        });

        const touchedOffers = updatedDb.offers.filter((o) => touchedOfferIds.has(o.id));
        const leadOfferId = pickLeadOfferId(touchedOffers);
        const upsertedOffers = touchedOffers.map((o) =>
          projectClientOffer(o, { includeBody: o.id === leadOfferId }),
        );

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

        send("result", {
          patch: {
            action: "hunt_results",
            upsertedOffers,
            totalOffersCount: updatedDb.offers.length,
            latestPlaybook: updatedDb.latestPlaybook,
          },
          updatedAt: updatedDb.profile.updatedAt,
        });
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
        if (!routeAbort.signal.aborted && !req.signal.aborted) {
          const message = isTimeoutError(err)
            ? "模型响应超时，请稍后重试。"
            : err instanceof Error
              ? err.message
              : String(err);
          void recordTelemetryEvent({
            workspaceId: wid,
            event: "hunt_error",
            meta: { companyScale, durationMs: Date.now() - startedAt, message: message.slice(0, 100) },
          });
          send("error", { message });
        }
      } finally {
        routeAbort.cleanup();
        releaseRunSlot();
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
