import { guard, type Event } from "@/lib/agent-loop-dsl/dsl";
import {
  createOfferHuntTools,
  offerHunterProgram,
  type OfferHuntState,
} from "@/lib/programs/offer-hunter";
import { readStore, updateStore } from "@/lib/storage/db";
import { indexResumeSources, materialLimits } from "@/lib/resume-evidence";
import type { CompanyScale } from "@/lib/tools/web-tools";
import type { EmployerAestheticDNA, ProgressStepEvent, RunSummary } from "@/lib/types";
import { createOpenAIWorld } from "@/lib/world/openai-world";

export const runtime = "nodejs";
export const maxDuration = 180;

function toFriendlyStep(e: Event, state: OfferHuntState): ProgressStepEvent | null {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const timestamp = Date.now();

  if (e.type === "tool") {
    if (e.call.name === "search_internet_offers") {
      return {
        id,
        timestamp,
        status: e.res.isError ? "error" : "done",
        label: e.res.isError ? "检索失败" : `找到 ${state.rawOffers.filter((o) => o.sourceKind === "posting").length} 条招聘信息和 ${state.rawOffers.filter((o) => o.sourceKind === "lead").length} 条公司线索`,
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

  const currentDb = await readStore();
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

  const derivedQuery =
    (body.searchQuery ?? "").trim() ||
    currentDb.profile.targetRoles[0] ||
    currentDb.profile.experiences[0]?.role ||
    currentDb.profile.skills.slice(0, 2).join(" ") ||
    "Software Engineer";
  const searchQuery = derivedQuery;
  const targetCompanies = (body.targetCompanies ?? []).map((c) => c.trim()).filter(Boolean);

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
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      const startedAt = Date.now();
      const huntSalt = `${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const existingCompanies = currentDb.offers.map((o) => o.company);
      const state: OfferHuntState = { rawOffers: [], aesthetics: {}, report: null };
      const tools = createOfferHuntTools(state, {
        defaultScale: companyScale,
        searchQuery,
        targetCompanies,
        salt: huntSalt,
        excludeCompanies: existingCompanies,
      });

      try {
        const world = createOpenAIWorld({
          apiKey,
          baseUrl,
          modelId,
          contextWindow,
          maxTokens,
          tools,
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
          label: `正在检索「${searchQuery}」…`,
          badge: "启动",
        } satisfies ProgressStepEvent);

        const materialsBlock = enabledMaterials
          .map((m, i) => `[素材 ${i + 1} · ${m.name}]\n${m.extractedText.slice(0, materialLimits.hunt)}`)
          .join("\n\n");

        const taskPrompt = [
          `求职搜索关键词：${searchQuery}`,
          `目标公司规模偏好：${scaleLabel}（companyScale="${companyScale}"）`,
          `本轮随机探索盐值：${huntSalt}（请尽量探索不同风格与方向的新公司，避免与历史公司重复）`,
          existingCompanies.length > 0
            ? `优先避开已保存的公司：${existingCompanies.slice(0, 12).join("、")}`
            : "",
          targetCompanies.length > 0
            ? `重点目标公司官网：${targetCompanies.join(", ")}`
            : "",
          `求职档案：\n${JSON.stringify(currentDb.profile, null, 2)}`,
          materialsBlock ? `已上传原始素材：\n${materialsBlock}` : "",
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
        const updatedDb = await updateStore((draft) => {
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
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        send("error", { message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
