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
import { projectClientOffer, readStore, updateStoreScoped } from "@/lib/storage/db";
import { patchResponse } from "@/lib/storage/store-http";
import {
  applyCustomCssToOfferHtml,
  renderOfferHunterHtml,
  renderOfferHunterMarkdown,
} from "@/lib/templates/offerhunter-renderer";
import { inspectEmployerWebsiteWithCss, neutralAesthetic } from "@/lib/tools/employer-vision";
import { inspectPublicWork } from "@/lib/tools/public-work-inspector";
import { resolveCompanyWebsiteUrl } from "@/lib/tools/web-tools";
import type { TailoredProject } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 120;

const IMPORT_JD_PROMPT = `【分支任务：按外部招聘平台 JD（BOSS直聘/实习僧/牛客/脉脉/官网/LinkedIn）一键定制投递包】
你需要先从用户提供的 JD 正文、网页摘录或 JD 截图中提取公司名、岗位名、地点、薪资与核心岗位要求，再严格遵循 LofiSu/OfferHunter 方法论为候选人定制专属简历、打招呼语、邮件与投递攻略。

${AGENT_SKILLS.PACKAGING}

${AGENT_SKILLS.CURATION}

${AGENT_SKILLS.OFFERHUNTER_BOSS_GREETING}

硬性规则：
1. 事实零造假：只使用根会话素材与最新档案中的真实经历，严禁把 JD 要求写成候选人做过的事，严禁篡改原始分工（参与/负责/主导/独立完成不可互换）。
2. 每个项目严格按四行 STAR（背景 / 我的职责 / 行动[2-3条短句，体现执行链路与工程取舍] / 结果）撰写。
3. 仅返回严格 JSON：
{
  "company": "目标公司名（从 JD 提取）",
  "role": "目标岗位名（从 JD 提取）",
  "location": "工作地点（无则空字符串）",
  "salary": "薪资范围（无则空字符串）",
  "companyUrl": "若 JD 中出现公司官网则填 HTTPS URL，否则空字符串",
  "matchScore": 0-100整数,
  "jdHighlights": ["从 JD 原文提炼的核心职责与要求（3-5条）"],
  "missingGaps": ["候选人与该 JD 的具体差距（2-4条）"],
  "tailoringNotes": ["针对该 JD 做的简历裁剪与叙事转译说明（2-3条）"],
  "candidateHighlight": "置顶一句话核心亮点（结论前置、直接回应 JD 最看重的能力）",
  "oneLineIntro": "一句话自我介绍（不重复亮点，交代背景+代表作+下一步方向；可空）",
  "projects": [
    {
      "title": "项目名",
      "contextLine": "公司或团队｜岗位｜时间",
      "situation": "背景",
      "task": "我的职责",
      "action": ["行动1（≤45字）", "行动2（≤45字）"],
      "result": "可核验交付或带基线结果"
    }
  ],
  "bossGreeting": "严格按 OfferHunter 公式写的 BOSS 直聘/脉脉/牛客首条打招呼语",
  "greetingSteps": ["针对该平台与该公司的具体打招呼步骤1（有招聘邮箱直接写出邮箱，有平台/岗位链接直接贴完整 https 链接）", "步骤2", "步骤3"],
  "coldEmailSubject": "简洁专业的投递邮件主题",
  "coldEmailBody": "简短直白的求职邮件正文（不堆砌恭维）",
  "applySteps": ["针对该平台的投递/内推/跟进步骤1（写明具体邮箱或完整 https 投递链接）", "步骤2", "步骤3"]
}`;

const WEBSITE_STYLING_TIMEOUT_MS = 10_000;

function getWebsiteStylingTimeoutMs(): number {
  const raw = process.env.WEBSITE_STYLING_TIMEOUT_MS?.trim();
  if (!raw) return WEBSITE_STYLING_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return WEBSITE_STYLING_TIMEOUT_MS;
  return Math.floor(parsed);
}

function normalizeCompanyName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "");
}

function normalizeComparableUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.host.toLowerCase().replace(/^www\./, "");
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${protocol}//${host}${pathname}${parsed.search}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "");
  }
}

