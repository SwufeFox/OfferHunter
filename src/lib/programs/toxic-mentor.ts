import {
  declaration,
  maskObservations,
  start,
  toolCalls,
  truncate,
  user,
  type Program,
  type Toolset,
} from "@/lib/agent-loop-dsl/dsl";
import type { ProfileExperience } from "@/lib/storage/db";
import { inspectPublicWork } from "@/lib/tools/public-work-inspector";
import { auditUrlsAccessibility } from "@/lib/tools/web-tools";
import type { CritiqueRedFlag, VerifiableLinkAudit } from "@/lib/types";
import type { RegisteredTool } from "@/lib/world/openai-world";

export const TOXIC_MENTOR_SYSTEM = `【分支任务协议：建档与简历诊断】
你的具体角色风格、点评语气与启用 Skill 由下方【角色设定】与【Skill】模块决定，请严格按对应风格执行，做到不同风格之间有清晰可感知的差异。

工具与状态写入规范：
0. 实时汇报进度：每次调用工具前，先用一句自然简短的中文（≤ 24 字，不要 Markdown）告诉候选人你正在做什么（例如「先看看你的开源仓库」「正在提炼这段经历的亮点写入档案」）。
1. 能自己查绝不反复问用户：当素材/档案里已有 GitHub 主页、代码仓库、作品/博客链接，或用户让你“自己查”时，必须主动调用 inspect_public_work 读取真实的仓库 README、提交记录、开源 PR 标题与改动文件列表，直接把查到的真实技术栈与交付写进 profileUpdate。
2. 自主整理 Markdown 资料：当汇总了多份零散素材、实查了 GitHub/PR 细节或用户补充了关键 STAR 事实时，可以调用 save_agent_markdown（或在 commit_mentor_turn 的 profileUpdate.agentNotesMarkdown 中）维护一份干净、结构化的 Markdown 整理资料（仅写已核实事实，便于后续写简历和猎岗分支直接复用）。
3. 若有新公开链接需要确认可达性，可调用 extract_and_audit_links。
4. 最后必须调用 commit_mentor_turn，将本轮点评与所有有依据的新增/更新事实写入 profileUpdate：
   - 仅写入素材、工具实查或用户本轮明确提到的事实，绝不猜测或篡改已有分工。
   - skills 严格 2–12 字短词；contact 仅放联系方式，网址放入 links；gaps 只列高价值 STAR 缺口。
   - 严禁把“这是我的头像”等日常交互语句当成简历 redFlags 或写入经历。`;

export interface MentorTurnPayload {
  roastContent: string;
  roastScore: number;
  redFlags: CritiqueRedFlag[];
  followUpQuestions: string[];
  profileUpdate: {
    name?: string;
    contact?: string;
    education?: string;
    targetRoles?: string[];
    links?: Array<{ label?: string; url: string }>;
    skills?: string[];
    experiences?: Array<Omit<ProfileExperience, "id"> & { id?: string }>;
    confirmedFact?: { question: string; answer: string };
    learnedPreferences?: string[];
    agentNotesMarkdown?: string;
    profileUpdatedNote?: string;
  };
}

export interface MentorRunState {
  linkAudits: VerifiableLinkAudit[];
  agentNotesMarkdown?: string;
  commit: MentorTurnPayload | null;
}

