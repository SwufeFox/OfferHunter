import { createRouteAbortController, isTimeoutError } from "@/lib/abort-signal";
import { guard, type Event } from "@/lib/agent-loop-dsl/dsl";
import { buildMentorPersonaBlock, resolveMentorTone } from "@/lib/agents/skills";
import {
  buildCandidateBasePrefix,
  buildDynamicStateSnapshot,
  UNIFIED_BASE_SYSTEM,
} from "@/lib/llm-session";
import {
  createMentorTools,
  TOXIC_MENTOR_SYSTEM,
  toxicMentorProgram,
  type MentorRunState,
} from "@/lib/programs/toxic-mentor";
import { resolveMaterialImageUrl } from "@/lib/avatar-placeholder";
import { guardApiRequest } from "@/lib/security/access";
import { acquireRunSlot, buildRunSlotBusyResponse } from "@/lib/security/rate-limit";
import { projectClientProfile, readStore, updateStoreScoped } from "@/lib/storage/db";
import { recordTelemetryEvent } from "@/lib/telemetry/events";
import type { ProgressStepEvent, RunSummary } from "@/lib/types";
import { createOpenAIWorld } from "@/lib/world/openai-world";

export const runtime = "nodejs";
export const maxDuration = 180;

const URL_REGEX = /https?:\/\/[^\s,，;；)）\]】"'<>]+/gi;

function normalizeUrlKey(rawUrl: string): string {
  return rawUrl.trim().replace(/[.,。，;；)）\]】]+$/, "").replace(/\/+$/, "").toLowerCase();
}

function buildLinkLabel(url: string, provided?: string): string {
  const cleanProvided = (provided ?? "").trim();
  if (cleanProvided && !/^https?:\/\//i.test(cleanProvided) && cleanProvided.length <= 44) {
    return cleanProvided;
  }
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const pathPart = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : "";
    const ghPr = host === "github.com" ? pathPart.match(/^\/[^/]+\/([^/]+)\/pull\/(\d+)/i) : null;
    if (ghPr) return `${ghPr[1]} PR #${ghPr[2]}`;
    const ghRepo = host === "github.com" ? pathPart.match(/^\/([^/]+)\/([^/]+)$/) : null;
    if (ghRepo) return `${ghRepo[1]}/${ghRepo[2]}`;
    return `${host}${pathPart}`.slice(0, 56);
  } catch {
    return url.slice(0, 56);
  }
}

function sanitizeContactAndExtractLinks(rawContact: string): {
  contact: string;
  extractedLinks: Array<{ label: string; url: string }>;
} {
  const extractedLinks: Array<{ label: string; url: string }> = [];
  const seenUrls = new Set<string>();

  const withoutUrls = rawContact.replace(URL_REGEX, (match) => {
    const cleanedUrl = match.replace(/[.,。，;；)）\]】]+$/, "");
    const key = normalizeUrlKey(cleanedUrl);
    if (cleanedUrl && !seenUrls.has(key)) {
      seenUrls.add(key);
      extractedLinks.push({
        label: buildLinkLabel(cleanedUrl),
        url: cleanedUrl,
      });
    }
    return " ";
  });

  // Strip parenthetical verification / HTTP meta-commentary
  const withoutMetaParens = withoutUrls.replace(
    /[（(][^）)]*(?:HTTP\s*\d+|公开可访问|可访问|可核验|HR|招聘方|复核|免登录|可达|已验证|待核验|待验证|实测)[^）)]*[）)]/gi,
    " "
  );

  // Split into contact tokens and drop verification noise or dangling URL labels
  const parts = withoutMetaParens
    .split(/[|｜/／,，;；\n·•]+/)
    .map((part) =>
      part
        .replace(
          /(?:均|已)?(?:公开)?可访问|HTTP\s*\d{3}|(?:HR|招聘方)(?:可直接|可)?核验|复核(?:通过|正常|成功)?|免登录(?:可)?(?:访问|查看|达)|链接(?:可)?(?:达|访问)|待核验|待验证/gi,
          ""
        )
        .replace(/^(?:链接|网址|作品集(?:链接)?|个人主页|主页|博客|GitHub|Portfolio)\s*[:：]?\s*$/i, "")
        .replace(/[:：]\s*$/, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((part) => part.length >= 2 && !/^[()（）[\]【】\-—_]+$/.test(part));

  const uniqueParts: string[] = [];
  const seenParts = new Set<string>();
  for (const part of parts) {
    const key = part.toLowerCase();
    if (!seenParts.has(key)) {
      seenParts.add(key);
      uniqueParts.push(part);
    }
  }

  return {
    contact: uniqueParts.join(" · ").slice(0, 80),
    extractedLinks,
  };
}

function sanitizeSkillList(skills: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of skills) {
    const cleaned = String(raw ?? "")
      .trim()
      .replace(/^[-•·\d.、\s]+/, "")
      .replace(/[（(][^）)]*[）)]/g, "")
      .replace(/^(?:熟练掌握|熟练使用|熟悉|精通|掌握|了解)\s*/g, "")
      .trim();
    if (cleaned.length < 2 || cleaned.length > 12) continue;
    if (/待验证|待补齐|待补充|待核验|不可|暂无|未知|NULL|HTTP\s*\d/i.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
    if (out.length >= 10) break;
  }
  return out;
}

