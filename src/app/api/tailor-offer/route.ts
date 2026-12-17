import { NextResponse } from "next/server";
import { forkOpenAIMessages } from "@/lib/llm-session";
import { indexResumeSources, materialLimits } from "@/lib/resume-evidence";
import { guardApiRequest } from "@/lib/security/access";
import { readStore, updateStore } from "@/lib/storage/db";
import { storeResponse } from "@/lib/storage/store-http";
import {
  renderOfferHunterHtml,
  renderOfferHunterMarkdown,
} from "@/lib/templates/offerhunter-renderer";
import { inspectEmployerWebsite, neutralAesthetic } from "@/lib/tools/employer-vision";
import type { TailoredProject } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 120;

const TAILOR_OFFER_PROMPT = `为指定公司和岗位定制投递包（简历 + Boss 打招呼话术 + 冷邮件 + 匹配分析）。
硬性规则：
1. 只从根会话的素材与档案中精选最相关的 2–3 段经历，严禁编造经历、数据、上线状态或把团队成果归给个人。
2. 保留原始分工（参与/负责/主导/独立完成不可互换）。
3. 打招呼第一人称 2–3 句（目标方向 + 一件硬核交付 + 一个具体问题）；邮件简短直白。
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
  "greetingSteps": ["针对这家公司的具体打招呼步骤1（平台/找谁/怎么发）", "步骤2", "步骤3"],
  "coldEmailSubject": "邮件主题",
  "coldEmailBody": "邮件正文",
  "applySteps": ["针对这家公司的具体投递简历步骤1（官网/内推/冷邮件顺序与细节）", "步骤2", "步骤3"]
}`;

export async function POST(req: Request) {
  const access = guardApiRequest(req, { rateLimit: "ai" });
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

  // Optionally inspect employer website in parallel with nothing blocking
  const aesthetic =
    target.companyUrl && !target.aestheticDna.liveInspected
      ? await inspectEmployerWebsite(target.companyUrl).catch(() =>
          neutralAesthetic(target.companyUrl, "使用标准清爽排版"),
        )
      : target.aestheticDna;

  const childPrompt = [
    `【当前分支任务：单家公司定制投递包】\n${TAILOR_OFFER_PROMPT}`,
    `目标公司：${target.company}`,
    `目标岗位：${target.role}`,
    `来源类型：${target.sourceKind === "posting" ? "真实在招岗位" : "潜在公司线索"}`,
    `岗位摘要/线索说明：${target.jdHighlights.join("；") || "无额外摘要"}`,
  ].join("\n\n");

  const upstream = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    signal: req.signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: modelId,
      temperature: 0.3,
      max_tokens: maxTokens,
      response_format: { type: "json_object" },
      messages: forkOpenAIMessages(db, childPrompt),
    }),
  });

  if (!upstream.ok) {
    return NextResponse.json(
      { error: `定制生成失败（HTTP ${upstream.status}），请重试。` },
      { status: 502 },
    );
  }

  const data = (await upstream.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = (data.choices?.[0]?.message?.content ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const s = raw.indexOf("{");
  const e = raw.lastIndexOf("}");
  if (s < 0 || e <= s) {
    return NextResponse.json({ error: "模型未返回有效定制内容，请重试。" }, { status: 422 });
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
    return NextResponse.json({ error: "定制内容解析失败，请重试。" }, { status: 422 });
  }

  const header = {
    name: db.profile.name || "候选人",
    highlight: (parsed.candidateHighlight || `${target.role} 候选人`).trim(),
    contact: db.profile.contact,
    targetRole: target.role,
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

  const html = renderOfferHunterHtml({ header, projects, aesthetic });
  const markdown = renderOfferHunterMarkdown({ header, projects });
  const evidence = indexResumeSources(db, materialLimits.hunt).snapshot(markdown);

  const updated = await updateStore(wid, (draft) => {
    const rec = draft.offers.find((o) => o.id === offerId);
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
      coldEmailSubject: String(parsed.coldEmailSubject || `${target.role} - ${header.name}`).trim(),
      coldEmailBody: String(parsed.coldEmailBody || "").trim(),
      applyChannel: target.sourceUrl || target.companyUrl || "官网直投",
      greetingSteps: Array.isArray(parsed.greetingSteps)
        ? parsed.greetingSteps.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
        : [],
      applySteps: Array.isArray(parsed.applySteps)
        ? parsed.applySteps.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
        : [],
    };
    rec.updatedAt = Date.now();
  });

  return storeResponse({ workspaceId: wid, session: access.session, request: req, db: updated });
}
