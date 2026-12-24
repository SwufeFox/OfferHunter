import { NextResponse } from "next/server";
import {
  combineAbortSignal,
  createRouteAbortController,
  getLlmStreamTimeoutMs,
  getLlmTurnTimeoutMs,
  isTimeoutError,
} from "@/lib/abort-signal";
import { createDesignStreamStageScanner } from "@/lib/design-resume-stream";
import { buildLlmHeaders } from "@/lib/llm-session";
import { guardApiRequest, isWebsiteCaptureSupported } from "@/lib/security/access";
import { acquireRunSlot, buildRunSlotBusyResponse } from "@/lib/security/rate-limit";
import { recordBetaTokenUsage, type LlmUsagePayload } from "@/lib/security/beta-budget";
import { hydrateAvatarHtml } from "@/lib/avatar-placeholder";
import { buildResumeDocumentHtml, sanitizeResumeCss } from "@/lib/resume-html";
import { projectClientResume, readStoreKeys, resolveWorkspaceBlob, updateStoreScoped } from "@/lib/storage/db";
import { patchResponse } from "@/lib/storage/store-http";
import { recordTelemetryEvent } from "@/lib/telemetry/events";
import { captureWebsite, renderResumeForVisualCheck } from "@/lib/tools/website-capture";

export const runtime = "nodejs";
export const maxDuration = 120;

const DESIGNER_SYSTEM_PROMPT = `你是顶尖的平面与 A4 简历排版设计师。根据用户想要的视觉风格（即使是“奶龙”“赛博朋克”“彻底抽象化”等脑洞风格，也要提炼出高级、好玩且文字清晰可读的配色、圆角、排版和装饰语言），为固定语义 HTML 撰写覆盖 CSS。

可用选择器（严禁虚构其他 class）：
.resume-sheet / .resume-header / .resume-header-main / h1.resume-name / p.resume-highlight / ul.resume-meta (li.meta-contact, .meta-links, .meta-intro, .meta-edu) / img.resume-avatar / main.resume-body / section.resume-section / h2.section-heading / article.exp-item / .exp-head (h3.exp-title, span.exp-context) / ul.exp-bullets / li.bullet-row[data-key="背景"|"我的职责"|"行动"|"结果"] (strong.bullet-key, span.bullet-text)

设计准则：
1. 必须鲜明体现用户要求的风格与大胆度，善用配色、渐变、CSS Grid 分栏、圆角、边框、阴影、字体层级与留白。
2. 严禁排版崩坏：
   - 注意部分 li.bullet-row（如嵌套的“行动”子条目）不含 strong.bullet-key，如果对 li.bullet-row 用两列 Grid，必须写 li.bullet-row:has(> strong.bullet-key)，绝不能把没有 label 的普通 li 挤进 80px 窄列里竖排换行！
   - 若用户要求“纯黑白灰无彩色”，必须覆盖所有链接 a、强调字和边框的颜色，严禁残留浏览器默认蓝色下划线或蓝色边框。
   - 严禁在 ::before / ::after 里捏造无关的品牌名或英文水印（如 SSPAI 等）。
3. 保证正文清晰可读（对比度 ≥ 4.5:1），保留 @page { size: A4; } 与 @media print { print-color-adjust: exact; }。
4. 禁止 @import 与外部 url(...)；字体仅用系统/中文字体栈。

必须严格按以下顺序流式输出（不要输出多余解释）：
先输出 3 行与该风格紧密相关的简短有趣设计步骤（每行 ≤ 18 字），再输出 1 行总结，最后输出 CSS 代码块：
STAGE: 步骤一（结合用户风格写具体有趣的动作）
STAGE: 步骤二
STAGE: 步骤三
NOTE: 15-30字中文概括本套视觉特点
\`\`\`css
/* 完整有效的 CSS 规则 */
\`\`\``;

function extractHttpsUrl(text: string): string | null {
  const match = text.match(/https:\/\/[^\s,，;；)）\]】"'<>]+/i);
  if (!match) return null;
  const url = match[0].replace(/[.,。，;；)）\]】]+$/, "");
  return URL.canParse(url) ? url : null;
}