function sanitizeFollowUpQuestions(questions: string[]): string[] {
  const out: string[] = [];
  for (const raw of questions) {
    const cleaned = String(raw ?? "")
      .trim()
      .replace(/^(?:Q\d+|\d+[.)、]|[-•·])\s*/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || out.includes(cleaned)) continue;
    out.push(cleaned);
    if (out.length >= 3) break;
  }
  return out;
}

function upsertProfileLink(
  links: Array<{ label: string; url: string; reachable?: boolean }>,
  incoming: { label?: string; url: string; reachable?: boolean }
) {
  const cleanedUrl = incoming.url.trim().replace(/[.,。，;；)）\]】]+$/, "");
  if (!/^https?:\/\//i.test(cleanedUrl)) return;
  const key = normalizeUrlKey(cleanedUrl);
  const existing = links.find((l) => normalizeUrlKey(l.url) === key);
  if (existing) {
    if (typeof incoming.reachable === "boolean") {
      existing.reachable = incoming.reachable;
    }
    if (incoming.label && !existing.label) {
      existing.label = buildLinkLabel(cleanedUrl, incoming.label);
    }
  } else {
    links.push({
      label: buildLinkLabel(cleanedUrl, incoming.label),
      url: cleanedUrl,
      ...(typeof incoming.reachable === "boolean" ? { reachable: incoming.reachable } : {}),
    });
  }
}

