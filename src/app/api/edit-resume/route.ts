import { NextResponse } from "next/server";
import { AGENT_SKILLS } from "@/lib/agents/skills";
import { forkOpenAIMessages } from "@/lib/llm-session";
import { indexResumeSources, materialLimits } from "@/lib/resume-evidence";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import { guardApiRequest } from "@/lib/security/access";
import { readStore, updateStore } from "@/lib/storage/db";

export const runtime = "nodejs";
export const maxDuration = 90;

const AI_EDIT_SYSTEM_TASK = `【分支任务：AI-Native 简历定向精修】
请严格按照用户的修改指令，直接改写当前简历的 Markdown 正文，只输出修改后的完整 Markdown（从「# 姓名」开始），不要输出任何解释或代码块包裹。

${AGENT_SKILLS.PACKAGING}

${AGENT_SKILLS.CURATION}

底线：
1. 只做用户指令要求的调整（如精简篇幅、强化技术深度、转译为产品/业务视角、改写为地道英文、调整某段项目等），保留未要求改动部分的真实事实与原始分工。
2. 严禁虚构经历、指标或链接。`;

export async function POST(req: Request) {
  const access = guardApiRequest(req, { rateLimit: "ai" });
  if (!access.ok) return access.response;
  const wid = access.workspaceId;

  const body = (await req.json().catch(() => ({}))) as {
    resumeId?: string;
    instruction?: string;
    currentMarkdown?: string;
  };

  const resumeId = (body.resumeId ?? "").trim();
  const instruction = (body.instruction ?? "").trim().slice(0, 400);
  if (!resumeId || !instruction) {
    return NextResponse.json({ error: "请输入具体的修改指令。" }, { status: 400 });
  }

  const db = await readStore(wid);
  const rec = db.generatedResumes.find((r) => r.id === resumeId);
  if (!rec) {
    return NextResponse.json({ error: "未找到该简历版本。" }, { status: 404 });
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim() || "";
  const baseUrl = (process.env.OPENAI_BASE_URL?.trim() || "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
  const modelId = process.env.LLM_MODEL?.trim() || "minimax-code/MiniMax-M3.1-Flash";
  const maxTokens = Math.max(8192, Number(process.env.LLM_MAX_TOKENS || 16_384));

  if (!apiKey) {
    return NextResponse.json({ error: "服务端未配置模型密钥。" }, { status: 500 });
  }

  const baseMd = (body.currentMarkdown ?? rec.markdown).trim();
  const childPrompt = [
    AI_EDIT_SYSTEM_TASK,
    `目标岗位：${rec.targetRole}`,
    `用户修改指令：${instruction}`,
    `当前简历 Markdown：\n${baseMd}`,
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
      temperature: 0.25,
      max_tokens: maxTokens,
      messages: forkOpenAIMessages(db, childPrompt),
    }),
  });

  if (!upstream.ok) {
    return NextResponse.json(
      { error: `AI 精修失败（HTTP ${upstream.status}），请重试。` },
      { status: 502 },
    );
  }

  const data = (await upstream.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  let nextMd = (data.choices?.[0]?.message?.content ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const fenced = nextMd.match(/^```(?:markdown|md)?\s*([\s\S]*?)```$/i);
  if (fenced?.[1]) nextMd = fenced[1].trim();

  if (!nextMd || nextMd.length < 60) {
    return NextResponse.json({ error: "模型未返回有效简历正文，请重试。" }, { status: 422 });
  }

  const evidence = indexResumeSources(db, materialLimits.builder).snapshot(nextMd);
  const now = Date.now();

  const updated = await updateStore(wid, (draft) => {
    const target = draft.generatedResumes.find((r) => r.id === resumeId);
    if (!target) return;
    target.markdown = nextMd;
    target.evidence = evidence;
    target.syncedProfileAt = draft.profile.updatedAt;
    target.html = buildResumeDocumentHtml(nextMd, {
      title: `${target.targetRole} - 定制简历`,
      avatarUrl: draft.profile.avatarUrl,
      customCss: target.customCss,
    });
    // Bidirectional sync back to linked offer in 投递
    if (target.sourceOfferId) {
      const linkedOffer = draft.offers.find((o) => o.id === target.sourceOfferId);
      if (linkedOffer) {
        linkedOffer.tailoredResume.markdown = nextMd;
        linkedOffer.tailoredResume.html = target.html;
        linkedOffer.evidence = evidence;
        linkedOffer.updatedAt = now;
        linkedOffer.syncedProfileAt = draft.profile.updatedAt;
      }
    }
    // Feed concise editing preference back to profile
    const pref = `简历精修偏好：${instruction.slice(0, 50)}`;
    const prev = (draft.profile.preferences ?? []).filter((p) => p !== pref);
    draft.profile.preferences = [...prev, pref].slice(-12);
  });

  const res = NextResponse.json(
    { store: updated, markdown: nextMd },
    { headers: { "Cache-Control": "private, no-store" } },
  );
  if (access.workspaceCookie) res.headers.append("Set-Cookie", access.workspaceCookie);
  return res;
}