function extractCssAndNote(rawText: string): { designNote: string; css: string } {
  const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const noteMatch = cleaned.match(/^(?:NOTE|设计说明|说明)\s*[:：]\s*(.+)$/im);
  const defaultNote = (noteMatch?.[1] ?? "已按你的视觉语言定制排版").trim().slice(0, 80);

  // 1. Complete fenced ```css ... ```
  const closedFence = cleaned.match(/```(?:css)?\s*([\s\S]*?)```/i);
  if (closedFence?.[1]?.trim()) {
    return { designNote: defaultNote, css: closedFence[1].trim() };
  }

  // 2. Unclosed fenced ```css ... (recovers cleanly if model hit token limit)
  const openFence = cleaned.match(/```(?:css)?\s*([\s\S]+)$/i);
  if (openFence?.[1]?.trim()) {
    const partial = openFence[1].trim();
    const lastBrace = partial.lastIndexOf("}");
    return {
      designNote: defaultNote,
      css: lastBrace > 0 ? partial.slice(0, lastBrace + 1) : partial,
    };
  }

  // 3. JSON fallback
  const jsonStart = cleaned.indexOf("{");
  const jsonEnd = cleaned.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1)) as {
        designNote?: string;
        css?: string;
      };
      if (typeof parsed.css === "string" && parsed.css.trim()) {
        return {
          designNote: String(parsed.designNote ?? defaultNote).trim().slice(0, 80),
          css: parsed.css.trim(),
        };
      }
    } catch {
      // fall through
    }
  }

  // 4. Raw CSS fallback
  const cssStart = cleaned.search(/(?:@page\b|\.(?:resume-|exp-|section-heading|bullet-))/);
  if (cssStart >= 0) {
    const rawCss = cleaned.slice(cssStart);
    const lastBrace = rawCss.lastIndexOf("}");
    return {
      designNote: defaultNote,
      css: lastBrace > 0 ? rawCss.slice(0, lastBrace + 1) : rawCss,
    };
  }

  return { designNote: "", css: "" };
}

export async function POST(req: Request) {
  const access = await guardApiRequest(req, { rateLimit: "ai" });
  if (!access.ok) return access.response;
  const wid = access.workspaceId;

  const body = (await req.json().catch(() => ({}))) as {
    resumeId?: string;
    prompt?: string;
    boldness?: "restrained" | "balanced" | "bold" | "editorial";
    action?: "design" | "reset";
  };

  const resumeId = (body.resumeId ?? "").trim();
  if (!resumeId) {
    return NextResponse.json({ error: "缺少简历版本 ID。" }, { status: 400 });
  }

  const loaded = await readStoreKeys(wid, { branches: ["profile"], resumeIds: [resumeId] });
  const targetResume = loaded.generatedResumes.get(resumeId);
  if (!targetResume) {
    return NextResponse.json({ error: "未找到对应的简历版本。" }, { status: 404 });
  }

  if (body.action === "reset") {
    const updated = await updateStoreScoped(
      wid,
      { branches: ["profile"], resumeIds: [resumeId] },
      (draft) => {
        const rec = draft.generatedResumes.get(resumeId);
        if (!rec) return;
        rec.customCss = undefined;
        rec.visualBrief = undefined;
        rec.designNote = undefined;
        rec.html = buildResumeDocumentHtml(rec.markdown, {
          title: `${rec.targetRole} - 定制简历`,
          avatarUrl: draft.profile?.avatarUrl,
        });
        if (rec.sourceOfferId) {
          const linkedOffer = draft.offers.get(rec.sourceOfferId);
          if (linkedOffer) {
            linkedOffer.tailoredResume.html = rec.html;
            linkedOffer.updatedAt = Date.now();
          }
        }
      },
      {
        resolveExtraScope: (current) => {
          const sourceOfferId = current.generatedResumes.get(resumeId)?.sourceOfferId;
          return sourceOfferId ? { offerIds: [sourceOfferId] } : null;
        },
      },
    );
    const resetRec = updated.generatedResumes.get(resumeId);
    const linkedOffer = resetRec?.sourceOfferId
      ? updated.offers.get(resetRec.sourceOfferId)
      : undefined;
    if (!resetRec) {
      return NextResponse.json({ error: "未找到对应的简历版本。" }, { status: 404 });
    }
    return patchResponse(
      {
        action: "update_resume_design",
        resume: projectClientResume(resetRec),
        ...(linkedOffer
          ? {
              linkedOfferId: linkedOffer.id,
              linkedOfferHtml: linkedOffer.tailoredResume.html,
              linkedOfferUpdatedAt: linkedOffer.updatedAt,
            }
          : {}),
      },
      updated.profileUpdatedAt,
      access.workspaceCookie,
      { css: "", designNote: "" },
    );
  }

  const prompt = (body.prompt ?? "").trim();
  if (!prompt) {
    return NextResponse.json({ error: "请输入想要定制的视觉风格或参考官网地址。" }, { status: 400 });
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim() || "";
  const baseUrl = (process.env.OPENAI_BASE_URL?.trim() || "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
  const textModel = process.env.LLM_MODEL?.trim() || "minimax-code/MiniMax-M3.1-Flash";
  const visionModel = process.env.VISION_MODEL?.trim() || textModel;
  const maxTokens = Math.max(16_384, Number(process.env.LLM_MAX_TOKENS || 16_384));

  if (!apiKey) {
    return NextResponse.json({ error: "服务端未配置模型密钥。" }, { status: 500 });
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

      try {
        const refUrl = extractHttpsUrl(prompt);
        let captured: Awaited<ReturnType<typeof captureWebsite>> | null = null;
        if (refUrl && isWebsiteCaptureSupported()) {
          send("trace", { stage: `正在读取参考官网 ${new URL(refUrl).hostname}…` });
          try {
            captured = await captureWebsite(refUrl, routeAbort.signal);
          } catch (err) {
            if (routeAbort.signal.aborted) throw err;
            captured = null;
          }
        }

        const boldnessMap: Record<string, string> = {
          restrained: "克制稳妥（极简留白、ATS 友好、极少装饰）",
          balanced: "讲究平衡（清晰视觉层级、适度强调色与精致排版）",
          bold: "有态度（鲜明品牌感，可大胆使用深色页首、网格分栏或对比色）",
          editorial: "放飞实验（高级杂志/海报级视觉张力、独特配色与强对比排版）",
        };
        const boldnessDesc = boldnessMap[body.boldness ?? "balanced"] ?? boldnessMap.balanced;

        const textLines = [
          `目标岗位：${targetResume.targetRole}`,
          `视觉大胆度：${boldnessDesc}`,
          `用户视觉需求：${prompt}`,
          targetResume.customCss
            ? `当前已有 CSS（若用户在微调则在此基础上改，若换全新风格则重写）：\n${targetResume.customCss.slice(0, 3000)}`
            : "",
          captured
            ? `参考官网 ${captured.inspectedUrl} 浏览器实测样式：${JSON.stringify(captured.styles)}`
            : refUrl
              ? `参考官网：${refUrl}`
              : "",
        ]
          .filter(Boolean)
          .join("\n\n");

        const userContent = captured
          ? [
              {
                type: "text" as const,
                text: `${textLines}\n\n请直接以附带的官网原始截图视觉为第一依据，防止风格偏移。`,
              },
              ...captured.images.slice(0, 3).map((img) => ({
                type: "image_url" as const,
                image_url: { url: `data:image/jpeg;base64,${img.toString("base64")}` },
              })),
            ]
          : textLines;

        const upstream = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          signal: combineAbortSignal(getLlmStreamTimeoutMs(), routeAbort.signal),
          headers: buildLlmHeaders(apiKey, wid),
          body: JSON.stringify({
            model: captured ? visionModel : textModel,
            stream: true,
            stream_options: { include_usage: true },
            temperature: 0.45,
            max_tokens: maxTokens,
            messages: [
              { role: "system", content: DESIGNER_SYSTEM_PROMPT },
              { role: "user", content: userContent },
            ],
          }),
        });

        if (!upstream.ok || !upstream.body) {
          throw new Error(`视觉定制接口返回 HTTP ${upstream.status}`);
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = "";
        const textChunks: string[] = [];
        const stageScanner = createDesignStreamStageScanner();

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
              if (!delta) continue;
              textChunks.push(delta);

              // Stream AI-generated STAGE lines to the frontend immediately
              for (const stage of stageScanner.push(delta)) {
                send("trace", { stage });
              }
            } catch {
              // ignore partial SSE JSON chunk
            }
          }
        }

        const fullText = textChunks.join("");
        const parsed = extractCssAndNote(fullText);
        let cleanCss = sanitizeResumeCss(parsed.css);
        if (!cleanCss) {
          throw new Error("未能提取到有效 CSS 样式，请换个描述再试一次。");
        }
        const designNote = parsed.designNote || "已按你的视觉语言定制排版";

        // Visual Self-Inspection & Auto-Repair Loop: render the actual A4 HTML,
        // inspect DOM layout + screenshot with Vision model, and auto-fix any broken layout.
        if (isWebsiteCaptureSupported() && !routeAbort.signal.aborted) {
          send("trace", { stage: "正在渲染 A4 成品并视觉质检…" });
          const resolvedAvatarUrl = await resolveWorkspaceBlob(wid, loaded.profile?.avatarUrl);
          const candidateHtml = hydrateAvatarHtml(
            buildResumeDocumentHtml(targetResume.markdown, {
              title: `${targetResume.targetRole} - 定制简历`,
              avatarUrl: resolvedAvatarUrl,
              customCss: cleanCss,
            }),
            resolvedAvatarUrl,
          );
          const check = await renderResumeForVisualCheck(candidateHtml, routeAbort.signal);
          if (check && !routeAbort.signal.aborted) {
            const diagLines = [
              `页面渲染高度：${check.diagnostics.pageHeightPx}px（标准 A4 单页约 1123px）`,
              check.diagnostics.horizontalOverflow ? "⚠️ 检测到水平溢出滚动条" : "水平宽度正常",
              check.diagnostics.crushedElements.length > 0
                ? `⚠️ 检测到窄列挤压竖排文字：${check.diagnostics.crushedElements.map((c) => `<${c.tag}> 仅宽 ${c.width}px「${c.sample}…」`).join("；")}`
                : "未检测到窄列文字挤压",
            ].join("\n");

            try {
              const reviewRes = await fetch(`${baseUrl}/chat/completions`, {
                method: "POST",
                signal: combineAbortSignal(getLlmTurnTimeoutMs(), routeAbort.signal),
                headers: buildLlmHeaders(apiKey, wid),
                body: JSON.stringify({
                  model: visionModel,
                  temperature: 0.2,
                  max_tokens: 12_000,
                  messages: [
                    {
                      role: "system",
                      content: `你是严格的 A4 简历视觉质检总监。你会看到一份刚渲染出来的简历成品截图、DOM 几何检测报告以及对应的 CSS。
请检查以下 4 项：
1. 是否有文字被挤进窄列竖排换行、重叠、裁切或水平溢出；
2. 是否有未请求的伪元素乱入文字/水印；
3. 颜色、链接、分隔线是否严格符合用户风格需求（如要求纯黑白灰就不允许残留默认蓝链接/蓝线）；
4. 整体视觉是否干净专业、可读性强。

判定规则：
- 若成品干净无明显硬伤，只回复四个字母：PASS
- 若发现任何问题，直接输出修复后的完整 \`\`\`css ... \`\`\` 代码块（不要输出多余解释）。`,
                    },
                    {
                      role: "user",
                      content: [
                        {
                          type: "text",
                          text: `用户风格需求：${prompt}\n视觉大胆度：${boldnessDesc}\n\nDOM 几何检测报告：\n${diagLines}\n\n当前 CSS：\n\`\`\`css\n${cleanCss}\n\`\`\`\n\n请对照下方成品渲染截图质检；有问题则输出修复后的完整 CSS，无问题回复 PASS。`,
                        },
                        {
                          type: "image_url",
                          image_url: { url: `data:image/jpeg;base64,${check.screenshotBase64}` },
                        },
                      ],
                    },
                  ],
                }),
              });

              if (reviewRes.ok) {
                const reviewData = (await reviewRes.json()) as {
                  choices?: Array<{ message?: { content?: string } }>;
                  usage?: LlmUsagePayload;
                };
                recordBetaTokenUsage(reviewData.usage);
                const reviewText = (reviewData.choices?.[0]?.message?.content ?? "")
                  .replace(/<think>[\s\S]*?<\/think>/gi, "")
                  .trim();
                if (reviewText && !/^PASS\b/i.test(reviewText)) {
                  const repaired = sanitizeResumeCss(extractCssAndNote(reviewText).css);
                  if (repaired.length >= 120) {
                    send("trace", { stage: "质检发现排版瑕疵，已自动精修…" });
                    cleanCss = repaired;
                  }
                }
              }
            } catch (err) {
              if (routeAbort.signal.aborted) throw err;
              // Keep initial cleanCss if visual review times out
            }
          }
        }

        if (routeAbort.signal.aborted) return;

        const updated = await updateStoreScoped(
          wid,
          { branches: ["profile"], resumeIds: [resumeId] },
          (draft) => {
            const rec = draft.generatedResumes.get(resumeId);
            if (!rec) return;
            rec.visualBrief = prompt.slice(0, 200);
            rec.customCss = cleanCss;
            rec.designNote = designNote;
            rec.html = buildResumeDocumentHtml(rec.markdown, {
              title: `${rec.targetRole} - 定制简历`,
              avatarUrl: draft.profile?.avatarUrl,
              customCss: cleanCss,
            });
            // Bidirectional live sync: push new visual CSS HTML back to linked offer in 投递
            if (rec.sourceOfferId) {
              const linkedOffer = draft.offers.get(rec.sourceOfferId);
              if (linkedOffer) {
                linkedOffer.tailoredResume.html = rec.html;
                linkedOffer.updatedAt = Date.now();
              }
            }
            // Feed visual style preference back to profile so future agents respect it
            const prefEntry = `视觉风格偏好：${prompt.slice(0, 60)}`;
            const existing = (draft.profile!.preferences ?? []).filter(
              (p) => !p.startsWith("视觉风格偏好："),
            );
            draft.profile!.preferences = [...existing, prefEntry].slice(-12);
          },
          {
            resolveExtraScope: (current) => {
              const sourceOfferId = current.generatedResumes.get(resumeId)?.sourceOfferId;
              return sourceOfferId ? { offerIds: [sourceOfferId] } : null;
            },
          },
        );

        void recordTelemetryEvent({
          workspaceId: wid,
          event: "website_style_succeeded",
          meta: { hasUrl: Boolean(refUrl), captured: Boolean(captured) },
        });

        const designedRec = updated.generatedResumes.get(resumeId);
        const linkedOffer = designedRec?.sourceOfferId
          ? updated.offers.get(designedRec.sourceOfferId)
          : undefined;
        send("result", {
          ...(designedRec
            ? {
                patch: {
                  action: "update_resume_design",
                  resume: projectClientResume(designedRec),
                  ...(linkedOffer
                    ? {
                        linkedOfferId: linkedOffer.id,
                        linkedOfferHtml: linkedOffer.tailoredResume.html,
                        linkedOfferUpdatedAt: linkedOffer.updatedAt,
                      }
                    : {}),
                  preferences: updated.profile?.preferences ?? [],
                },
                updatedAt: updated.profileUpdatedAt,
              }
            : {}),
          css: cleanCss,
          designNote,
        });
      } catch (err) {
        if (!routeAbort.signal.aborted && !req.signal.aborted) {
          const message = isTimeoutError(err)
            ? "模型响应超时，请稍后重试。"
            : err instanceof Error
              ? err.message
              : "视觉定制失败，请重试。";
          void recordTelemetryEvent({
            workspaceId: wid,
            event: "website_style_failed",
            meta: { reason: message.slice(0, 100) },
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