function toStep(e: Event): ProgressStepEvent | null {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const timestamp = Date.now();
  if (e.type === "llm") {
    const blocks = Array.isArray(e.res.content) ? e.res.content : [];
    const textPart = blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join(" ")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (textPart) {
      return {
        id,
        timestamp,
        status: "running",
        label: textPart.slice(0, 64),
      };
    }
    const firstCall = blocks.find((b) => b.type === "toolCall");
    if (firstCall && firstCall.type === "toolCall") {
      const name = firstCall.name;
      const args = (firstCall.arguments ?? {}) as Record<string, unknown>;
      if (name === "inspect_public_work") {
        const target =
          typeof args.url === "string"
            ? `查看 ${args.url.replace(/^https?:\/\//, "").slice(0, 38)}…`
            : typeof args.githubAuthor === "string"
              ? `查看 GitHub（${args.githubAuthor}）…`
              : "查看公开作品…";
        return { id, timestamp, status: "running", label: target };
      }
      if (name === "save_agent_markdown") {
        return { id, timestamp, status: "running", label: "整理结构化资料笔记…" };
      }
      if (name === "extract_and_audit_links") {
        return { id, timestamp, status: "running", label: "检查公开链接可达性…" };
      }
      if (name === "commit_mentor_turn") {
        return { id, timestamp, status: "running", label: "写入档案并生成回复…" };
      }
    }
    return null;
  }
  if (e.type === "tool") {
    if (e.call.name === "inspect_public_work") {
      const target =
        typeof e.call.arguments?.githubAuthor === "string"
          ? `已查阅 GitHub（${e.call.arguments.githubAuthor}${e.call.arguments.repoKeyword ? ` / ${e.call.arguments.repoKeyword}` : ""}）`
          : typeof e.call.arguments?.url === "string"
            ? `已读取 ${e.call.arguments.url.replace(/^https?:\/\//, "").slice(0, 38)}`
            : "已读取公开作品";
      return {
        id,
        timestamp,
        status: e.res.isError ? "error" : "done",
        label: target,
        badge: "查阅",
      };
    }
    if (e.call.name === "save_agent_markdown") {
      return {
        id,
        timestamp,
        status: e.res.isError ? "error" : "done",
        label: "已整理资料笔记",
        badge: "整理",
      };
    }
    if (e.call.name === "extract_and_audit_links") {
      return {
        id,
        timestamp,
        status: e.res.isError ? "error" : "done",
        label: "已核验公开链接",
        badge: "链接",
      };
    }
    if (e.call.name === "commit_mentor_turn") {
      return {
        id,
        timestamp,
        status: "done",
        label: "已更新个人档案",
        badge: "已入库",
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
    userMessage?: string;
    answeringQuestion?: string;
    tone?: "mild" | "sharp" | "roast";
    relatedOffer?: { id: string; company: string; role: string };
  };

  const userMessage = (body.userMessage ?? "").trim();
  const currentDb = await readStore(wid);
  const enabledMaterials = currentDb.materials.filter((m) => m.enabled);

  if (!userMessage && enabledMaterials.length === 0) {
    return new Response(JSON.stringify({ error: "请先上传素材或输入内容。" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim() || "";
  const baseUrl = process.env.OPENAI_BASE_URL?.trim() || "http://127.0.0.1:3425/v1";
  const modelId = process.env.LLM_MODEL?.trim() || "minimax-code/MiniMax-M3.1-Flash";
  const contextWindow = Number(process.env.LLM_CONTEXT_WINDOW || 128_000);
  const maxTokens = Number(process.env.LLM_MAX_TOKENS || 16_384);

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
        event: "mentor_started",
        meta: { materials: enabledMaterials.length, hasMessage: Boolean(userMessage) },
      });
      const state: MentorRunState = { linkAudits: [], commit: null };
      const firstProfile = !currentDb.profile.name && !currentDb.profile.experiences.length;
      const tools = createMentorTools(state, firstProfile);

      try {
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
          fuel: 20,
          emit(e) {
            const step = toStep(e);
            if (step) send("trace", step);
          },
        });

        send("trace", {
          id: "start",
          timestamp: Date.now(),
          status: "running",
          label: "正在整理经历…",
          badge: "分析中",
        } satisfies ProgressStepEvent);

        const tone = resolveMentorTone(body.tone);
        const recentDialog = currentDb.dialog
          .slice(-6)
          .map((m) => `${m.role === "user" ? "用户" : "导师"}：${m.content}`)
          .join("\n");

        const relatedOfferNote = body.relatedOffer
          ? `【关联目标岗位上下文】候选人正在围绕「${body.relatedOffer.company} · ${body.relatedOffer.role}」补齐经验缺口或明确边界，请优先把有价值的补充沉淀进档案与 agentNotesMarkdown，并把用户表达的取舍/偏好提炼到 profileUpdate.learnedPreferences。`
          : "";

        // Layer 2 (Dynamic State + Persona Skill + Turn Input) placed AFTER cached Layer 0+1 prefix
        const taskPrompt = [
          buildDynamicStateSnapshot(currentDb),
          TOXIC_MENTOR_SYSTEM,
          buildMentorPersonaBlock(tone),
          relatedOfferNote,
          recentDialog ? `最近对话记录：\n${recentDialog}` : "",
          firstProfile
            ? "首次建档。如果素材或用户本轮输入里包含个人资料/经历，请提取姓名、求职意向和每段经历写入 profileUpdate；如果用户尚未提供具体经历（例如请求你先提问或引导），请勿编造任何字段（留空字符串或空数组），直接友好回应并在 followUpQuestions 提出 2–3 个具体易答的问题。"
            : "",
          body.answeringQuestion
            ? `用户正在回答你上一轮的追问「${body.answeringQuestion}」：\n${userMessage}`
            : userMessage
              ? `用户本轮输入：\n${userMessage}`
              : "请结合根会话素材与最新档案，按当前角色风格给出最值得优化的建议。",
        ]
          .filter(Boolean)
          .join("\n\n");

        const result = await toxicMentorProgram(taskPrompt, {
          io,
          window: contextWindow,
          signal: routeAbort.signal,
        });

        if (routeAbort.signal.aborted) return;

        if (!state.commit) {
          throw new Error("导师本轮未成功写入画像，请再试一次。");
        }

        const commit = state.commit;
        const now = Date.now();
        const patchedFields = new Set<string>();

        const wantsAvatarLookup = /头像|证件照|简历照/.test(userMessage);
        const updated = await updateStoreScoped(
          wid,
          { branches: ["profile", "dialog"], allMaterials: wantsAvatarLookup },
          (draft) => {
            const profile = draft.profile!;
            const dialog = draft.dialog!;
            if (wantsAvatarLookup) {
              const imgMat = [...draft.materials.values()].find(
                (m) => m.enabled && m.format === "image" && m.dataUrl,
              );
              const resolvedAvatar = resolveMaterialImageUrl(imgMat?.dataUrl, profile.avatarUrl);
              if (resolvedAvatar) {
                profile.avatarUrl = resolvedAvatar;
                patchedFields.add("avatarUrl");
              }
            }
            const u = commit.profileUpdate ?? {};
            if (u.name && u.name.trim() !== profile.name) {
              profile.name = u.name.trim();
              patchedFields.add("name");
            }

            const rawContact = u.contact ?? profile.contact;
            if (rawContact) {
              const prevContact = profile.contact;
              const prevLinksCount = profile.links.length;
              const { contact, extractedLinks } = sanitizeContactAndExtractLinks(rawContact);
              profile.contact = contact;
              for (const link of extractedLinks) {
                upsertProfileLink(profile.links, link);
              }
              if (u.contact && contact !== prevContact) patchedFields.add("contact");
              if (profile.links.length > prevLinksCount) patchedFields.add("links");
            }

            if (u.education && u.education.trim() !== profile.education) {
              profile.education = u.education.trim();
              patchedFields.add("education");
            }
            if (Array.isArray(u.targetRoles) && u.targetRoles.length > 0) {
              const prevLen = profile.targetRoles.length;
              profile.targetRoles = [
                ...new Set([...profile.targetRoles, ...u.targetRoles.map((r) => r.trim()).filter(Boolean)]),
              ].slice(0, 6);
              if (profile.targetRoles.length > prevLen) patchedFields.add("targetRoles");
            }
            if (Array.isArray(u.links) && u.links.length > 0) {
              const prevLinksCount = profile.links.length;
              for (const link of u.links) {
                if (link?.url) {
                  upsertProfileLink(profile.links, {
                    label: link.label,
                    url: link.url,
                  });
                }
              }
              if (profile.links.length > prevLinksCount) patchedFields.add("links");
            }
            if (Array.isArray(u.skills) && u.skills.length > 0) {
              const prevSkills = profile.skills.join("|");
              profile.skills = sanitizeSkillList([...u.skills, ...profile.skills]);
              if (profile.skills.join("|") !== prevSkills) patchedFields.add("skills");
            } else if (profile.skills.length > 0) {
              profile.skills = sanitizeSkillList(profile.skills);
            }
            if (Array.isArray(u.experiences) && u.experiences.length > 0) {
              patchedFields.add("experiences");
              for (const exp of u.experiences) {
                const idx = profile.experiences.findIndex(
                  (e) =>
                    e.projectName.toLowerCase() === exp.projectName.toLowerCase() ||
                    (e.company.toLowerCase() === exp.company.toLowerCase() &&
                      e.role.toLowerCase() === exp.role.toLowerCase())
                );
                const normalized = {
                  id: idx >= 0 ? profile.experiences[idx]!.id : `exp-${now}-${Math.random().toString(36).slice(2, 6)}`,
                  company: exp.company,
                  role: exp.role,
                  period: exp.period,
                  projectName: exp.projectName,
                  situation: exp.situation,
                  task: exp.task,
                  action: Array.isArray(exp.action) ? exp.action : [String(exp.action ?? "")],
                  result: exp.result,
                  gaps: Array.isArray(exp.gaps) ? exp.gaps : [],
                };
                if (idx >= 0) profile.experiences[idx] = normalized;
                else profile.experiences.push(normalized);
              }
            }
            if (state.linkAudits.length > 0) {
              for (const la of state.linkAudits) {
                if (!la.url) continue;
                upsertProfileLink(profile.links, {
                  label: la.label,
                  url: la.url,
                  reachable: la.status === "reachable",
                });
              }
            }
            const fact = body.answeringQuestion && userMessage
              ? { question: body.answeringQuestion, answer: userMessage }
              : u.confirmedFact;
            if (fact?.answer) {
              const q = fact.question.trim();
              const a = fact.answer.trim();
              const dupIdx = profile.facts.findIndex(
                (f) => f.question.trim() === q && f.answer.trim() === a,
              );
              if (dupIdx === -1) {
                profile.facts.push({
                  id: `fact-${now}`,
                  question: q,
                  answer: a,
                  addedAt: now,
                });
                patchedFields.add("facts");
              }
            }

            if (Array.isArray(u.learnedPreferences) && u.learnedPreferences.length > 0) {
              const cleanedPrefs = u.learnedPreferences
                .map((p) => String(p ?? "").trim().slice(0, 80))
                .filter(Boolean);
              if (cleanedPrefs.length > 0) {
                const prevLen = (profile.preferences ?? []).length;
                const merged = [...(profile.preferences ?? [])];
                for (const p of cleanedPrefs) {
                  if (!merged.includes(p)) merged.push(p);
                }
                profile.preferences = merged.slice(-12);
                if (profile.preferences.length > prevLen) patchedFields.add("preferences");
              }
            }

            const nextAgentMd = (state.agentNotesMarkdown ?? u.agentNotesMarkdown ?? "").trim();
            if (nextAgentMd && nextAgentMd !== profile.agentNotesMarkdown) {
              profile.agentNotesMarkdown = nextAgentMd.slice(0, 8000);
              patchedFields.add("agentNotesMarkdown");
            }

            if (userMessage) {
              dialog.push({
                id: `msg-u-${now}`,
                role: "user",
                content: body.answeringQuestion
                  ? `「${body.answeringQuestion}」\n${userMessage}`
                  : userMessage,
                timestamp: now,
              });
            }

            dialog.push({
              id: `msg-m-${now + 1}`,
              role: "mentor",
              content: commit.roastContent,
              timestamp: now + 1,
              roastScore: commit.roastScore,
              redFlags: commit.redFlags?.slice(0, 2),
              followUpQuestions: sanitizeFollowUpQuestions(commit.followUpQuestions ?? []),
              profileUpdatedNote: u.profileUpdatedNote,
              ...(body.relatedOffer ? { relatedOffer: body.relatedOffer } : {}),
            });
            draft.dialog = dialog.slice(-30);
          },
        );

        const summary: RunSummary = {
          turns: result.turns,
          durationMs: Date.now() - startedAt,
        };

        send("trace", {
          id: "done",
          timestamp: Date.now(),
          status: "done",
          label: `画像完整度 ${updated.profile!.completeness}%`,
          badge: "完成",
        } satisfies ProgressStepEvent);

        send("result", {
          patch: {
            action: "mentor_turn",
            profile: projectClientProfile(updated.profile!),
            dialog: updated.dialog!,
          },
          updatedAt: updated.profileUpdatedAt,
          summary,
        });
        if (patchedFields.size > 0) {
          void recordTelemetryEvent({
            workspaceId: wid,
            event: "profile_patch_created",
            meta: {
              fieldsCount: patchedFields.size,
              fields: [...patchedFields].slice(0, 6).join(","),
              completeness: updated.profile!.completeness,
              experiences: updated.profile!.experiences.length,
            },
          });
        }
        void recordTelemetryEvent({
          workspaceId: wid,
          event: "mentor_completed",
          meta: {
            durationMs: summary.durationMs,
            turns: summary.turns,
            completeness: updated.profile!.completeness,
            patched: patchedFields.size > 0,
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
            event: "mentor_error",
            meta: { durationMs: Date.now() - startedAt, message: message.slice(0, 100) },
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