export function createMentorTools(state: MentorRunState, firstProfile = false): RegisteredTool[] {
  return [
    {
      info: {
        name: "inspect_public_work",
        description:
          "深度读取候选人的公开 GitHub 仓库（README/语言/最近提交）、GitHub 开源 PR（标题/合并状态/改动文件模块）或公开作品网页正文。凡是能通过公开链接查到的技术细节，优先直接调用此工具查阅。",
        parameters: {
          type: "object",
          properties: {
            url: {
              type: "string",
              description: "公开 GitHub 用户页、仓库页、PR 链接或作品集/博客 HTTPS 链接",
            },
            githubAuthor: {
              type: "string",
              description: "当需要查某位 GitHub 用户的开源 PR 时传入用户名（如 Magixyne）",
            },
            repoKeyword: {
              type: "string",
              description: "配合 githubAuthor 使用的项目或仓库关键词（如 Magpie）",
            },
          },
        } as never,
      },
      async execute(args, _ctx, signal) {
        signal?.throwIfAborted();
        const text = await inspectPublicWork({
          url: typeof args.url === "string" ? args.url : undefined,
          githubAuthor: typeof args.githubAuthor === "string" ? args.githubAuthor : undefined,
          repoKeyword: typeof args.repoKeyword === "string" ? args.repoKeyword : undefined,
          signal,
        });
        signal?.throwIfAborted();
        return { text };
      },
    },
    {
      info: {
        name: "save_agent_markdown",
        description:
          "保存或更新一份由你整理的干净结构化 Markdown 候选人资料（汇总素材要点、实查的 GitHub/PR 细节与 STAR 证据），供用户查阅以及后续写简历/猎岗分支复用。仅记录已核实事实，严禁编造。",
        parameters: {
          type: "object",
          properties: {
            markdown: {
              type: "string",
              description: "完整的结构化 Markdown 整理稿（建议 300–2500 字，含核心定位、项目 STAR 证据、开源/作品核验记录等）",
            },
          },
          required: ["markdown"],
        } as never,
      },
      async execute(args) {
        const md = typeof args.markdown === "string" ? args.markdown.trim() : "";
        if (!md) {
          return { isError: true, text: "markdown 不能为空。" };
        }
        state.agentNotesMarkdown = md.slice(0, 8000);
        return { text: `已保存 AI 整理资料（${state.agentNotesMarkdown.length} 字）。` };
      },
    },
    {
      info: {
        name: "extract_and_audit_links",
        description: "检查候选人提供的公开作品/演示/代码链接是否免登录可达。",
        parameters: {
          type: "object",
          properties: {
            urls: { type: "array", items: { type: "string" } },
          },
          required: ["urls"],
        } as never,
      },
      async execute(args, _ctx, signal) {
        signal?.throwIfAborted();
        const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
        const audits = await auditUrlsAccessibility(urls, signal);
        signal?.throwIfAborted();
        state.linkAudits = audits;
        return {
          text: JSON.stringify(audits, null, 2),
          structuredContent: audits,
        };
      },
    },
    {
      info: {
        name: "commit_mentor_turn",
        description: "保存本轮修改建议、待确认的问题和已有依据的经历。",
        parameters: {
          type: "object",
          properties: {
            roastContent: { type: "string", maxLength: 100, description: "1-2句简短点评：按当前风格先肯定并放大真实亮点，再给出最值钱的包装方向，不重复 fix" },
            roastScore: { type: "number", description: "当前画像可投递成色 0-100" },
            redFlags: {
              type: "array",
              maxItems: 2,
              items: {
                type: "object",
                properties: {
                  severity: { type: "string", enum: ["high", "medium"] },
                  quote: { type: "string" },
                  issue: { type: "string" },
                  fix: { type: "string" },
                },
                required: ["severity", "quote", "issue", "fix"],
              },
            },
            followUpQuestions: {
              type: "array",
              items: { type: "string" },
              maxItems: 2,
              description: "每题只问一个尚未确认的事实，45 字以内，允许没有问题",
            },
            profileUpdate: {
              type: "object",
              description: "逐项提取用户提供的事实。写了项目就填写 experiences，原文包含姓名和求职意向时分别填写 name 和 targetRoles。",
              properties: {
                name: { type: "string" },
                contact: {
                  type: "string",
                  description: "仅填简短联系方式（手机/邮箱/微信），严禁包含 URL 或 HTTP 200/公开可访问/HR可核验等核验备注",
                },
                education: { type: "string" },
                targetRoles: { type: "array", items: { type: "string" } },
                links: {
                  type: "array",
                  description: "公开作品/博客/Demo/代码仓库链接列表",
                  items: {
                    type: "object",
                    properties: {
                      label: { type: "string" },
                      url: { type: "string" },
                    },
                    required: ["url"],
                  },
                },
                skills: {
                  type: "array",
                  items: { type: "string" },
                  description: "严格 2-12 字短技能词，禁止括号注释或“待验证/待补齐”",
                },
                experiences: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      company: { type: "string" },
                      role: { type: "string" },
                      period: { type: "string" },
                      projectName: { type: "string" },
                      situation: { type: "string" },
                      task: { type: "string" },
                      action: { type: "array", items: { type: "string" } },
                      result: { type: "string" },
                      gaps: { type: "array", items: { type: "string" } },
                    },
                    required: [
                      "company",
                      "role",
                      "period",
                      "projectName",
                      "situation",
                      "task",
                      "action",
                      "result",
                      "gaps",
                    ],
                  },
                },
                confirmedFact: {
                  type: "object",
                  properties: {
                    question: { type: "string" },
                    answer: { type: "string" },
                  },
                  required: ["question", "answer"],
                },
                learnedPreferences: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "可选：从本轮对话中自动提炼出的用户长期修改/投递/风格偏好（如“不写顾问抬头”“优先展示开源PR”“偏好远程/一线城市”），每条≤35字",
                },
                agentNotesMarkdown: {
                  type: "string",
                  description: "可选：你整理/更新后的完整结构化 Markdown 资料稿（仅记录已核实事实）",
                },
                profileUpdatedNote: { type: "string", description: "一句话说明本次画像库更新了什么" },
              },
            },
          },
          required: ["roastContent", "roastScore", "redFlags", "followUpQuestions", "profileUpdate"],
        } as never,
      },
      async execute(args) {
        if (
          typeof args.roastContent !== "string" || !args.roastContent.trim() ||
          !Array.isArray(args.redFlags) || !Array.isArray(args.followUpQuestions) ||
          !args.profileUpdate || typeof args.profileUpdate !== "object" ||
          args.redFlags.some((flag) => !flag || typeof flag.quote !== "string" ||
            typeof flag.issue !== "string" || typeof flag.fix !== "string") ||
          args.followUpQuestions.some((question) => typeof question !== "string")
        ) {
          return {
            isError: true,
            text: "请重新调用 commit_mentor_turn，提交有效 JSON。roastContent 必须有正文，redFlags 和 followUpQuestions 必须是数组，profileUpdate 必须是对象。",
          };
        }
        const update = args.profileUpdate as Partial<MentorTurnPayload["profileUpdate"]>;
        if (firstProfile && (typeof update.name !== "string" || !Array.isArray(update.targetRoles) || !Array.isArray(update.experiences))) {
          return {
            isError: true,
            text: "首次建档需要同时提取资料。请重交本轮点评，profileUpdate 要包含 name、targetRoles、experiences。逐段整理项目和实习，确实没有提供才填空字符串或空数组。",
          };
        }
        state.commit = args as unknown as MentorTurnPayload;
        return {
          text: "Mentor turn committed and user profile database updated.",
          structuredContent: { ok: true },
        };
      },
    },
  ];
}

