import { NextResponse } from "next/server";
import {
  combineAbortSignal,
  createRouteAbortController,
  getLlmStreamTimeoutMs,
  isTimeoutError,
} from "@/lib/abort-signal";
import { AGENT_SKILLS } from "@/lib/agents/skills";
import { buildLlmHeaders, forkOpenAIMessages } from "@/lib/llm-session";
import { indexResumeSources, materialLimits } from "@/lib/resume-evidence";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import { guardApiRequest } from "@/lib/security/access";
import { acquireRunSlot, buildRunSlotBusyResponse } from "@/lib/security/rate-limit";
import { recordBetaTokenUsage, type LlmUsagePayload } from "@/lib/security/beta-budget";
import { projectClientOffer, projectClientResume, readStore, updateStoreScoped } from "@/lib/storage/db";

export const runtime = "nodejs";
export const maxDuration = 90;

const AI_EDIT_SYSTEM_TASK = `【分支任务：AI-Native 简历定向精修】
请严格按照用户的修改指令，直接改写当前简历的 Markdown 正文，只输出修改后的完整 Markdown（从「# 姓名」开始），不要输出任何解释或代码块包裹。

${AGENT_SKILLS.PACKAGING}

${AGENT_SKILLS.CURATION}

底线：
1. 只做用户指令要求的调整（如精简篇幅、强化技术深度、转译为产品/业务视角、改写为地道英文、调整某段项目等），保留未要求改动部分的真实事实与原始分工。
2. 严禁虚构经历、指标或链接。`;

function cleanResumeMarkdown(raw: string): string {
  let nextMd = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = nextMd.match(/^```(?:markdown|md)?\s*([\s\S]*?)```$/i);
  if (fenced?.[1]) nextMd = fenced[1].trim();
  return nextMd;
}

export async function POST(req: Request) {
  const access = await guardApiRequest(req, { rateLimit: "ai" });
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

  const releaseRunSlot = acquireRunSlot(wid);
  if (!releaseRunSlot) {
    return buildRunSlotBusyResponse(access.workspaceCookie);
  }

  const baseMd = (body.currentMarkdown ?? rec.markdown).trim();
  const childPrompt = [
    AI_EDIT_SYSTEM_TASK,
    `目标岗位：${rec.targetRole}`,
    `用户修改指令：${instruction}`,
    `当前简历 Markdown：\n${baseMd}`,
  ].join("\n\n");

  const routeAbort = createRouteAbortController(req.signal);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      routeAbort.abort();
      releaseRunSlot();
    },
    async start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // stream closed
        }
      };

      try {
        const upstream = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          signal: combineAbortSignal(getLlmStreamTimeoutMs(), routeAbort.signal),
          headers: buildLlmHeaders(apiKey, wid),
          body: JSON.stringify({
            model: modelId,
            stream: true,
            stream_options: { include_usage: true },
            temperature: 0.25,
            max_tokens: maxTokens,
            messages: forkOpenAIMessages(db, childPrompt),
          }),
        });

        if (!upstream.ok || !upstream.body) {
          send("error", { error: `AI 精修失败（HTTP ${upstream.status}），请重试。` });
          return;
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = "";
        let fullText = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const lines = sseBuf.split("\n");
          sseBuf = lines.pop() ?? "";

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const json = JSON.parse(payload) as {
                choices?: Array<{ delta?: { content?: string } }>;
                usage?: LlmUsagePayload;
              };
              if (json.usage) recordBetaTokenUsage(json.usage);
              const delta = json.choices?.[0]?.delta?.content;
              if (delta) {
                fullText += delta;
                send("delta", { text: delta });
              }
            } catch {
              // ignore partial chunk
            }
          }
        }

        if (routeAbort.signal.aborted) return;

        const nextMd = cleanResumeMarkdown(fullText);
        if (!nextMd || nextMd.length < 60) {
          send("error", { error: "模型未返回有效简历正文，请重试。" });
          return;
        }

        const evidence = indexResumeSources(db, materialLimits.builder).snapshot(nextMd);
        const now = Date.now();

        const updated = await updateStoreScoped(
          wid,
          { branches: ["profile"], resumeIds: [resumeId] },
          (draft) => {
            const target = draft.generatedResumes.get(resumeId);
            if (!target) return;
            target.markdown = nextMd;
            target.evidence = evidence;
            target.syncedProfileAt = draft.profile!.updatedAt;
            target.html = buildResumeDocumentHtml(nextMd, {
              title: `${target.targetRole} - 定制简历`,
              avatarUrl: draft.profile?.avatarUrl,
              customCss: target.customCss,
            });
            // Bidirectional sync back to linked offer in 投递
            if (target.sourceOfferId) {
              const linkedOffer = draft.offers.get(target.sourceOfferId);
              if (linkedOffer) {
                linkedOffer.tailoredResume.markdown = nextMd;
                linkedOffer.tailoredResume.html = target.html;
                linkedOffer.evidence = evidence;
                linkedOffer.updatedAt = now;
                linkedOffer.syncedProfileAt = draft.profile!.updatedAt;
              }
            }
            // Feed concise editing preference back to profile
            const pref = `简历精修偏好：${instruction.slice(0, 50)}`;
            const prev = (draft.profile!.preferences ?? []).filter((p) => p !== pref);
            draft.profile!.preferences = [...prev, pref].slice(-12);
          },
          {
            resolveExtraScope: (current) => {
              const sourceOfferId = current.generatedResumes.get(resumeId)?.sourceOfferId;
              return sourceOfferId ? { offerIds: [sourceOfferId] } : null;
            },
          },
        );

        const editedRec = updated.generatedResumes.get(resumeId);
        const linkedOffer = editedRec?.sourceOfferId
          ? updated.offers.get(editedRec.sourceOfferId)
          : undefined;
        send("done", {
          ...(editedRec
            ? {
                patch: {
                  action: "edit_resume",
                  resume: projectClientResume(editedRec),
                  ...(linkedOffer
                    ? { linkedOffer: projectClientOffer(linkedOffer, { includeBody: true }) }
                    : {}),
                  preferences: updated.profile?.preferences ?? [],
                },
                updatedAt: updated.profileUpdatedAt,
              }
            : {}),
          markdown: nextMd,
        });
      } catch (err) {
        if (!routeAbort.signal.aborted && !req.signal.aborted) {
          const message = isTimeoutError(err)
            ? "模型响应超时，请稍后重试。"
            : err instanceof Error
              ? err.message
              : "AI 精修中断，请重试。";
          send("error", { error: message });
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
