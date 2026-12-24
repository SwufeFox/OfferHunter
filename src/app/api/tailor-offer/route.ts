import { NextResponse } from "next/server";
import {
  combineAbortSignal,
  createRouteAbortController,
  getLlmTurnTimeoutMs,
  isTimeoutError,
} from "@/lib/abort-signal";
import { AGENT_SKILLS } from "@/lib/agents/skills";
import { buildLlmHeaders, forkOpenAIMessages } from "@/lib/llm-session";
import { indexResumeSources, materialLimits } from "@/lib/resume-evidence";
import { guardApiRequest } from "@/lib/security/access";
import { acquireRunSlot, buildRunSlotBusyResponse } from "@/lib/security/rate-limit";
import { recordBetaTokenUsage, type LlmUsagePayload } from "@/lib/security/beta-budget";
import {
  projectClientOffer,
  projectClientResume,
  readStore,
  resolveWorkspaceBlob,
  updateStoreScoped,
} from "@/lib/storage/db";
import { patchResponse } from "@/lib/storage/store-http";
import {
  applyCustomCssToOfferHtml,
  renderOfferHunterHtml,
  renderOfferHunterMarkdown,
} from "@/lib/templates/offerhunter-renderer";
import {
  generateWebsiteMatchedCss,
  inspectEmployerWebsiteWithCss,
  neutralAesthetic,
} from "@/lib/tools/employer-vision";
import { resolveCompanyWebsiteUrl } from "@/lib/tools/web-tools";
import type { ProgressStepEvent, TailoredProject } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 120;

const TAILOR_OFFER_PROMPT = `为指定公司和岗位定制高转化率投递包（简历 + Boss 打招呼话术 + 冷邮件 + 匹配分析）。
${AGENT_SKILLS.PACKAGING}

${AGENT_SKILLS.CURATION}

${AGENT_SKILLS.OFFERHUNTER_BOSS_GREETING}

硬性规则：
1. 真实底座 + 高段位包装（去学生气）：不编造不存在的公司或虚假量化数字，但必须用大厂资深写手的笔法把候选人的真实经历写得大气、专业、有工程/业务含金量，放大与目标岗位最契合的亮点，绝不照抄学生气流水账或写“仅本地测试/无数据”等自我减分语。
2. 狠心做减法：projects 严格精选最契合该公司的 2 段（最多 3 段），每段 action 2–3 条高密度强动词短句（每条 ≤ 45 字），无关经历果断舍弃。
3. 打招呼语与冷邮件必须自然、有底气、高回复率：彻底去掉“学生求机会”的谦卑模板腔，直奔对方最在乎的 1 个代表作与技术/业务切入点，写得像能立刻上手的成熟候选人。
4. 仅返回严格 JSON：
{
  "matchScore": 0-100整数,
  "whyMatch": "1-2句说明匹配点",
  "jdHighlights": ["从岗位摘要摘录的真实要求"],
  "missingGaps": ["具体差距"],
  "tailoringNotes": ["针对该公司做的简历调整"],
  "candidateHighlight": "置顶一句话亮点",
  "oneLineIntro": "补充简介（可空）",
  "projects": [
    {
      "title": "项目名",
      "contextLine": "公司或团队｜岗位｜时间",
      "situation": "背景",
      "task": "我的职责",
      "action": ["行动1", "行动2"],
      "result": "可核验交付或指标"
    }
  ],
  "bossGreeting": "Boss直聘/私信打招呼话术",
  "greetingSteps": ["针对这家公司的具体打招呼步骤1（务必写明真实平台/完整 https 链接或招聘邮箱，不空泛说去官网）", "步骤2", "步骤3"],
  "coldEmailSubject": "邮件主题",
  "coldEmailBody": "邮件正文",
  "applySteps": ["针对这家公司的具体投递简历步骤1（有招聘邮箱直接写出邮箱，有投递链接/官网直接贴完整 https 链接）", "步骤2", "步骤3"]
}`;