async function inspectWebsiteWithTimeout(
  url: string,
  signal?: AbortSignal,
  timeoutMs = getWebsiteStylingTimeoutMs(),
): Promise<{ dna: ReturnType<typeof neutralAesthetic>; customCss: string | null }> {
  signal?.throwIfAborted();
  const fallback = () => ({
    dna: neutralAesthetic(url, "使用标准清爽排版"),
    customCss: null as string | null,
  });
  const combinedSignal = combineAbortSignal(timeoutMs, signal);
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      inspectEmployerWebsiteWithCss(url, { generateCss: true, signal: combinedSignal }).catch(
        (err) => {
          if (signal?.aborted) throw err;
          return fallback();
        },
      ),
      new Promise<{ dna: ReturnType<typeof neutralAesthetic>; customCss: string | null }>(
        (resolve, reject) => {
          onAbort = () => {
            if (signal?.aborted) {
              reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            } else {
              resolve(fallback());
            }
          };
          if (combinedSignal.aborted) {
            onAbort();
          } else {
            combinedSignal.addEventListener("abort", onAbort, { once: true });
          }
        },
      ),
    ]);
  } finally {
    if (onAbort) {
      combinedSignal.removeEventListener("abort", onAbort);
    }
  }
}

export async function POST(req: Request) {
  const access = await guardApiRequest(req, { rateLimit: "ai" });
  if (!access.ok) return access.response;
  const wid = access.workspaceId;

  const body = (await req.json().catch(() => ({}))) as {
    jdText?: string;
    jdUrl?: string;
    jdImageDataUrl?: string;
    platform?: string;
    companyHint?: string;
    roleHint?: string;
  };

  const jdText = (body.jdText ?? "").trim().slice(0, 8000);
  const jdUrl = (body.jdUrl ?? "").trim();
  const jdImageDataUrl =
    typeof body.jdImageDataUrl === "string" && body.jdImageDataUrl.startsWith("data:image/")
      ? body.jdImageDataUrl
      : "";
  const platform = (body.platform ?? "BOSS直聘").trim().slice(0, 32) || "外部 JD";
  const companyHint = (body.companyHint ?? "").trim();

  if (!jdText && !jdUrl && !jdImageDataUrl) {
    return NextResponse.json(
      { error: "请粘贴岗位 JD 正文、输入岗位链接，或 Ctrl+V 粘贴 JD 截图。" },
      { status: 400 },
    );
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim() || "";
  const baseUrl = (process.env.OPENAI_BASE_URL?.trim() || "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
  const textModel = process.env.LLM_MODEL?.trim() || "minimax-code/MiniMax-M3.1-Flash";
  const visionModel = process.env.VISION_MODEL?.trim() || textModel;
  const maxTokens = Math.max(8192, Number(process.env.LLM_MAX_TOKENS || 16_384));

  if (!apiKey) {
    return NextResponse.json({ error: "服务端未配置模型密钥。" }, { status: 500 });
  }

  const releaseRunSlot = acquireRunSlot(wid);
  if (!releaseRunSlot) {
    return buildRunSlotBusyResponse(access.workspaceCookie);
  }

  const speculativeAbort = createRouteAbortController(req.signal);
  try {
  const validJdUrl = jdUrl && URL.canParse(jdUrl) ? jdUrl : "";

  // Load workspace store and best-effort public JD page concurrently (never bypasses login/CAPTCHA)
  const [db, fetchedUrlText] = await Promise.all([
    readStore(wid),
    validJdUrl
      ? inspectPublicWork({ url: validJdUrl, signal: req.signal }).catch(() => "")
      : Promise.resolve(""),
  ]);

  const textBlock = [
    IMPORT_JD_PROMPT,
    `来源平台：${platform}`,
    companyHint ? `用户补充公司名：${companyHint}` : "",
    body.roleHint?.trim() ? `用户补充岗位名：${body.roleHint.trim()}` : "",
    jdUrl ? `岗位链接：${jdUrl}` : "",
    jdText ? `用户粘贴的 JD 正文：\n${jdText}` : "",
    fetchedUrlText ? `从公开链接读取到的正文摘录：\n${fetchedUrlText}` : "",
    jdImageDataUrl ? "下方附带了该岗位的 JD 截图，请直接读取截图中的所有岗位信息与要求。" : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const childContent = jdImageDataUrl
    ? [
        { type: "text" as const, text: textBlock },
        { type: "image_url" as const, image_url: { url: jdImageDataUrl } },
      ]
    : textBlock;

  // Speculatively resolve company website and chain visual inspection concurrently with the primary LLM call
  const speculativeCompanyUrlPromise =
    companyHint || validJdUrl
      ? resolveCompanyWebsiteUrl(companyHint, validJdUrl || undefined, {
          signal: speculativeAbort.signal,
        }).catch(() => "")
      : null;
  const speculativeVisualPromise = speculativeCompanyUrlPromise
    ? speculativeCompanyUrlPromise
        .then((resolvedUrl) => {
          if (!resolvedUrl || speculativeAbort.signal.aborted) {
            return null;
          }
          return inspectWebsiteWithTimeout(resolvedUrl, speculativeAbort.signal);
        })
        .catch(() => null)
    : null;

  const upstream = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    signal: combineAbortSignal(getLlmTurnTimeoutMs(), req.signal),
    headers: buildLlmHeaders(apiKey, wid),
    body: JSON.stringify({
      model: jdImageDataUrl ? visionModel : textModel,
      temperature: 0.25,
      max_tokens: maxTokens,
      ...(jdImageDataUrl ? {} : { response_format: { type: "json_object" } }),
      messages: forkOpenAIMessages(db, childContent),
    }),
  });

  if (!upstream.ok) {
    speculativeAbort.abort();
    return NextResponse.json(
      { error: `JD 解析定制失败（HTTP ${upstream.status}），请重试。` },
      { status: 502 },
    );
  }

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
    speculativeAbort.abort();
    return NextResponse.json({ error: "未能从 JD 解析出有效定制方案，请补充更完整的 JD 文本或截图。" }, { status: 422 });
  }

  let parsed: {
    company?: string;
    role?: string;
    location?: string;
    salary?: string;
    companyUrl?: string;
    matchScore?: number;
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
    speculativeAbort.abort();
    return NextResponse.json({ error: "定制方案 JSON 解析失败，请重试。" }, { status: 422 });
  }

  const company = (parsed.company || companyHint || "目标公司").trim();
  const role = (parsed.role || body.roleHint || db.profile.targetRoles[0] || "目标岗位").trim();

  // Auto-resolve company homepage & reuse speculative visual inspection when URLs match; abort & run bounded fallback otherwise
  let candidateCompanyUrl = parsed.companyUrl && URL.canParse(parsed.companyUrl) ? parsed.companyUrl : "";
  const hintMatches =
    Boolean(companyHint) && normalizeCompanyName(company) === normalizeCompanyName(companyHint);
  if (!candidateCompanyUrl && speculativeCompanyUrlPromise && companyHint && !hintMatches) {
    speculativeAbort.abort();
  }
  const speculativeUrl = speculativeCompanyUrlPromise ? await speculativeCompanyUrlPromise : "";
  if (!candidateCompanyUrl) {
    if (speculativeCompanyUrlPromise) {
      if (hintMatches) {
        candidateCompanyUrl = speculativeUrl;
      } else if (!companyHint && speculativeUrl) {
        candidateCompanyUrl = speculativeUrl;
      } else {
        speculativeAbort.abort();
        candidateCompanyUrl = await resolveCompanyWebsiteUrl(
          company,
          companyHint ? validJdUrl || undefined : undefined,
          { signal: req.signal },
        ).catch(() => "");
      }
    } else {
      candidateCompanyUrl = await resolveCompanyWebsiteUrl(company, validJdUrl || undefined, {
        signal: req.signal,
      }).catch(() => "");
    }
  }

  const normalizedCandidateUrl = normalizeComparableUrl(candidateCompanyUrl);
  const normalizedSpeculativeUrl = normalizeComparableUrl(speculativeUrl);
  const speculativeMatched =
    Boolean(speculativeVisualPromise) &&
    Boolean(normalizedCandidateUrl) &&
    normalizedCandidateUrl === normalizedSpeculativeUrl;

  let visualResult: { dna: ReturnType<typeof neutralAesthetic>; customCss: string | null };
  if (speculativeMatched && speculativeVisualPromise) {
    visualResult =
      (await speculativeVisualPromise) ?? (await inspectWebsiteWithTimeout(candidateCompanyUrl, req.signal));
  } else {
    speculativeAbort.abort();
    visualResult = candidateCompanyUrl
      ? await inspectWebsiteWithTimeout(candidateCompanyUrl, req.signal)
      : {
          dna: neutralAesthetic(jdUrl || "", "未识别到公司官网，可手动输入官网 URL 读取视觉风格"),
          customCss: null as string | null,
        };
  }

  const header = {
    name: db.profile.name || "候选人",
    highlight: (parsed.candidateHighlight || `${role} 候选人`).trim(),
    contact: db.profile.contact,
    targetRole: role,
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

  const baseHtml = renderOfferHunterHtml({ header, projects, aesthetic: visualResult.dna });
  const html = visualResult.customCss
    ? applyCustomCssToOfferHtml(baseHtml, visualResult.customCss)
    : baseHtml;
  const markdown = renderOfferHunterMarkdown({ header, projects });
  const evidence = indexResumeSources(db, materialLimits.hunt).snapshot(markdown);

  const now = Date.now();
  const offerId = `off-jd-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const score =
    typeof parsed.matchScore === "number"
      ? Math.min(100, Math.max(0, Math.round(parsed.matchScore)))
      : 82;

  if (req.signal.aborted) {
    return new Response(null, { status: 499 });
  }

  const updated = await updateStoreScoped(wid, {}, (draft) => {
    draft.offers.set(offerId, {
      id: offerId,
      company,
      role,
      location: String(parsed.location || "").trim() || "见 JD",
      salary: String(parsed.salary || "").trim() || undefined,
      source: platform,
      sourceKind: "posting",
      sourceUrl: jdUrl || candidateCompanyUrl || "https://www.zhipin.com/",
      companyUrl: candidateCompanyUrl,
      matchScore: score,
      tier: score >= 85 ? "S" : score >= 70 ? "A" : "B",
      jdHighlights: Array.isArray(parsed.jdHighlights) ? parsed.jdHighlights.map(String) : [],
      missingGaps: Array.isArray(parsed.missingGaps) ? parsed.missingGaps.map(String) : [],
      aestheticDna: visualResult.dna,
      tailoredResume: {
        adaptationNotes: Array.isArray(parsed.tailoringNotes) ? parsed.tailoringNotes.map(String) : [],
        highlight: header.highlight,
        oneLineIntro: header.oneLineIntro,
        projects,
        markdown,
        html,
      },
      evidence,
      outreach: {
        bossGreeting: String(parsed.bossGreeting || "").trim(),
        coldEmailSubject: String(parsed.coldEmailSubject || `${role} - ${header.name}`).trim(),
        coldEmailBody: String(parsed.coldEmailBody || "").trim(),
        applyChannel: jdUrl || platform,
        greetingSteps: Array.isArray(parsed.greetingSteps)
          ? parsed.greetingSteps.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
          : [],
        applySteps: Array.isArray(parsed.applySteps)
          ? parsed.applySteps.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
          : [],
      },
      packageReady: true,
      stage: "saved",
      notes: "",
      savedAt: now,
      updatedAt: now,
      syncedProfileAt: draft.profileUpdatedAt,
      huntQuery: `${platform} · ${company} ${role}`,
    });
    draft.offerOrder.unshift(offerId);
  });

  const createdOffer = updated.offers.get(offerId);
  if (!createdOffer) {
    return NextResponse.json({ error: "导入岗位保存失败，请重试。" }, { status: 500 });
  }
  return patchResponse(
    { action: "upsert_offer", offer: projectClientOffer(createdOffer, { includeBody: true }) },
    updated.profileUpdatedAt,
    access.workspaceCookie,
    { offerId },
  );
  } catch (err) {
    speculativeAbort.abort();
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    if (isTimeoutError(err)) {
      return NextResponse.json({ error: "模型响应超时，请稍后重试。" }, { status: 504 });
    }
    throw err;
  } finally {
    speculativeAbort.cleanup();
    releaseRunSlot();
  }
}