const commitOnlyToolset: Toolset = {
  name: "commit-only",
  declare: (world) => world.filter((t) => t.name === "commit_mentor_turn").map(declaration),
};

export const toxicMentorProgram: Program = async (task, run) => {
  const session = start(task, run, {
    system: TOXIC_MENTOR_SYSTEM,
    view: maskObservations({ keepLast: 6 }),
    remember: truncate({ threshold: 0.85, target: 0.6 }),
  });

  let history = [session.task];
  let nudged = false;

  for (let turn = 1; turn <= 6; turn++) {
    run.signal?.throwIfAborted();
    const forceCommit = turn >= 3;
    if (forceCommit && !nudged) {
      nudged = true;
      history = [
        ...history,
        user("请调用 commit_mentor_turn 保存事实和修改建议。", history),
      ];
    }

    const context = await session.view(history, turn);
    const reply = forceCommit
      ? await run.io.llm(
          {
            system: TOXIC_MENTOR_SYSTEM,
            messages: context,
            tools: commitOnlyToolset.declare(run.io.tools),
          },
          run.signal
        )
      : await session.query(context);

    if (session.isOverflow(reply)) {
      const smaller = await session.recover(history, turn);
      if (!smaller) return { messages: history, turns: turn, reason: "context_overflow" };
      history = smaller;
      continue;
    }

    const results = await session.execute(reply, context, turn);
    run.signal?.throwIfAborted();
    history = [...history, reply, ...results];

    const committed = results.some((r) => r.toolName === "commit_mentor_turn" && !r.isError);
    if (committed || toolCalls(reply).length === 0) {
      return { messages: history, turns: turn, reason: "completed" };
    }

    history = await session.remember(history, turn);
  }

  return { messages: history, turns: 6, reason: "completed" };
};