export async function POST(req: Request) {
  const access = await guardApiRequest(req, { rateLimit: "ai" });
  if (!access.ok) return access.response;
  const wid = access.workspaceId;

  const body = (await req.json().catch(() => ({}))) as { offerId?: string };
  const offerId = (body.offerId ?? "").trim();
  if (!offerId) {
    return NextResponse.json({ error: "缺少岗位 ID。" }, { status: 400 });
  }

  const db = await readStore(wid);
  const target = db.offers.find((o) => o.id === offerId);
  if (!target) {
    return NextResponse.json({ error: "未找到该岗位记录。" }, { status: 404 });
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim() || "";
  const baseUrl = (process.env.OPENAI_BASE_URL?.trim() || "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
  const modelId = process.env.LLM_MODEL?.trim() || "minimax-code/MiniMax-M3.1-Flash";
  const maxTokens = Math.max(8192, Number(process.env.LLM_MAX_TOKENS || 16_384));

  if (!apiKey) {
    return NextResponse.json({ error: "服务端未配置模型密钥。" }, { status: 500 });
  }

  const maxConcurrentRuns = access.tier === "ultra" ? 2 : 1;
  const releaseRunSlot = acquireRunSlot(wid, 190_000, maxConcurrentRuns);
  if (!releaseRunSlot) {
    return buildRunSlotBusyResponse(access.workspaceCookie);
  }

  const wantsSse = (req.headers.get("accept") ?? "").includes("text/event-stream");

  async function executeTailor(signal: AbortSignal, emit?: (step: ProgressStepEvent) => void) {
    signal.throwIfAborted();
    const step = (id: string, badge: string, label: string, status: ProgressStepEvent["status"] = "running") => {
      emit?.({ id, timestamp: Date.now(), status, label, badge });
    };

    step("init", "分析", `已锁定 ${target!.company} · ${target!.role}，正在分析匹配度与官网风格…`);

    const childPrompt = [
      `【当前分支任务：单家公司定制投递包】\n${TAILOR_OFFER_PROMPT}`,
      `目标公司：${target!.company}`,
      `目标岗位：${target!.role}`,
      `来源平台：${target!.source}（${target!.sourceKind === "posting" ? "真实在招岗位" : "潜在公司线索"}）`,
      target!.sourceUrl ? `岗位/来源链接：${target!.sourceUrl}` : "",
      target!.companyUrl ? `公司官网链接：${target!.companyUrl}` : "",
      `岗位摘要/线索说明：${target!.jdHighlights.join("；") || "无额外摘要"}`,
    ].join("\n\n");

    // Run URL resolution + website aesthetic capture in parallel with the LLM call, bounded by a 10s cap
    const aestheticPromise = (async () => {
      const resolvedUrl =
        target!.companyUrl ||
        (/zhipin\.com/i.test(target!.sourceUrl)
          ? ""
          : await resolveCompanyWebsiteUrl(target!.company, target!.sourceUrl, { signal }).catch(() => ""));

      const visual =
        resolvedUrl && !target!.aestheticDna.liveInspected
          ? await (async () => {
              try {
                return await inspectEmployerWebsiteWithCss(resolvedUrl, {
                  generateCss: true,
                  signal: combineAbortSignal(10_000, signal),
                });
              } catch (err) {
                if (signal.aborted) throw err;
                return {
                  dna: neutralAesthetic(resolvedUrl, "使用标准清爽排版"),
                  customCss: null as string | null,
                };
              }
            })()
          : target!.aestheticDna.website?.thumbnail
            ? await (async () => {
                const resolvedThumbnail = await resolveWorkspaceBlob(
                  wid,
                  target!.aestheticDna.website!.thumbnail,
                );
                if (!resolvedThumbnail) {
                  return { dna: target!.aestheticDna, customCss: null as string | null };
                }
                return await generateWebsiteMatchedCss({
                  dna: target!.aestheticDna,
                  imageDataUrls: [resolvedThumbnail],
                  signal,
                })
                  .then((customCss) => ({ dna: target!.aestheticDna, customCss }))
                  .catch((err) => {
                    if (signal.aborted) throw err;
                    return { dna: target!.aestheticDna, customCss: null as string | null };
                  });
              })()
            : { dna: target!.aestheticDna, customCss: null as string | null };

      step(
        "visual",
        "视觉",
        visual.dna.liveInspected ? "官网风格分析完成，正在生成定制简历与话术…" : "正在生成定制简历与打招呼话术…",
        "done",
      );
      return { resolvedCompanyUrl: resolvedUrl, ...visual };
    })();

    const [visualResult, upstream] = await Promise.all([
      aestheticPromise,
      fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        signal: combineAbortSignal(getLlmTurnTimeoutMs(), signal),
        headers: buildLlmHeaders(apiKey, wid),
        body: JSON.stringify({
          model: modelId,
          temperature: 0.3,
          max_tokens: maxTokens,
          response_format: { type: "json_object" },
          messages: forkOpenAIMessages(db, childPrompt),
        }),
      }),
    ]);
    const resolvedCompanyUrl = visualResult.resolvedCompanyUrl;
    const aesthetic = visualResult.dna;
    const customCss = visualResult.customCss;

    if (!upstream.ok) {
      throw new Error(`定制生成失败（HTTP ${upstream.status}），请重试。`);
    }

    step("render", "排版", "正在排版定制简历并写入投递包…");

    const data = (await upstream.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: LlmUsagePayload;
    };
    recordBetaTokenUsage(data.usage);
    const raw = (data.choices?.[0]?.message?.content ?? "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim();
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s < 0 || e <= s) {
      throw new Error("模型未返回有效定制内容，请重试。");
    }

    let parsed: {
      matchScore?: number;
      whyMatch?: string;
      jdHighlights?: string[];
      missingGaps?: string[];
      tailoringNotes?: string[];
      candidateHighlight?: string;
      oneLineIntro?: string;
      projects?: TailoredProject[];
      bossGreeting?: string;
      greetingSteps?: string[];
      coldEmailSubject?: string;
      coldEmailBody?: string;
      applySteps?: string[];
    };
    try {
      parsed = JSON.parse(raw.slice(s, e + 1));
    } catch {
      throw new Error("定制内容解析失败，请重试。");
    }

    const header = {
      name: db.profile.name || "候选人",
      highlight: (parsed.candidateHighlight || `${target!.role} 候选人`).trim(),
      contact: db.profile.contact,
      targetRole: target!.role,
      avatarUrl: db.profile.avatarUrl,
      links: db.profile.links.map(({ label, url }) => ({ label, url })),
      oneLineIntro: (parsed.oneLineIntro || "").trim(),
      education: db.profile.education,
    };
    const projects: TailoredProject[] = Array.isArray(parsed.projects)
      ? parsed.projects.map((p) => ({
          title: String(p.title ?? ""),
          contextLine: String(p.contextLine ?? ""),
          situation: String(p.situation ?? ""),
          task: String(p.task ?? ""),
          action: Array.isArray(p.action) ? p.action.map(String) : [],
          result: String(p.result ?? ""),
        }))
      : [];

    const baseHtml = renderOfferHunterHtml({ header, projects, aesthetic });
    const html = customCss ? applyCustomCssToOfferHtml(baseHtml, customCss) : baseHtml;
    const markdown = renderOfferHunterMarkdown({ header, projects });
    const evidence = indexResumeSources(db, materialLimits.hunt).snapshot(markdown);

    signal.throwIfAborted();

    const knownLinkedResumeId = db.generatedResumes.find((r) => r.sourceOfferId === offerId)?.id;
    const candidateResumeIds = [
      ...new Set([`from-offer-${offerId}`, ...(knownLinkedResumeId ? [knownLinkedResumeId] : [])]),
    ];

    const updated = await updateStoreScoped(
      wid,
      { offerIds: [offerId], resumeIds: candidateResumeIds },
      (draft) => {
        const rec = draft.offers.get(offerId);
        if (!rec) return;
        rec.packageReady = true;
        const score =
          typeof parsed.matchScore === "number"
            ? Math.min(100, Math.max(0, Math.round(parsed.matchScore)))
            : rec.matchScore;
        rec.matchScore = score;
        rec.tier = score >= 85 ? "S" : score >= 70 ? "A" : "B";
        rec.jdHighlights = Array.isArray(parsed.jdHighlights) && parsed.jdHighlights.length > 0
          ? parsed.jdHighlights.map(String)
          : rec.jdHighlights;
        rec.missingGaps = Array.isArray(parsed.missingGaps) ? parsed.missingGaps.map(String) : [];
        if (resolvedCompanyUrl && !rec.companyUrl) {
          rec.companyUrl = resolvedCompanyUrl;
        }
        rec.aestheticDna = aesthetic;
        rec.tailoredResume = {
          adaptationNotes: Array.isArray(parsed.tailoringNotes) ? parsed.tailoringNotes.map(String) : [],
          highlight: header.highlight,
          oneLineIntro: header.oneLineIntro,
          projects,
          markdown,
          html,
        };
        rec.evidence = evidence;
        rec.outreach = {
          bossGreeting: String(parsed.bossGreeting || "").trim(),
          coldEmailSubject: String(parsed.coldEmailSubject || `${target!.role} - ${header.name}`).trim(),
          coldEmailBody: String(parsed.coldEmailBody || "").trim(),
          applyChannel: target!.sourceUrl || target!.companyUrl || "官网直投",
          greetingSteps: Array.isArray(parsed.greetingSteps)
            ? parsed.greetingSteps.map((st) => String(st).trim()).filter(Boolean).slice(0, 4)
            : [],
          applySteps: Array.isArray(parsed.applySteps)
            ? parsed.applySteps.map((st) => String(st).trim()).filter(Boolean).slice(0, 4)
            : [],
        };
        rec.updatedAt = Date.now();
        rec.syncedProfileAt = draft.profileUpdatedAt;
        for (const linkedResume of draft.generatedResumes.values()) {
          if (linkedResume.sourceOfferId === rec.id) {
            linkedResume.markdown = markdown;
            linkedResume.html = html;
            linkedResume.highlight = header.highlight;
            linkedResume.evidence = evidence;
            linkedResume.syncedProfileAt = draft.profileUpdatedAt;
            break;
          }
        }
      },
    );

    step("done", "完成", "定制投递包已生成", "done");
    return updated;
  }

  if (wantsSse) {
    const routeAbort = createRouteAbortController(req.signal);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      cancel() {
        routeAbort.abort();
        releaseRunSlot();
      },
      async start(controller) {
        const send = (event: string, payload: unknown) => {
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
          } catch {
            // client disconnected
          }
        };
        try {
          const updated = await executeTailor(routeAbort.signal, (ev) => send("trace", ev));
          if (routeAbort.signal.aborted) return;
          const updatedOffer = updated.offers.get(offerId);
          const linkedResume = [...updated.generatedResumes.values()].find(
            (r) => r.sourceOfferId === offerId,
          );
          if (updatedOffer) {
            send("result", {
              patch: {
                action: "tailor_offer",
                offer: projectClientOffer(updatedOffer, { includeBody: true }),
                ...(linkedResume ? { linkedResume: projectClientResume(linkedResume) } : {}),
              },
              updatedAt: updated.profileUpdatedAt,
            });
          }
        } catch (err) {
          if (!routeAbort.signal.aborted && !req.signal.aborted) {
            const message = isTimeoutError(err)
              ? "模型响应超时，请稍后重试。"
              : err instanceof Error
                ? err.message
                : "定制生成失败，请重试。";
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
      "X-Accel-Buffering": "no",
    });
    if (access.workspaceCookie) headers.append("Set-Cookie", access.workspaceCookie);
    return new Response(stream, { headers });
  }

  try {
    const updated = await executeTailor(req.signal);
    const updatedOffer = updated.offers.get(offerId);
    const linkedResume = [...updated.generatedResumes.values()].find(
      (r) => r.sourceOfferId === offerId,
    );
    if (!updatedOffer) {
      return NextResponse.json({ error: "该岗位记录已移除。" }, { status: 404 });
    }
    return patchResponse(
      {
        action: "tailor_offer",
        offer: projectClientOffer(updatedOffer, { includeBody: true }),
        ...(linkedResume ? { linkedResume: projectClientResume(linkedResume) } : {}),
      },
      updated.profileUpdatedAt,
      access.workspaceCookie,
    );
  } catch (err) {
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    const status = isTimeoutError(err) ? 504 : 502;
    const message = isTimeoutError(err)
      ? "模型响应超时，请稍后重试。"
      : err instanceof Error
        ? err.message
        : "定制生成失败，请重试。";
    return NextResponse.json({ error: message }, { status });
  } finally {
    releaseRunSlot();
  }
}
