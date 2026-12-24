import { combineAbortSignal } from "@/lib/abort-signal";
import {
  SafeUrlError,
  safeFetch,
  validateSafeUrl,
  type SafeFetchResponse,
} from "@/lib/security/safe-fetch";
import type { VerifiableLinkAudit } from "@/lib/types";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function fetchWithTimeout(
  url: string,
  timeoutMs = 6500,
  method: "GET" | "HEAD" = "GET",
  signal?: AbortSignal,
): Promise<SafeFetchResponse> {
  return safeFetch(url, {
    method,
    allowedProtocols: ["https:", "http:"],
    allowNonStandardPorts: false,
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
    },
    timeoutMs,
    maxRedirects: 3,
    maxBytes: 1_048_576,
    truncateBody: true,
    signal,
  });
}

async function fetchTextWithTimeout(
  url: string,
  timeoutMs = 4500,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; text: string }> {
  if (signal?.aborted) {
    return { ok: false, status: 0, text: "" };
  }
  try {
    const res = await safeFetch(url, {
      allowedProtocols: ["https:", "http:"],
      allowNonStandardPorts: false,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json, application/rss+xml, text/xml, text/html;q=0.9, */*;q=0.8",
      },
      timeoutMs,
      maxRedirects: 3,
      maxBytes: 1_048_576,
      truncateBody: true,
      signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch {
    return { ok: false, status: 0, text: "" };
  }
}

/**
 * Verifies whether candidate portfolio / GitHub URLs are publicly reachable
 * (OfferHunter's "作品链接无需登录即可公开查看" rule).
 */
export async function auditUrlsAccessibility(
  urls: string[],
  signal?: AbortSignal,
): Promise<VerifiableLinkAudit[]> {
  const unique = [...new Set(urls.map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u)))].slice(
    0,
    6,
  );

  if (unique.length === 0) {
    return [
      {
        url: "",
        label: "作品 / GitHub 链接",
        status: "missing",
        note: "简历中未检测到可公开点击的 GitHub、演示页或开源 PR 链接，建议在页首补齐。",
      },
    ];
  }

  return Promise.all(
    unique.map(async (url): Promise<VerifiableLinkAudit> => {
      let label = url;
      try {
        const parsed = new URL(url);
        label = parsed.hostname.replace(/^www\./, "") + (parsed.pathname !== "/" ? parsed.pathname : "");
      } catch {
        // ignore
      }

      if (signal?.aborted) {
        return {
          url,
          label,
          status: "unreachable",
          note: "请求超时或无法连接，建议确认链接地址与公开网络可访问性。",
        };
      }

      try {
        let res = await fetchWithTimeout(url, 4500, "HEAD", signal);
        if (res.status === 405 || res.status === 403 || res.status === 501) {
          await res.cancel();
          if (signal?.aborted) {
            return {
              url,
              label,
              status: "unreachable",
              note: "请求超时或无法连接，建议确认链接地址与公开网络可访问性。",
            };
          }
          res = await fetchWithTimeout(url, 4500, "GET", signal);
        }
        const status = res.status;
        const ok = res.ok;
        await res.cancel();
        if (ok) {
          return {
            url,
            label,
            status: "reachable",
            httpStatus: status,
            note: `公开可访问（HTTP ${status}），招聘方可直接核验。`,
          };
        }
        return {
          url,
          label,
          status: "unreachable",
          httpStatus: status,
          note: `返回 HTTP ${status}，请确认仓库/站点是否已设为公开或链接拼写有误。`,
        };
      } catch (err) {
        const note =
          err instanceof SafeUrlError && err.code !== "NETWORK_ERROR" && err.code !== "TIMEOUT"
            ? err.message
            : "请求超时或无法连接，建议确认链接地址与公开网络可访问性。";
        return {
          url,
          label,
          status: "unreachable",
          note,
        };
      }
    }),
  );
}

export type CompanyScale = "all" | "startup" | "bigtech";

export interface RawWebOffer {
  company: string;
  companySize?: "早期创业" | "精品小厂" | "独角兽" | "大厂";
  role: string;
  location: string;
  salary?: string;
  sector?: string;
  region?: string;
  relevance?: number;
  source: string;
  sourceKind: "posting" | "lead";
  sourceUrl: string;
  companyUrl: string;
  snippet: string;
  tags: string[];
}

type RoleDomainKey =
  | "content_ops"
  | "growth_ops"
  | "ai_pm"
  | "pm"
  | "frontend"
  | "backend"
  | "fullstack"
  | "ai_eng"
  | "data"
  | "design"
  | "marketing"
  | "qa"
  | "mobile"
  | "general";

export type CompiledTermMatcher = RegExp | string;

interface ExpandedSearchPlan {
  originalQuery: string;
  isNonEnglish: boolean;
  isInternship: boolean;
  domainKey: RoleDomainKey;
  englishQueries: string[];
  filterTerms: string[];
  filterMatchers: CompiledTermMatcher[];
}

interface CuratedCompanySeed {
  company: string;
  companySize?: "早期创业" | "精品小厂" | "独角兽" | "大厂";
  companyUrl: string;
  sourceUrl: string;
  roleTemplate: (isInternship: boolean) => string;
  snippet: string;
  sector?: string;
  region?: string;
  tags: string[];
}

const ROLE_EXPANSION_RULES: Array<{
  domainKey: RoleDomainKey;
  pattern: RegExp;
  englishQueries: string[];
  filterTerms: string[];
}> = [
  {
    domainKey: "ai_pm",
    pattern: /(?:ai|大模型|aigc|智能体|agent).{0,4}(?:产品|pm)|产品.{0,4}(?:ai|大模型|aigc)/i,
    englishQueries: ["AI product manager", "product manager"],
    filterTerms: ["ai", "product", "manager", "llm", "genai", "pm"],
  },
  {
    domainKey: "content_ops",
    pattern: /内容运营|新媒体|社媒|小红书|公众号|短视频运营|编辑|文案|达人|mcn|内容策划/i,
    englishQueries: ["content marketing", "content manager", "social media"],
    filterTerms: ["content", "editorial", "social", "media", "copywriter", "marketing", "community"],
  },
  {
    domainKey: "growth_ops",
    pattern: /产品运营|用户运营|增长运营|社区运营|活动运营|商业化运营|运营/i,
    englishQueries: ["growth operations", "community manager", "operations"],
    filterTerms: ["growth", "operations", "community", "retention", "lifecycle", "marketing"],
  },
  {
    domainKey: "pm",
    pattern: /产品经理|产品实习|产品助理|产品策划|产品/i,
    englishQueries: ["product manager", "product owner"],
    filterTerms: ["product", "manager", "owner", "roadmap", "pm"],
  },
  {
    domainKey: "frontend",
    pattern: /前端|web前端|frontend|front-end|react|vue|next\.?js|typescript/i,
    englishQueries: ["frontend engineer", "react developer"],
    filterTerms: ["frontend", "front-end", "react", "vue", "typescript", "javascript", "next", "web"],
  },
  {
    domainKey: "ai_eng",
    pattern: /ai\s*(?:工程|应用|开发|研发|实习)|算法|大模型|llm|agent|机器学习|深度学习|nlp|cv|rag|多模态|人工智能/i,
    englishQueries: ["AI engineer", "AI software engineer", "machine learning engineer"],
    filterTerms: ["ai", "ml", "machine", "learning", "llm", "agent", "python", "nlp", "engineer", "developer", "software"],
  },
  {
    domainKey: "fullstack",
    pattern: /全栈|fullstack|full-stack/i,
    englishQueries: ["fullstack engineer", "software engineer"],
    filterTerms: ["fullstack", "full-stack", "software", "engineer", "typescript", "node", "react"],
  },
  {
    domainKey: "backend",
    pattern: /后端|服务端|backend|back-end|java|golang|go开发|rust|c\+\+|node\.?js|python开发/i,
    englishQueries: ["backend engineer", "software engineer"],
    filterTerms: ["backend", "back-end", "software", "engineer", "api", "go", "java", "python", "node"],
  },
  {
    domainKey: "data",
    pattern: /数据分析|商业分析|数据科学|数分|bi|sql|数据工程/i,
    englishQueries: ["data analyst", "business analyst"],
    filterTerms: ["data", "analyst", "analytics", "business", "sql", "bi", "scientist"],
  },
  {
    domainKey: "design",
    pattern: /ui|ux|交互设计|视觉设计|产品设计|平面设计|体验设计|设计/i,
    englishQueries: ["product designer", "UI UX designer"],
    filterTerms: ["design", "designer", "ui", "ux", "figma", "product", "visual"],
  },
  {
    domainKey: "marketing",
    pattern: /市场|品牌|营销|投放|公关|pr|商务|bd|海外推广/i,
    englishQueries: ["growth marketing", "brand marketing"],
    filterTerms: ["marketing", "brand", "growth", "communications", "pr", "partnerships"],
  },
  {
    domainKey: "qa",
    pattern: /测试|测开|质量保障|qa|sdet/i,
    englishQueries: ["QA engineer", "test engineer"],
    filterTerms: ["qa", "test", "quality", "automation", "sdet"],
  },
  {
    domainKey: "mobile",
    pattern: /客户端|ios|android|移动端|flutter|react native/i,
    englishQueries: ["mobile engineer", "iOS Android developer"],
    filterTerms: ["mobile", "ios", "android", "flutter", "swift", "kotlin"],
  },
];

const CURATED_HIGH_SIGNAL_TARGETS: Record<RoleDomainKey, CuratedCompanySeed[]> = {
  content_ops: [
    {
      company: "小红书 Xiaohongshu",
      companyUrl: "https://www.xiaohongshu.com",
      sourceUrl: "https://job.xiaohongshu.com",
      roleTemplate: (intern) =>
        intern ? "内容运营实习生（社区生态方向）" : "内容运营专员（社区与创作者增长）",
      snippet:
        "负责垂类优质内容选题策划、创作者冷启动与爆款复盘；看重网感、数据归因能力（CTR/互动率/完播率）及个人公开内容作品集。",
      tags: ["内容运营", "社区增长", "选题策划", "数据复盘"],
    },
    {
      company: "哔哩哔哩 Bilibili",
      companyUrl: "https://www.bilibili.com",
      sourceUrl: "https://jobs.bilibili.com",
      roleTemplate: (intern) =>
        intern ? "内容运营实习生（知识/科技区）" : "内容运营（UP主生态与活动策划）",
      snippet:
        "策划垂类征稿活动与热门话题，联动 UP 主提升投稿活跃与播放转化；偏好有校园自媒体、B站/公众号运营实战数据的候选人。",
      tags: ["内容运营", "UP主生态", "活动策划", "新媒体"],
    },
    {
      company: "少数派 sspai",
      companyUrl: "https://sspai.com",
      sourceUrl: "https://sspai.com",
      roleTemplate: (intern) => (intern ? "新媒体与内容编辑实习生" : "内容运营与专题编辑"),
      snippet:
        "围绕效率工具、AI 应用与数字生活方式产出高质量选题与专题栏目；强调文字审美、结构化表达和独立策展能力。",
      tags: ["内容编辑", "科技媒体", "效率工具", "专题策划"],
    },
  ],
  growth_ops: [
    {
      company: "飞书 Feishu",
      companyUrl: "https://www.feishu.cn",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "产品运营实习生（效率协作与AI）" : "用户增长与产品运营"),
      snippet:
        "搭建用户分层触达、最佳实践模板生态与活动转化漏斗，通过留存与活跃数据迭代运营策略；看重逻辑清晰与项目闭环能力。",
      tags: ["产品运营", "用户增长", "漏斗分析", "SaaS"],
    },
    {
      company: "腾讯 Tencent",
      companyUrl: "https://www.tencent.com",
      sourceUrl: "https://careers.tencent.com",
      roleTemplate: (intern) => (intern ? "用户运营实习生" : "产品运营（校招）"),
      snippet: "负责核心产品新功能冷启动、用户调研与社群活跃机制设计，用 A/B 实验验证转化提升。",
      tags: ["用户运营", "A/B测试", "活动运营", "数据分析"],
    },
    {
      company: "美团 Meituan",
      companyUrl: "https://www.meituan.com",
      sourceUrl: "https://zhaopin.meituan.com",
      roleTemplate: (intern) => (intern ? "增长运营实习生" : "商业化与增长运营"),
      snippet:
        "拆解拉新、首单转化与复购核心指标，结合 SQL/Excel 数据洞察落地策略优化，看重务实执行与量化结果。",
      tags: ["增长运营", "SQL", "指标拆解", "本地生活"],
    },
  ],
  ai_pm: [
    {
      company: "月之暗面 Kimi",
      companyUrl: "https://www.kimi.com",
      sourceUrl: "https://www.moonshot.cn",
      roleTemplate: (intern) => (intern ? "AI 产品经理实习生" : "AI 产品经理（大模型应用）"),
      snippet:
        "定义大模型对话、长文本与 Agent 工作流产品体验，构建评测集并协同算法迭代效果；极度看重 AI 原生直觉与真实 Demo 作品。",
      tags: ["AI产品", "大模型", "Prompt/Eval", "Agent"],
    },
    {
      company: "MiniMax",
      companyUrl: "https://www.minimaxi.com",
      sourceUrl: "https://www.minimaxi.com",
      roleTemplate: (intern) =>
        intern ? "AI 产品实习生（多模态/Agent）" : "AI 产品经理（多模态与开放平台）",
      snippet:
        "深入多模态模型与开发者平台场景，完成需求抽象、竞品拆解与核心指标验证，偏好动手搭过 AI 应用的候选人。",
      tags: ["AI产品", "多模态", "开放平台", "产品拆解"],
    },
    {
      company: "扣子 Coze（字节跳动）",
      companyUrl: "https://www.coze.cn",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "AI 产品经理实习生（Bot/Workflow）" : "AI 平台产品经理"),
      snippet: "负责低代码 AI Agent 编排工具与插件生态产品设计，提升开发者搭建效率与模板分发转化。",
      tags: ["AI产品", "Workflow", "开发者生态", "字节跳动"],
    },
  ],
  pm: [
    {
      company: "飞书 Feishu",
      companyUrl: "https://www.feishu.cn",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "产品经理实习生" : "产品经理（协作与效率套件）"),
      snippet: "抽象高频办公痛点并推进跨研发/设计团队落地，看重结构化思考、原型表达与上线后的数据复盘。",
      tags: ["产品经理", "B端/效率", "需求分析", "原型设计"],
    },
    {
      company: "美团 Meituan",
      companyUrl: "https://www.meituan.com",
      sourceUrl: "https://zhaopin.meituan.com",
      roleTemplate: (intern) => (intern ? "产品经理实习生（到店/履约）" : "产品经理（校招）"),
      snippet: "围绕交易转化与履约效率进行全链路问题定位与功能迭代，注重业务理解深度与清晰归因。",
      tags: ["产品经理", "交易链路", "数据分析", "C端"],
    },
    {
      company: "腾讯 Tencent",
      companyUrl: "https://www.tencent.com",
      sourceUrl: "https://careers.tencent.com",
      roleTemplate: (intern) => (intern ? "产品策划/产品经理实习生" : "产品经理（校招）"),
      snippet: "负责亿级用户场景下的体验打磨与新功能探索，重视用户同理心、交互细节与独立项目经历。",
      tags: ["产品经理", "用户体验", "C端产品", "校招"],
    },
  ],
  frontend: [
    {
      company: "字节跳动 ByteDance",
      companyUrl: "https://www.bytedance.com",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "Web 前端开发实习生（React/TypeScript）" : "前端开发工程师"),
      snippet:
        "负责高交互 Web 应用、AI 工作台与前端工程化建设；看重 React/TypeScript 基础、性能优化实践与可公开访问的在线作品。",
      tags: ["前端", "React", "TypeScript", "性能优化"],
    },
    {
      company: "Vercel",
      companyUrl: "https://vercel.com",
      sourceUrl: "https://vercel.com/careers",
      roleTemplate: (intern) => (intern ? "Frontend Engineering Intern" : "Frontend / Design Engineer"),
      snippet:
        "Build fast, accessible web experiences with Next.js, React, and modern design systems; values public GitHub repos and shipped live demos.",
      tags: ["Frontend", "Next.js", "TypeScript", "Design Systems"],
    },
    {
      company: "蚂蚁集团 Ant Group",
      companyUrl: "https://www.antgroup.com",
      sourceUrl: "https://talent.antgroup.com",
      roleTemplate: (intern) => (intern ? "前端研发实习生（体验技术方向）" : "前端研发工程师"),
      snippet: "参与可视化、设计系统与智能化研发平台开发，重视组件抽象能力、工程质量与开源贡献。",
      tags: ["前端", "React", "可视化", "工程化"],
    },
  ],
  backend: [
    {
      company: "字节跳动 ByteDance",
      companyUrl: "https://www.bytedance.com",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "后端研发实习生（Go/Java/Python）" : "后端研发工程师"),
      snippet:
        "负责高并发微服务架构设计与稳定性治理，看重扎实的计算机基础、数据库调优及可量化的线上性能改进。",
      tags: ["后端", "Go", "分布式", "高并发"],
    },
    {
      company: "PingCAP",
      companyUrl: "https://www.pingcap.com",
      sourceUrl: "https://www.pingcap.com/careers",
      roleTemplate: (intern) => (intern ? "基础架构/后端实习生" : "后端研发工程师（云原生/数据库）"),
      snippet:
        "参与 TiDB 云服务与分布式存储生态研发；非常看重 GitHub 开源 PR、系统调试能力与清晰技术文档。",
      tags: ["后端", "Go/Rust", "云原生", "开源"],
    },
    {
      company: "腾讯 Tencent",
      companyUrl: "https://www.tencent.com",
      sourceUrl: "https://careers.tencent.com",
      roleTemplate: (intern) => (intern ? "后台开发实习生" : "后台开发工程师"),
      snippet: "承担核心业务高可用后台服务与 API 网关建设，强调系统容灾、监控可观测性与工程规范。",
      tags: ["后端", "C++/Go", "微服务", "高可用"],
    },
  ],
  fullstack: [
    {
      company: "字节跳动 ByteDance",
      companyUrl: "https://www.bytedance.com",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "全栈研发实习生（AI 应用方向）" : "全栈开发工程师"),
      snippet:
        "端到端交付 Next.js/React 前端与 Node/Python 后端服务，快速迭代 AI 原生产品原型并上线验证。",
      tags: ["全栈", "TypeScript", "Next.js", "Node/Python"],
    },
    {
      company: "月之暗面 Kimi",
      companyUrl: "https://www.kimi.com",
      sourceUrl: "https://www.moonshot.cn",
      roleTemplate: (intern) => (intern ? "全栈工程实习生（AI 产品研发）" : "全栈工程师（大模型应用）"),
      snippet:
        "负责 Kimi Web/App 交互体验与后端流式推理编排，偏好能独立从 0 到 1 上线项目的极客型工程师。",
      tags: ["全栈", "AI应用", "TypeScript", "流式交互"],
    },
    {
      company: "Vercel",
      companyUrl: "https://vercel.com",
      sourceUrl: "https://vercel.com/careers",
      roleTemplate: (intern) =>
        intern ? "Fullstack Software Engineering Intern" : "Fullstack Software Engineer",
      snippet:
        "Ship end-to-end developer tools, AI SDK integrations, and high-throughput web infrastructure.",
      tags: ["Fullstack", "Next.js", "TypeScript", "AI SDK"],
    },
  ],
  ai_eng: [
    {
      company: "MiniMax",
      companyUrl: "https://www.minimaxi.com",
      sourceUrl: "https://www.minimaxi.com",
      roleTemplate: (intern) => (intern ? "AI 应用/Agent 研发实习生" : "AI 工程师（Agent 与推理应用）"),
      snippet:
        "构建多步 Agent 编排、工具调用评测与推理加速链路；看重 GitHub 硬核代码、评测基准设计与工程落地速度。",
      tags: ["AI工程", "Agent", "LLM", "Python/TS"],
    },
    {
      company: "DeepSeek 深度求索",
      companyUrl: "https://www.deepseek.com",
      sourceUrl: "https://www.deepseek.com",
      roleTemplate: (intern) => (intern ? "大模型工程/算法实习生" : "AI 系统与算法工程师"),
      snippet: "聚焦大模型推理优化、评测基准与高信噪比数据工程；极度重视第一性原理思考与开源复现能力。",
      tags: ["大模型", "推理优化", "算法工程", "开源"],
    },
    {
      company: "月之暗面 Kimi",
      companyUrl: "https://www.kimi.com",
      sourceUrl: "https://www.moonshot.cn",
      roleTemplate: (intern) => (intern ? "AI Agent 研发实习生" : "AI 应用工程师"),
      snippet: "围绕长上下文检索、工具调用与自动化评测系统持续优化端到端任务成功率。",
      tags: ["AI工程", "RAG", "Agent", "评测系统"],
    },
  ],
  data: [
    {
      company: "美团 Meituan",
      companyUrl: "https://www.meituan.com",
      sourceUrl: "https://zhaopin.meituan.com",
      roleTemplate: (intern) => (intern ? "商业数据分析实习生" : "商业数据分析师"),
      snippet:
        "通过 SQL/Python 拆解业务波动与实验归因，输出可落地的经营建议；看重指标体系思维与清晰结论表达。",
      tags: ["数据分析", "SQL", "Python", "实验归因"],
    },
    {
      company: "字节跳动 ByteDance",
      companyUrl: "https://www.bytedance.com",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "数据分析实习生（产品与增长）" : "数据分析师"),
      snippet: "支持推荐/内容/商业化 A/B 实验设计与异动归因分析，强调统计学基础与业务洞察闭环。",
      tags: ["数据分析", "A/B测试", "SQL", "增长分析"],
    },
    {
      company: "小红书 Xiaohongshu",
      companyUrl: "https://www.xiaohongshu.com",
      sourceUrl: "https://job.xiaohongshu.com",
      roleTemplate: (intern) => (intern ? "社区数据分析实习生" : "数据分析师（社区生态）"),
      snippet: "挖掘社区内容消费与创作者成长规律，构建核心指标看板并驱动策略迭代。",
      tags: ["数据分析", "社区指标", "Python", "商业洞察"],
    },
  ],
  design: [
    {
      company: "小红书 Xiaohongshu",
      companyUrl: "https://www.xiaohongshu.com",
      sourceUrl: "https://job.xiaohongshu.com",
      roleTemplate: (intern) => (intern ? "产品/体验设计实习生" : "体验设计师（UI/UX）"),
      snippet: "打磨社区核心创作与消费体验，重视视觉审美、设计系统规范以及有完整推导过程的作品集。",
      tags: ["UI/UX", "体验设计", "Figma", "设计系统"],
    },
    {
      company: "飞书 Feishu",
      companyUrl: "https://www.feishu.cn",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "交互/产品设计实习生" : "产品设计师"),
      snippet: "负责复杂协作工具与 AI 交互范式设计，看重信息架构清晰度与组件化落地能力。",
      tags: ["交互设计", "效率工具", "Figma", "AI交互"],
    },
    {
      company: "Figma",
      companyUrl: "https://www.figma.com",
      sourceUrl: "https://www.figma.com/careers",
      roleTemplate: (intern) => (intern ? "Product Design Intern" : "Product Designer"),
      snippet:
        "Craft intuitive creative tools and systems; values high craft, interactive prototypes, and clear design rationale.",
      tags: ["Product Design", "UI/UX", "Systems", "Prototyping"],
    },
  ],
  marketing: [
    {
      company: "小红书 Xiaohongshu",
      companyUrl: "https://www.xiaohongshu.com",
      sourceUrl: "https://job.xiaohongshu.com",
      roleTemplate: (intern) => (intern ? "品牌市场实习生" : "品牌与整合营销专员"),
      snippet: "策划破圈营销战役与社媒传播矩阵，追踪声量与转化 ROI；看重创意提案能力与真实操盘案例。",
      tags: ["品牌营销", "社媒传播", "整合营销", "ROI"],
    },
    {
      company: "影石 Insta360",
      companyUrl: "https://www.insta360.com",
      sourceUrl: "https://www.insta360.com",
      roleTemplate: (intern) => (intern ? "海外市场/社媒营销实习生" : "全球品牌营销专员"),
      snippet:
        "联动全球 KOL 与科技媒体推进新品发布传播，偏好双语表达流利、懂短视频内容爆款逻辑的候选人。",
      tags: ["海外营销", "KOL合作", "硬件出海", "品牌传播"],
    },
    {
      company: "安克创新 Anker",
      companyUrl: "https://www.anker.com",
      sourceUrl: "https://www.anker.com",
      roleTemplate: (intern) => (intern ? "市场推广与增长实习生" : "品牌营销专员（全球化）"),
      snippet: "负责消费电子新品上市推广、用户洞察与社媒投放优化，强调数据复盘与跨文化传播力。",
      tags: ["全球化营销", "消费电子", "增长投放", "用户洞察"],
    },
  ],
  qa: [
    {
      company: "字节跳动 ByteDance",
      companyUrl: "https://www.bytedance.com",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "测试开发实习生" : "测试开发工程师"),
      snippet: "建设自动化测试框架、稳定性压测与 CI 质量门禁，看重代码能力与线上故障定位思维。",
      tags: ["测开", "自动化测试", "CI/CD", "稳定性"],
    },
    {
      company: "腾讯 Tencent",
      companyUrl: "https://www.tencent.com",
      sourceUrl: "https://careers.tencent.com",
      roleTemplate: (intern) => (intern ? "质量保障/测开实习生" : "测试开发工程师"),
      snippet: "负责核心产品接口/性能自动化测试与质量度量体系建设。",
      tags: ["QA", "性能压测", "Python", "质量保障"],
    },
  ],
  mobile: [
    {
      company: "字节跳动 ByteDance",
      companyUrl: "https://www.bytedance.com",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "客户端研发实习生（iOS/Android）" : "移动端研发工程师"),
      snippet: "负责核心 App 架构演进、启动耗时与帧率优化，看重扎实原生基础与线上性能治理实践。",
      tags: ["移动端", "iOS/Android", "性能优化", "跨端"],
    },
    {
      company: "小红书 Xiaohongshu",
      companyUrl: "https://www.xiaohongshu.com",
      sourceUrl: "https://job.xiaohongshu.com",
      roleTemplate: (intern) => (intern ? "移动端开发实习生" : "iOS/Android 研发工程师"),
      snippet: "打磨信息流、音视频编辑与发布链路体验，追求丝滑交互与低崩溃率。",
      tags: ["客户端", "音视频", "流畅度优化", "App"],
    },
  ],
  general: [
    {
      company: "字节跳动 ByteDance",
      companyUrl: "https://www.bytedance.com",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "校招/实习岗位" : "校招/社招岗位"),
      snippet: "看重务实交付、清晰指标归因与快速学习迭代能力，建议简历突出个人主导环节与量化产出。",
      tags: ["高增长", "校招实习", "结果导向"],
    },
    {
      company: "飞书 Feishu",
      companyUrl: "https://www.feishu.cn",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "效率协作方向实习生" : "协作产品与工程岗位"),
      snippet: "强调结构化文档表达、高信噪比沟通与端到端解决真实工作流痛点。",
      tags: ["SaaS", "结构化表达", "效率工具"],
    },
    {
      company: "小红书 Xiaohongshu",
      companyUrl: "https://www.xiaohongshu.com",
      sourceUrl: "https://job.xiaohongshu.com",
      roleTemplate: (intern) => (intern ? "社区业务实习生" : "社区产品/运营/研发岗位"),
      snippet: "重视用户视角、审美质感与真实作品/数据复盘，忌空泛口号。",
      tags: ["社区生态", "高审美", "数据复盘"],
    },
  ],
};

function expandSearchQuery(rawQuery: string): ExpandedSearchPlan {
  const originalQuery = rawQuery.trim() || "AI engineer";
  const isNonEnglish = /[^\x20-\x7E]/.test(originalQuery);
  const isInternship = /实习|校招|应届|intern|graduate|campus/i.test(originalQuery);

  const asciiTokens = originalQuery
    .replace(/[^\x20-\x7E]+/g, " ")
    .toLowerCase()
    .split(/[\s,/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !/^(intern|internship|campus|graduate)$/.test(t));

  for (const rule of ROLE_EXPANSION_RULES) {
    if (rule.pattern.test(originalQuery)) {
      const englishQueries = [
        ...new Set([...rule.englishQueries, ...(asciiTokens.length > 0 ? [asciiTokens.join(" ")] : [])]),
      ].slice(0, 3);
      const filterTerms = [...new Set([...rule.filterTerms, ...asciiTokens])];
      return {
        originalQuery,
        isNonEnglish,
        isInternship,
        domainKey: rule.domainKey,
        englishQueries,
        filterTerms,
        filterMatchers: compileTermMatchers(filterTerms),
      };
    }
  }

  const fallbackEnglish =
    asciiTokens.length > 0
      ? asciiTokens.join(" ")
      : isNonEnglish
        ? "software product operations"
        : originalQuery;
  const fallbackFilterTerms =
    asciiTokens.length > 0
      ? asciiTokens
      : fallbackEnglish
          .toLowerCase()
          .split(/[\s,/]+/)
          .filter((t) => t.length >= 2);
  return {
    originalQuery,
    isNonEnglish,
    isInternship,
    domainKey: "general",
    englishQueries: [fallbackEnglish],
    filterTerms: fallbackFilterTerms,
    filterMatchers: compileTermMatchers(fallbackFilterTerms),
  };
}

const STARTUP_INDIE_TARGETS: Partial<Record<RoleDomainKey, CuratedCompanySeed[]>> = {
  content_ops: [
    {
      company: "小宇宙 / 即刻 (xiaoyuzhoufm.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.xiaoyuzhoufm.com",
      sourceUrl: "https://www.xiaoyuzhoufm.com",
      roleTemplate: (intern) =>
        intern ? "播客与兴趣社区内容运营实习生" : "内容生态与社区运营（精品小厂）",
      snippet:
        "专注高质量播客与同好社区生态，扁平化团队不卷 PPT；极度看重网感、独立审美、懂梗与真实社区冷启动经验。",
      tags: ["精品小厂", "播客社区", "内容运营", "同好文化"],
    },
    {
      company: "机核网 GCORES (gcores.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.gcores.com",
      sourceUrl: "https://www.gcores.com",
      roleTemplate: (intern) => (intern ? "泛娱乐/亚文化内容编辑实习生" : "内容策划与播客/视频运营"),
      snippet:
        "国内头部独立游戏与亚文化内容厂牌，涵盖播客、视频、线下核聚变活动；偏好有鲜明个人表达与强内容操盘力的创作者。",
      tags: ["独立厂牌", "亚文化", "内容策划", "线下活动"],
    },
    {
      company: "TapTap 心动 (taptap.cn)",
      companySize: "精品小厂",
      companyUrl: "https://www.taptap.cn",
      sourceUrl: "https://www.taptap.cn",
      roleTemplate: (intern) => (intern ? "玩家社区内容运营实习生" : "社区运营（游戏与创作者生态）"),
      snippet:
        "不联运、重口碑的独立玩家社区与开发者平台；欢迎反套路、真懂玩家语境与弹幕/梗文化的内容运营。",
      tags: ["玩家社区", "内容生态", "创作者运营", "口碑驱动"],
    },
    {
      company: "少数派 sspai (sspai.com)",
      companySize: "精品小厂",
      companyUrl: "https://sspai.com",
      sourceUrl: "https://sspai.com",
      roleTemplate: (intern) => (intern ? "新媒体与专题编辑实习生" : "内容运营与数字生活编辑"),
      snippet:
        "小而美的科技与效率媒体团队，强调文字质感、专题策划与社区专栏运营，适合厌倦大厂流水线的创作者。",
      tags: ["独立媒体", "专题编辑", "远程友好", "精品小厂"],
    },
    {
      company: "看理想 Vistopia (vistopia.com.cn)",
      companySize: "精品小厂",
      companyUrl: "https://www.vistopia.com.cn",
      sourceUrl: "https://www.vistopia.com.cn",
      roleTemplate: (intern) => (intern ? "播客与文化内容策划实习生" : "文化音频与新媒体内容运营"),
      snippet:
        "精品文化音频与视频厂牌，深耕深度播客、青年文化与公共表达，极度看重叙事审美与原创内容把控力。",
      tags: ["文化厂牌", "深度播客", "内容策划", "精品小厂"],
    },
    {
      company: "鹰角网络 Hypergryph (hypergryph.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.hypergryph.com",
      sourceUrl: "https://jobs.hypergryph.com",
      roleTemplate: (intern) => (intern ? "玩家社区与二创生态实习生" : "社区内容运营（二创与同人生态）"),
      snippet:
        "以极致先锋审美与高粘性玩家二创社区著称的独立游戏厂商，欢迎真懂二创梗文化与社区氛围的运营者。",
      tags: ["先锋审美", "二创生态", "游戏社区", "上海"],
    },
    {
      company: "三顿半 Saturnbird (saturnbird.com)",
      companySize: "早期创业",
      companyUrl: "https://www.saturnbird.com",
      sourceUrl: "https://www.saturnbird.com",
      roleTemplate: (intern) => (intern ? "品牌内容与社群体验实习生" : "品牌内容策划与用户社群运营"),
      snippet:
        "以高辨识度视觉美学与“返航计划”线下社群著称的新消费精品团队，看重创意表达与线下同好联动能力。",
      tags: ["新消费美学", "社群文化", "线下联动", "品牌内容"],
    },
    {
      company: "flomo 浮墨 / 少楠团队 (flomoapp.com)",
      companySize: "早期创业",
      companyUrl: "https://v.flomoapp.com",
      sourceUrl: "https://v.flomoapp.com",
      roleTemplate: (intern) => (intern ? "独立产品内容与增长实习生" : "内容与口碑增长运营（小团队）"),
      snippet: "高口碑独立效率产品团队，追求小而美与自然口碑增长，直接与创始人协作打磨内容与用户旅程。",
      tags: ["早期创业", "小而美", "口碑增长", "远程"],
    },
  ],
  growth_ops: [
    {
      company: "小宇宙 / 即刻 (xiaoyuzhoufm.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.xiaoyuzhoufm.com",
      sourceUrl: "https://www.xiaoyuzhoufm.com",
      roleTemplate: (intern) => (intern ? "社区增长与活动运营实习生" : "用户与社区运营（小宇宙/即刻）"),
      snippet: "围绕播客创作者与高粘性兴趣圈子做增长留存与口碑裂变，团队精悍决策极快。",
      tags: ["精品小厂", "社区增长", "高粘性用户", "活动运营"],
    },
    {
      company: "TapTap 心动 (taptap.cn)",
      companySize: "精品小厂",
      companyUrl: "https://www.taptap.cn",
      sourceUrl: "https://www.taptap.cn",
      roleTemplate: (intern) => (intern ? "社区产品运营实习生" : "社区运营与创作者增长"),
      snippet: "负责独立游戏社区氛围治理、创作者激励与热门话题运营，看重一线实战手感。",
      tags: ["游戏社区", "社区氛围", "增长运营", "精品小厂"],
    },
    {
      company: "flomo 浮墨 / 少楠团队 (flomoapp.com)",
      companySize: "早期创业",
      companyUrl: "https://v.flomoapp.com",
      sourceUrl: "https://v.flomoapp.com",
      roleTemplate: (intern) => (intern ? "独立产品增长运营实习生" : "内容与用户增长运营（小团队）"),
      snippet: "高口碑独立效率产品团队，追求小而美与自然口碑增长，直接与创始人协作打磨用户旅程。",
      tags: ["早期创业", "小而美", "口碑增长", "远程"],
    },
  ],
  frontend: [
    {
      company: "Zeabur (zeabur.com)",
      companySize: "早期创业",
      companyUrl: "https://zeabur.com",
      sourceUrl: "https://zeabur.com",
      roleTemplate: (intern) =>
        intern ? "前端工程实习生（React/Next.js）" : "Frontend Engineer (Developer Tools)",
      snippet:
        "出海开发者 PaaS 创业团队，追求极致部署体验与交互细节；看重 GitHub 公开项目、审美与端到端交付力。",
      tags: ["早期创业", "开发者工具", "Next.js", "全远程"],
    },
    {
      company: "Dify.AI (dify.ai)",
      companySize: "早期创业",
      companyUrl: "https://dify.ai",
      sourceUrl: "https://dify.ai",
      roleTemplate: (intern) =>
        intern ? "前端开发实习生（AI Workflow 画布）" : "前端工程师（开源 LLM 平台）",
      snippet:
        "全球高星开源 LLM 应用开发平台，聚焦可视化编排画布与复杂 React 状态管理；欢迎开源贡献者。",
      tags: ["开源创业", "AI Workflow", "React", "TypeScript"],
    },
    {
      company: "Linear (linear.app)",
      companySize: "精品小厂",
      companyUrl: "https://linear.app",
      sourceUrl: "https://linear.app/careers",
      roleTemplate: (intern) => (intern ? "Frontend Craft Intern" : "Product Frontend Engineer"),
      snippet:
        "极客审美标杆小团队，追求 60fps 本地优先交互与像素级工艺；最看重个人作品集与对软件手艺的执着。",
      tags: ["精品小厂", "Design Engineering", "Local-First", "Remote"],
    },
  ],
  ai_eng: [
    {
      company: "Dify.AI (dify.ai)",
      companySize: "早期创业",
      companyUrl: "https://dify.ai",
      sourceUrl: "https://dify.ai",
      roleTemplate: (intern) => (intern ? "AI Agent 工程实习生" : "AI 应用与 Agent 工程师"),
      snippet: "构建开源 Agent/RAG 编排引擎与工具生态，高密度工程小团队，代码直接服务全球百万开发者。",
      tags: ["开源AI创业", "Agent", "RAG", "Python/TS"],
    },
    {
      company: "Resend (resend.com)",
      companySize: "早期创业",
      companyUrl: "https://resend.com",
      sourceUrl: "https://resend.com/careers",
      roleTemplate: (intern) => (intern ? "AI & DX Engineering Intern" : "Software Engineer (DX & AI)"),
      snippet: "极致开发者体验驱动的早期创业公司，扁平高效，崇尚快速上线、公开构建与高审美 API 设计。",
      tags: ["早期创业", "DX", "TypeScript", "Remote"],
    },
    {
      company: "Raycast (raycast.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.raycast.com",
      sourceUrl: "https://www.raycast.com/careers",
      roleTemplate: (intern) => (intern ? "AI Extensions Engineer Intern" : "AI Product Engineer"),
      snippet: "极客效率启动器精品小厂，深度融合 AI 快捷工作流与扩展生态，重视响应速度与极客品味。",
      tags: ["精品小厂", "AI工具", "极客审美", "Remote"],
    },
  ],
  ai_pm: [
    {
      company: "Dify.AI (dify.ai)",
      companySize: "早期创业",
      companyUrl: "https://dify.ai",
      sourceUrl: "https://dify.ai",
      roleTemplate: (intern) => (intern ? "AI 产品经理实习生（Agent 平台）" : "AI 产品经理（开源生态）"),
      snippet:
        "面向全球开发者定义 AI Workflow 与 Agent 交互范式，偏好自己能写 Demo、懂提示词工程的实干型 PM。",
      tags: ["早期创业", "AI产品", "开源社区", "Agent"],
    },
    {
      company: "小宇宙 / 即刻 (xiaoyuzhoufm.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.xiaoyuzhoufm.com",
      sourceUrl: "https://www.xiaoyuzhoufm.com",
      roleTemplate: (intern) => (intern ? "AI 创新产品实习生" : "产品经理（内容与 AI 探索）"),
      snippet: "在音频与兴趣社区场景中探索有温度的 AI 新体验，团队重视产品直觉与克制的审美。",
      tags: ["精品小厂", "产品审美", "AI+内容", "上海"],
    },
    {
      company: "Raycast (raycast.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.raycast.com",
      sourceUrl: "https://www.raycast.com/careers",
      roleTemplate: (intern) => (intern ? "AI Product Intern" : "Product Manager (AI Workflows)"),
      snippet: "打磨极客级桌面 AI 交互与插件体验，偏爱重度效率工具玩家与独立产品思考者。",
      tags: ["精品小厂", "AI工作流", "Remote", "极致体验"],
    },
  ],
  general: [
    {
      company: "小宇宙 / 即刻 (xiaoyuzhoufm.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.xiaoyuzhoufm.com",
      sourceUrl: "https://www.xiaoyuzhoufm.com",
      roleTemplate: (intern) => (intern ? "产品/内容/社区实习生" : "社区与内容方向（精品小厂）"),
      snippet: "小而美的兴趣与播客社区团队，氛围真诚扁平，看重独立审美、真实作品与自驱力。",
      tags: ["精品小厂", "社区文化", "扁平高效"],
    },
    {
      company: "机核网 GCORES (gcores.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.gcores.com",
      sourceUrl: "https://www.gcores.com",
      roleTemplate: (intern) => (intern ? "内容与社区创意实习生" : "内容策划与品牌运营"),
      snippet: "国内独立文化与游戏内容厂牌，欢迎有强烈表达欲、懂亚文化与梗文化的年轻创作者。",
      tags: ["独立厂牌", "亚文化", "内容创意"],
    },
    {
      company: "Dify.AI (dify.ai)",
      companySize: "早期创业",
      companyUrl: "https://dify.ai",
      sourceUrl: "https://dify.ai",
      roleTemplate: (intern) => (intern ? "开源 AI 创业团队实习生" : "AI 产品/工程/社区岗位"),
      snippet: "高成长开源 AI 创业团队，直接参与全球化产品迭代，拒绝大厂螺丝钉。",
      tags: ["早期创业", "AI开源", "全球化"],
    },
    {
      company: "少数派 sspai (sspai.com)",
      companySize: "精品小厂",
      companyUrl: "https://sspai.com",
      sourceUrl: "https://sspai.com",
      roleTemplate: (intern) => (intern ? "数字生活与内容实习生" : "内容编辑与社区运营"),
      snippet: "注重审美与内容深度的精品独立媒体团队，工作方式灵活，远程友好。",
      tags: ["独立媒体", "精品小厂", "远程友好"],
    },
    {
      company: "鹰角网络 Hypergryph (hypergryph.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.hypergryph.com",
      sourceUrl: "https://jobs.hypergryph.com",
      roleTemplate: (intern) => (intern ? "游戏与社区生态实习生" : "玩家社区与二创运营"),
      snippet: "以先锋美学与极高社区粘性著称的精品游戏工作室，看重审美、热爱与真实作品。",
      tags: ["先锋审美", "精品小厂", "社区生态"],
    },
    {
      company: "看理想 Vistopia (vistopia.com.cn)",
      companySize: "精品小厂",
      companyUrl: "https://www.vistopia.com.cn",
      sourceUrl: "https://www.vistopia.com.cn",
      roleTemplate: (intern) => (intern ? "文化内容与播客实习生" : "新媒体与音频内容策划"),
      snippet: "精品文化音频与视频厂牌，尊重创作者独立声音，适合有个人表达风格的候选人。",
      tags: ["文化厂牌", "播客", "精品小厂"],
    },
  ],
};

interface DiverseCompanySeed {
  company: string;
  companySize: "早期创业" | "精品小厂" | "独角兽" | "大厂";
  companyUrl: string;
  sourceUrl: string;
  snippet: string;
  sector: string;
  region: string;
  tags: string[];
}

const DIVERSE_HIGH_SIGNAL_TARGETS: DiverseCompanySeed[] = [
  {
    company: "阿里巴巴 Alibaba",
    companySize: "大厂",
    companyUrl: "https://www.alibabagroup.com",
    sourceUrl: "https://www.alibabagroup.com",
    snippet: "电商、云计算与全球化业务并行的综合互联网集团，可按具体业务线定向了解团队方向。",
    sector: "电商/云计算",
    region: "中国/亚太",
    tags: ["电商", "云计算", "全球化"],
  },
  {
    company: "京东 JD.com",
    companySize: "大厂",
    companyUrl: "https://www.jd.com",
    sourceUrl: "https://www.jd.com",
    snippet: "以自营电商、供应链和物流基础设施为核心的零售与技术服务集团。",
    sector: "电商/物流",
    region: "中国",
    tags: ["电商", "供应链", "物流"],
  },
  {
    company: "小米 Xiaomi",
    companySize: "大厂",
    companyUrl: "https://www.mi.com",
    sourceUrl: "https://www.mi.com",
    snippet: "手机、AIoT 与智能硬件生态公司，硬件、软件与互联网服务方向并行。",
    sector: "消费电子/智能硬件",
    region: "中国/全球",
    tags: ["智能硬件", "消费电子", "AIoT"],
  },
  {
    company: "网易 NetEase",
    companySize: "大厂",
    companyUrl: "https://www.163.com",
    sourceUrl: "https://www.163.com",
    snippet: "游戏、音乐、教育与内容业务并行的互联网公司，岗位方向覆盖较广。",
    sector: "游戏/内容",
    region: "中国",
    tags: ["游戏", "音乐", "内容"],
  },
  {
    company: "快手 Kuaishou",
    companySize: "大厂",
    companyUrl: "https://www.kuaishou.com",
    sourceUrl: "https://www.kuaishou.com",
    snippet: "短视频与直播社区平台，内容生态、推荐技术和商业化方向并行。",
    sector: "短视频/直播",
    region: "中国",
    tags: ["短视频", "社区", "直播电商"],
  },
  {
    company: "携程 Trip.com Group",
    companySize: "大厂",
    companyUrl: "https://www.trip.com",
    sourceUrl: "https://careers.trip.com",
    snippet: "在线旅游与出行服务平台，产品、技术、运营和国际化业务线丰富。",
    sector: "在线旅游",
    region: "中国/全球",
    tags: ["旅游", "平台", "国际化"],
  },
  {
    company: "蚂蚁集团 Ant Group",
    companySize: "大厂",
    companyUrl: "https://www.antgroup.com",
    sourceUrl: "https://www.antgroup.com",
    snippet: "支付、数字金融与可信技术平台公司，覆盖消费与产业数字化场景。",
    sector: "金融科技",
    region: "中国/全球",
    tags: ["支付", "金融科技", "风控"],
  },
  {
    company: "哔哩哔哩 Bilibili",
    companySize: "大厂",
    companyUrl: "https://www.bilibili.com",
    sourceUrl: "https://jobs.bilibili.com",
    snippet: "视频与兴趣社区平台，内容生态、游戏、直播和创作者服务方向并行。",
    sector: "内容社区/游戏",
    region: "中国",
    tags: ["社区", "视频", "创作者生态"],
  },
  {
    company: "得物 Poizon",
    companySize: "独角兽",
    companyUrl: "https://www.dewu.com",
    sourceUrl: "https://www.dewu.com",
    snippet: "潮流消费与社区电商平台，商品、内容、供应链和年轻用户运营方向并行。",
    sector: "潮流电商/社区",
    region: "中国",
    tags: ["潮流消费", "电商", "社区"],
  },
  {
    company: "米哈游 miHoYo",
    companySize: "独角兽",
    companyUrl: "https://www.mihoyo.com",
    sourceUrl: "https://www.mihoyo.com",
    snippet: "游戏与 IP 内容公司，覆盖游戏研发、全球发行与玩家社区运营。",
    sector: "游戏",
    region: "中国/全球",
    tags: ["游戏", "IP", "全球化"],
  },
  {
    company: "大疆 DJI",
    companySize: "大厂",
    companyUrl: "https://www.dji.com",
    sourceUrl: "https://www.dji.com",
    snippet: "无人机、影像设备与机器人硬件公司，软硬件与全球市场方向并行。",
    sector: "无人机/影像硬件",
    region: "中国/全球",
    tags: ["硬件", "影像", "机器人"],
  },
  {
    company: "蔚来 NIO",
    companySize: "独角兽",
    companyUrl: "https://www.nio.com",
    sourceUrl: "https://www.nio.com",
    snippet: "智能电动车与能源服务体系公司，覆盖车机软件、自动驾驶与用户社区。",
    sector: "智能电动车",
    region: "中国/全球",
    tags: ["汽车", "能源", "用户社区"],
  },
  {
    company: "安克创新 Anker",
    companySize: "独角兽",
    companyUrl: "https://www.anker.com",
    sourceUrl: "https://www.anker.com",
    snippet: "消费电子与智能硬件品牌，产品、研发、跨境渠道和品牌运营方向并行。",
    sector: "消费电子/跨境电商",
    region: "中国/全球",
    tags: ["消费电子", "跨境电商", "品牌"],
  },
  {
    company: "影石 Insta360",
    companySize: "独角兽",
    companyUrl: "https://www.insta360.com",
    sourceUrl: "https://www.insta360.com",
    snippet: "全景与运动影像硬件公司，覆盖影像算法、嵌入式、软件和全球市场。",
    sector: "影像硬件",
    region: "中国/全球",
    tags: ["影像", "硬件", "全球化"],
  },
  {
    company: "滴滴 DiDi",
    companySize: "大厂",
    companyUrl: "https://www.didiglobal.com",
    sourceUrl: "https://www.didiglobal.com",
    snippet: "出行与本地生活服务平台，地图、调度、国际化与数据技术方向并行。",
    sector: "出行/地图",
    region: "中国/全球",
    tags: ["出行", "地图", "国际化"],
  },
  {
    company: "Grab",
    companySize: "大厂",
    companyUrl: "https://www.grab.com",
    sourceUrl: "https://www.grab.com",
    snippet: "东南亚出行、外卖与支付平台，区域化产品、运营和工程团队分布多国。",
    sector: "出行/支付",
    region: "亚太",
    tags: ["出行", "支付", "东南亚"],
  },
  {
    company: "Shopee",
    companySize: "大厂",
    companyUrl: "https://shopee.sg",
    sourceUrl: "https://careers.shopee.sg",
    snippet: "东南亚电商与数字生活平台，覆盖电商、支付、物流与卖家生态。",
    sector: "电商",
    region: "亚太",
    tags: ["电商", "东南亚", "平台"],
  },
  {
    company: "Mercari",
    companySize: "独角兽",
    companyUrl: "https://about.mercari.com",
    sourceUrl: "https://about.mercari.com",
    snippet: "日本二手交易与循环经济平台，产品、机器学习与跨境交易方向并行。",
    sector: "二手电商",
    region: "亚太/日本",
    tags: ["电商", "二手交易", "日本"],
  },
  {
    company: "Coupang",
    companySize: "大厂",
    companyUrl: "https://www.coupang.com",
    sourceUrl: "https://www.coupang.com",
    snippet: "韩国电商与物流平台，覆盖零售、履约网络、数据和广告技术。",
    sector: "电商/物流",
    region: "亚太/韩国",
    tags: ["电商", "物流", "韩国"],
  },
  {
    company: "Stripe",
    companySize: "大厂",
    companyUrl: "https://stripe.com",
    sourceUrl: "https://stripe.com/jobs",
    snippet: "全球支付与金融基础设施平台，开发者产品、风控、合规和金融方向并行。",
    sector: "金融科技",
    region: "全球",
    tags: ["支付", "金融基础设施", "开发者产品"],
  },
  {
    company: "Shopify",
    companySize: "大厂",
    companyUrl: "https://www.shopify.com",
    sourceUrl: "https://www.shopify.com/careers",
    snippet: "面向全球商家的电商基础设施平台，覆盖建站、支付、物流和商家服务。",
    sector: "电商 SaaS",
    region: "全球/远程",
    tags: ["电商", "SaaS", "远程"],
  },
  {
    company: "Atlassian",
    companySize: "大厂",
    companyUrl: "https://www.atlassian.com",
    sourceUrl: "https://www.atlassian.com/company/careers",
    snippet: "团队协作与开发者效率软件公司，Jira、Confluence 等产品覆盖全球团队。",
    sector: "协作 SaaS",
    region: "全球/亚太",
    tags: ["协作", "DevOps", "SaaS"],
  },
  {
    company: "Canva",
    companySize: "独角兽",
    companyUrl: "https://www.canva.com",
    sourceUrl: "https://www.lifeatcanva.com",
    snippet: "在线设计平台，覆盖模板、品牌工具、内容创作和全球化增长。",
    sector: "设计工具",
    region: "亚太/全球",
    tags: ["设计", "创作者工具", "全球化"],
  },
  {
    company: "Cloudflare",
    companySize: "大厂",
    companyUrl: "https://www.cloudflare.com",
    sourceUrl: "https://www.cloudflare.com/careers",
    snippet: "全球网络、安全与边缘计算平台，系统工程、网络安全和开发者产品方向并行。",
    sector: "云/网络安全",
    region: "全球",
    tags: ["云计算", "网络安全", "边缘计算"],
  },
  {
    company: "Datadog",
    companySize: "大厂",
    companyUrl: "https://www.datadoghq.com",
    sourceUrl: "https://careers.datadoghq.com",
    snippet: "云可观测性与安全平台，覆盖指标、日志、追踪和工程效率产品。",
    sector: "可观测性",
    region: "全球",
    tags: ["可观测性", "云基础设施", "开发者工具"],
  },
  {
    company: "Figma",
    companySize: "大厂",
    companyUrl: "https://www.figma.com",
    sourceUrl: "https://www.figma.com/careers",
    snippet: "协作式界面设计与产品开发平台，设计工具、协作和社区生态方向并行。",
    sector: "设计工具",
    region: "全球",
    tags: ["设计", "协作", "开发者工具"],
  },
  {
    company: "Notion",
    companySize: "独角兽",
    companyUrl: "https://www.notion.com",
    sourceUrl: "https://www.notion.com/careers",
    snippet: "集文档、知识库与项目管理于一体的生产力平台，覆盖个人和团队协作。",
    sector: "生产力/协作",
    region: "全球/亚太",
    tags: ["生产力", "知识管理", "协作"],
  },
  {
    company: "Salesforce",
    companySize: "大厂",
    companyUrl: "https://www.salesforce.com",
    sourceUrl: "https://careers.salesforce.com",
    snippet: "企业级 CRM 与云软件平台，覆盖销售、服务、数据和 AI 产品线。",
    sector: "企业软件",
    region: "全球",
    tags: ["CRM", "企业软件", "SaaS"],
  },
  {
    company: "Grafana Labs",
    companySize: "独角兽",
    companyUrl: "https://grafana.com",
    sourceUrl: "https://grafana.com/about/careers",
    snippet: "开源可观测性平台与云服务团队，远程协作友好，覆盖指标、日志与追踪。",
    sector: "可观测性",
    region: "全球/远程",
    tags: ["可观测性", "开源", "远程"],
  },
  {
    company: "GitLab",
    companySize: "大厂",
    companyUrl: "https://about.gitlab.com",
    sourceUrl: "https://about.gitlab.com/jobs",
    snippet: "端到端 DevSecOps 平台，全远程团队分布全球，开源与开发者生态突出。",
    sector: "DevOps",
    region: "全球/远程",
    tags: ["DevOps", "开源", "全远程"],
  },
  {
    company: "Duolingo",
    companySize: "独角兽",
    companyUrl: "https://www.duolingo.com",
    sourceUrl: "https://careers.duolingo.com",
    snippet: "语言学习与教育科技产品公司，产品、学习科学、设计和增长方向并行。",
    sector: "教育科技",
    region: "全球/远程",
    tags: ["教育", "移动产品", "增长"],
  },
  {
    company: "Reddit",
    companySize: "大厂",
    companyUrl: "https://www.reddit.com",
    sourceUrl: "https://redditinc.com/careers",
    snippet: "兴趣社区与讨论平台，覆盖社区运营、推荐与广告产品，支持远程协作。",
    sector: "社区/社交",
    region: "全球/远程",
    tags: ["社区", "社交", "推荐"],
  },
  {
    company: "Airbnb",
    companySize: "大厂",
    companyUrl: "https://www.airbnb.com",
    sourceUrl: "https://careers.airbnb.com",
    snippet: "全球住宿与体验平台，产品、设计、信任安全和出行增长方向并行。",
    sector: "旅游平台",
    region: "全球",
    tags: ["旅游", "平台", "设计"],
  },
  {
    company: "Coinbase",
    companySize: "独角兽",
    companyUrl: "https://www.coinbase.com",
    sourceUrl: "https://www.coinbase.com/careers",
    snippet: "加密资产交易与基础设施公司，覆盖交易、托管、链上产品和安全工程。",
    sector: "加密金融",
    region: "全球/远程",
    tags: ["金融科技", "加密", "安全"],
  },
  {
    company: "Wise",
    companySize: "独角兽",
    companyUrl: "https://wise.com",
    sourceUrl: "https://wise.jobs",
    snippet: "跨境汇款与多币种账户平台，产品、支付基础设施和合规运营方向并行。",
    sector: "跨境金融",
    region: "全球/远程",
    tags: ["金融科技", "跨境支付", "远程"],
  },
  {
    company: "Databricks",
    companySize: "独角兽",
    companyUrl: "https://www.databricks.com",
    sourceUrl: "https://www.databricks.com/company/careers",
    snippet: "数据湖仓与数据 AI 平台，覆盖数据工程、机器学习、平台基础设施和企业服务。",
    sector: "数据/AI",
    region: "全球",
    tags: ["数据工程", "AI", "云平台"],
  },
];

const DIVERSE_STARTUP_TARGETS: DiverseCompanySeed[] = [
  {
    company: "Supabase",
    companySize: "精品小厂",
    companyUrl: "https://supabase.com",
    sourceUrl: "https://supabase.com",
    snippet: "开源后端与 Postgres 开发者平台，覆盖数据库、鉴权、存储和边缘函数。",
    sector: "开发者工具/数据库",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Cal.com",
    companySize: "早期创业",
    companyUrl: "https://cal.com",
    sourceUrl: "https://cal.com",
    snippet: "开源日程与预约基础设施，小团队、远程协作，开发者体验导向。",
    sector: "开源日程/开发者工具",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Appwrite",
    companySize: "精品小厂",
    companyUrl: "https://appwrite.io",
    sourceUrl: "https://appwrite.io",
    snippet: "开源后端即服务平台，面向 Web 与移动开发者提供鉴权、数据库和函数。",
    sector: "后端云/BaaS",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Neon",
    companySize: "早期创业",
    companyUrl: "https://neon.tech",
    sourceUrl: "https://neon.tech",
    snippet: "Serverless Postgres 平台，专注分支数据库与开发者工作流。",
    sector: "Serverless 数据库",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Turso",
    companySize: "早期创业",
    companyUrl: "https://turso.tech",
    sourceUrl: "https://turso.tech",
    snippet: "基于 SQLite 的边缘数据库团队，强调低延迟与分布式数据访问。",
    sector: "边缘数据库",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Payload",
    companySize: "早期创业",
    companyUrl: "https://payloadcms.com",
    sourceUrl: "https://payloadcms.com",
    snippet: "开源 Headless CMS 与内容管理框架，TypeScript 开发者体验突出。",
    sector: "开源 CMS",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Directus",
    companySize: "精品小厂",
    companyUrl: "https://directus.io",
    sourceUrl: "https://directus.io",
    snippet: "开源数据平台与无头 CMS，面向团队的数据建模和内容管理。",
    sector: "开源数据平台",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Hoppscotch",
    companySize: "早期创业",
    companyUrl: "https://hoppscotch.io",
    sourceUrl: "https://hoppscotch.io",
    snippet: "开源 API 开发与调试工具，轻量 Web 体验，开发者社区友好。",
    sector: "API 开发工具",
    region: "印度/全球远程",
    tags: [],
  },
  {
    company: "Plane",
    companySize: "早期创业",
    companyUrl: "https://plane.so",
    sourceUrl: "https://plane.so",
    snippet: "开源项目管理工具，面向产品与研发团队的协作工作流。",
    sector: "开源项目管理",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Twenty",
    companySize: "早期创业",
    companyUrl: "https://twenty.com",
    sourceUrl: "https://twenty.com",
    snippet: "开源 CRM 团队，专注可组合、开发者友好的客户关系管理。",
    sector: "开源 CRM",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Hugging Face",
    companySize: "独角兽",
    companyUrl: "https://huggingface.co",
    sourceUrl: "https://huggingface.co",
    snippet: "开源机器学习模型与数据集社区，覆盖模型、推理和开发者平台。",
    sector: "开源 AI 社区",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Replicate",
    companySize: "精品小厂",
    companyUrl: "https://replicate.com",
    sourceUrl: "https://replicate.com",
    snippet: "模型托管与推理 API 平台，让开发者方便运行开源机器学习模型。",
    sector: "模型推理 API",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Together AI",
    companySize: "独角兽",
    companyUrl: "https://www.together.ai",
    sourceUrl: "https://www.together.ai",
    snippet: "开源模型推理云与训练平台，覆盖生成式 AI 基础设施。",
    sector: "AI 推理云",
    region: "美国/全球",
    tags: [],
  },
  {
    company: "Deepgram",
    companySize: "精品小厂",
    companyUrl: "https://deepgram.com",
    sourceUrl: "https://deepgram.com",
    snippet: "企业级语音识别与语音 AI API 平台，关注实时音频理解。",
    sector: "语音 AI",
    region: "美国/全球远程",
    tags: [],
  },
  {
    company: "ElevenLabs",
    companySize: "独角兽",
    companyUrl: "https://elevenlabs.io",
    sourceUrl: "https://elevenlabs.io",
    snippet: "语音生成与音频 AI 平台，覆盖配音、语音代理和多语言音频。",
    sector: "语音合成 AI",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "SiliconFlow 硅基流动",
    companySize: "早期创业",
    companyUrl: "https://siliconflow.cn",
    sourceUrl: "https://siliconflow.cn",
    snippet: "面向开发者的大模型推理与模型服务平台，关注高效推理基础设施。",
    sector: "大模型推理",
    region: "中国",
    tags: [],
  },
  {
    company: "智谱 Zhipu AI",
    companySize: "独角兽",
    companyUrl: "https://www.zhipuai.cn",
    sourceUrl: "https://www.zhipuai.cn",
    snippet: "通用大模型与 API 平台公司，覆盖模型研发、产品应用和开发者生态。",
    sector: "大模型",
    region: "中国",
    tags: [],
  },
  {
    company: "百川智能 Baichuan AI",
    companySize: "独角兽",
    companyUrl: "https://www.baichuan-inc.com",
    sourceUrl: "https://www.baichuan-inc.com",
    snippet: "大模型研发与应用公司，聚焦中文基础模型和行业应用。",
    sector: "大模型",
    region: "中国",
    tags: [],
  },
  {
    company: "阶跃星辰 StepFun",
    companySize: "独角兽",
    companyUrl: "https://www.stepfun.com",
    sourceUrl: "https://www.stepfun.com",
    snippet: "多模态大模型公司，方向覆盖基础模型、对话与智能体应用。",
    sector: "多模态大模型",
    region: "中国",
    tags: [],
  },
  {
    company: "面壁智能 ModelBest",
    companySize: "早期创业",
    companyUrl: "https://www.modelbest.cn",
    sourceUrl: "https://www.modelbest.cn",
    snippet: "专注高效端侧大模型与轻量模型应用的 AI 团队。",
    sector: "端侧大模型",
    region: "中国",
    tags: [],
  },
  {
    company: "零一万物 01.AI",
    companySize: "独角兽",
    companyUrl: "https://www.01.ai",
    sourceUrl: "https://www.01.ai",
    snippet: "大模型与 AI 应用公司，覆盖模型研发、企业服务和生产力产品。",
    sector: "大模型/AI 应用",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "Framer",
    companySize: "独角兽",
    companyUrl: "https://www.framer.com",
    sourceUrl: "https://www.framer.com",
    snippet: "网站设计与发布平台，强调视觉表达、动效和设计到上线的连贯体验。",
    sector: "网站设计工具",
    region: "欧洲/全球",
    tags: [],
  },
  {
    company: "Rive",
    companySize: "精品小厂",
    companyUrl: "https://rive.app",
    sourceUrl: "https://rive.app",
    snippet: "实时交互动效设计与运行工具，连接设计师与开发者工作流。",
    sector: "交互动效",
    region: "欧洲/全球远程",
    tags: [],
  },
  {
    company: "Spline",
    companySize: "早期创业",
    companyUrl: "https://spline.design",
    sourceUrl: "https://spline.design",
    snippet: "面向 Web 的 3D 设计与交互工具，产品视觉和创意开发导向。",
    sector: "3D 设计工具",
    region: "全球/远程",
    tags: [],
  },
  {
    company: "Pitch",
    companySize: "精品小厂",
    companyUrl: "https://pitch.com",
    sourceUrl: "https://pitch.com",
    snippet: "协作演示文稿与叙事工具，重视设计品质和团队内容协作。",
    sector: "演示协作",
    region: "欧洲/全球远程",
    tags: [],
  },
  {
    company: "LottieFiles",
    companySize: "精品小厂",
    companyUrl: "https://lottiefiles.com",
    sourceUrl: "https://lottiefiles.com",
    snippet: "Lottie 动效生态与设计交付平台，覆盖动效资产、播放器和设计协作。",
    sector: "动效工具",
    region: "亚太/全球远程",
    tags: [],
  },
  {
    company: "豆瓣 Douban",
    companySize: "精品小厂",
    companyUrl: "https://www.douban.com",
    sourceUrl: "https://www.douban.com",
    snippet: "以书影音评分与兴趣小组为核心的文化社区，重视内容与社区氛围。",
    sector: "文化社区",
    region: "中国",
    tags: [],
  },
  {
    company: "什么值得买 SMZDM",
    companySize: "精品小厂",
    companyUrl: "https://www.smzdm.com",
    sourceUrl: "https://www.smzdm.com",
    snippet: "消费内容与导购社区平台，覆盖好价信息、评测内容和用户创作。",
    sector: "消费内容",
    region: "中国",
    tags: [],
  },
  {
    company: "36氪 36Kr",
    companySize: "精品小厂",
    companyUrl: "https://36kr.com",
    sourceUrl: "https://36kr.com",
    snippet: "创投与科技商业媒体平台，关注创业公司、投融资和产业趋势报道。",
    sector: "创投媒体",
    region: "中国",
    tags: [],
  },
  {
    company: "极客公园 GeekPark",
    companySize: "精品小厂",
    companyUrl: "https://www.geekpark.net",
    sourceUrl: "https://www.geekpark.net",
    snippet: "科技产品与创业创新媒体，覆盖深度报道、活动与创意内容策划。",
    sector: "科技媒体",
    region: "中国",
    tags: [],
  },
  {
    company: "叠纸 Papergames",
    companySize: "独角兽",
    companyUrl: "https://www.papergames.cn",
    sourceUrl: "https://www.papergames.cn",
    snippet: "女性向游戏与互动娱乐公司，覆盖游戏研发、美术、剧情和海外发行。",
    sector: "女性向游戏",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "莉莉丝 Lilith Games",
    companySize: "独角兽",
    companyUrl: "https://www.lilithgames.com",
    sourceUrl: "https://www.lilithgames.com",
    snippet: "游戏研发与全球发行公司，覆盖策略、卡牌和放置类产品。",
    sector: "游戏",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "游戏科学 Game Science",
    companySize: "精品小厂",
    companyUrl: "https://www.gamesci.cn",
    sourceUrl: "https://www.gamesci.cn",
    snippet: "专注高品质单机游戏研发的团队，重视美术、技术与叙事品质。",
    sector: "单机游戏",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "Monzo",
    companySize: "精品小厂",
    companyUrl: "https://monzo.com",
    sourceUrl: "https://monzo.com",
    snippet: "英国数字银行，覆盖移动银行、消费金融和支付产品。",
    sector: "数字银行",
    region: "英国/欧洲",
    tags: [],
  },
  {
    company: "Ramp",
    companySize: "独角兽",
    companyUrl: "https://ramp.com",
    sourceUrl: "https://ramp.com",
    snippet: "企业支出管理与金融自动化平台，覆盖企业卡、费用和财务工作流。",
    sector: "企业支出管理",
    region: "美国/全球",
    tags: [],
  },
  {
    company: "Brex",
    companySize: "独角兽",
    companyUrl: "https://www.brex.com",
    sourceUrl: "https://www.brex.com",
    snippet: "面向成长型企业的企业金融与支出管理平台。",
    sector: "企业金融",
    region: "美国/全球",
    tags: [],
  },
  {
    company: "Mercury",
    companySize: "精品小厂",
    companyUrl: "https://mercury.com",
    sourceUrl: "https://mercury.com",
    snippet: "面向创业公司的数字银行与财务管理平台。",
    sector: "创业银行",
    region: "美国/远程",
    tags: [],
  },
  {
    company: "Plaid",
    companySize: "独角兽",
    companyUrl: "https://plaid.com",
    sourceUrl: "https://plaid.com",
    snippet: "金融数据连接 API 平台，让应用安全接入银行账户与支付数据。",
    sector: "金融数据 API",
    region: "美国/全球",
    tags: [],
  },
  {
    company: "丁香园 DXY",
    companySize: "精品小厂",
    companyUrl: "https://www.dxy.cn",
    sourceUrl: "https://www.dxy.cn",
    snippet: "医疗专业人士社区与数字医疗平台，覆盖专业内容、服务和健康产品。",
    sector: "医疗社区",
    region: "中国",
    tags: [],
  },
  {
    company: "Keep",
    companySize: "精品小厂",
    companyUrl: "https://www.gotokeep.com",
    sourceUrl: "https://www.gotokeep.com",
    snippet: "运动健康与线上健身平台，覆盖内容、课程、智能硬件和会员服务。",
    sector: "运动健康",
    region: "中国",
    tags: [],
  },
  {
    company: "薄荷健康 Boohee",
    companySize: "早期创业",
    companyUrl: "https://www.boohee.com",
    sourceUrl: "https://www.boohee.com",
    snippet: "健康管理与营养内容平台，覆盖食物数据库、健康工具和消费产品。",
    sector: "健康管理",
    region: "中国",
    tags: [],
  },
  {
    company: "小鹏 XPeng",
    companySize: "独角兽",
    companyUrl: "https://www.xpeng.com",
    sourceUrl: "https://www.xpeng.com",
    snippet: "智能电动车公司，覆盖智能座舱、辅助驾驶、车联网和海外业务。",
    sector: "智能电动车",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "理想 Li Auto",
    companySize: "独角兽",
    companyUrl: "https://www.lixiang.com",
    sourceUrl: "https://www.lixiang.com",
    snippet: "智能电动车与家庭出行产品公司，覆盖智能驾驶、座舱和整车软件。",
    sector: "智能电动车",
    region: "中国",
    tags: [],
  },
  {
    company: "石头科技 Roborock",
    companySize: "独角兽",
    companyUrl: "https://www.roborock.com",
    sourceUrl: "https://www.roborock.com",
    snippet: "智能清洁机器人公司，覆盖机器人算法、硬件、软件和全球渠道。",
    sector: "智能清洁硬件",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "追觅 Dreame",
    companySize: "独角兽",
    companyUrl: "https://www.dreame.tech",
    sourceUrl: "https://www.dreame.tech",
    snippet: "智能清洁与高速数字马达硬件公司，覆盖研发、设计和海外市场。",
    sector: "智能清洁硬件",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "云鲸 Narwal",
    companySize: "精品小厂",
    companyUrl: "https://www.narwal.com",
    sourceUrl: "https://www.narwal.com",
    snippet: "智能清洁机器人团队，强调产品设计、机器人技术和用户体验。",
    sector: "智能清洁硬件",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "正浩 EcoFlow",
    companySize: "独角兽",
    companyUrl: "https://www.ecoflow.com",
    sourceUrl: "https://www.ecoflow.com",
    snippet: "便携储能与家庭能源硬件公司，覆盖电源产品、软件平台和海外市场。",
    sector: "储能硬件",
    region: "中国/全球",
    tags: [],
  },
  {
    company: "Doist",
    companySize: "早期创业",
    companyUrl: "https://doist.com",
    sourceUrl: "https://doist.com",
    snippet: "全远程生产力工具团队，产品包括 Todoist 与 Twist，异步协作为主。",
    sector: "远程协作工具",
    region: "全球/全远程",
    tags: [],
  },
  {
    company: "Automattic",
    companySize: "独角兽",
    companyUrl: "https://automattic.com",
    sourceUrl: "https://automattic.com",
    snippet: "WordPress.com 与开源内容生态公司，全球分布式远程团队。",
    sector: "内容发布/远程协作",
    region: "全球/全远程",
    tags: [],
  },
  {
    company: "Zapier",
    companySize: "独角兽",
    companyUrl: "https://zapier.com",
    sourceUrl: "https://zapier.com",
    snippet: "跨应用自动化与集成平台，全远程团队，强调产品导向与开发者生态。",
    sector: "自动化工作流",
    region: "全球/全远程",
    tags: [],
  },
  {
    company: "Buffer",
    companySize: "早期创业",
    companyUrl: "https://buffer.com",
    sourceUrl: "https://buffer.com",
    snippet: "社交媒体内容规划与发布工具，小团队、远程协作和内容品牌导向。",
    sector: "社媒管理工具",
    region: "全球/全远程",
    tags: [],
  },
  {
    company: "Ghost",
    companySize: "早期创业",
    companyUrl: "https://ghost.org",
    sourceUrl: "https://ghost.org",
    snippet: "开源独立内容发布平台与非营利组织，关注创作者出版和会员订阅。",
    sector: "内容发布工具",
    region: "全球/全远程",
    tags: [],
  },
];

function saltedShuffle<T>(items: T[], salt: string): T[] {
  const arr = [...items];
  // Mulberry32 PRNG seeded from salt + current entropy
  let seed = hashString(salt || `${Date.now()}-${Math.random()}`);
  const nextRand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function normalizeCompanyName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\([^)]*\)|（[^）]*）/g, "")
    .replace(/\b(?:inc|ltd|llc|corp|corporation|co|limited|technologies|technology|labs|group)\b/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
}

function companyKeys(offer: { company: string; companyUrl?: string }): string[] {
  const keys = new Set<string>();
  const name = normalizeCompanyName(offer.company);
  if (name) keys.add(`n:${name}`);
  if (offer.companyUrl) {
    try {
      const host = new URL(offer.companyUrl).hostname.toLowerCase().replace(/^www\./, "");
      if (host) keys.add(`h:${host}`);
    } catch {
      // ignore malformed URLs
    }
  }
  return [...keys];
}

function prioritizeUnseen<T extends { company: string }>(
  items: T[],
  excludeCompanies: string[],
  salt: string,
): T[] {
  const excludedSet = excludeCompanies.map(normalizeCompanyName).filter(Boolean);
  const isExcluded = (company: string) => {
    const c = normalizeCompanyName(company);
    if (!c) return false;
    return excludedSet.some((ex) => ex && (c === ex || c.includes(ex) || ex.includes(c)));
  };
  const fresh = items.filter((item) => !isExcluded(item.company));
  const seen = items.filter((item) => isExcluded(item.company));
  return [...saltedShuffle(fresh, `${salt}:fresh`), ...saltedShuffle(seen, `${salt}:seen`)];
}

const DOMAIN_ROLE_LABELS: Record<RoleDomainKey, string> = {
  content_ops: "内容运营",
  growth_ops: "增长与社区运营",
  ai_pm: "AI 产品",
  pm: "产品",
  frontend: "前端开发",
  backend: "后端开发",
  fullstack: "全栈开发",
  ai_eng: "AI 应用工程",
  data: "数据分析与工程",
  design: "产品与视觉设计",
  marketing: "市场与品牌",
  qa: "测试开发",
  mobile: "移动端开发",
  general: "相关方向",
};

function roleLabelForPlan(plan: ExpandedSearchPlan): string {
  const base =
    plan.domainKey === "general"
      ? (plan.originalQuery || "相关方向").replace(/实习|校招|应届|intern(ship)?/gi, "").trim()
      : DOMAIN_ROLE_LABELS[plan.domainKey];
  const role = base || "相关方向";
  return plan.isInternship ? `${role}实习生` : `${role}方向`;
}

function mapDiverseSeedToOffer(
  seed: DiverseCompanySeed,
  plan: ExpandedSearchPlan,
  sourceLabel: string,
): RawWebOffer {
  return {
    company: seed.company,
    companySize: seed.companySize,
    role: roleLabelForPlan(plan),
    location: "",
    sector: seed.sector,
    region: seed.region,
    sourceKind: "lead",
    source: sourceLabel,
    sourceUrl: seed.sourceUrl,
    companyUrl: seed.companyUrl,
    snippet: seed.snippet,
    tags: [...new Set([...seed.tags, seed.sector, seed.region])],
  };
}

function mapSeedToOffer(
  seed: CuratedCompanySeed,
  plan: ExpandedSearchPlan,
  sourceLabel: string,
): RawWebOffer {
  const baseRole = seed.roleTemplate(plan.isInternship);
  const role =
    plan.domainKey === "general" && plan.originalQuery
      ? `${plan.originalQuery}（${baseRole}）`
      : baseRole;
  return {
    company: seed.company,
    companySize: seed.companySize ?? "大厂",
    role,
    location: "",
    sector: seed.sector,
    region: seed.region,
    sourceKind: "lead",
    source: sourceLabel,
    sourceUrl: seed.sourceUrl,
    companyUrl: seed.companyUrl,
    snippet: seed.snippet,
    tags: seed.tags,
  };
}

function dedupeOffersByCompany(offers: RawWebOffer[]): RawWebOffer[] {
  const seen = new Set<string>();
  const result: RawWebOffer[] = [];
  for (const offer of offers) {
    const keys = companyKeys(offer);
    if (keys.some((key) => seen.has(key))) continue;
    keys.forEach((key) => seen.add(key));
    result.push(offer);
  }
  return result;
}

let knownCompanySizes: Map<string, NonNullable<RawWebOffer["companySize"]>> | null = null;

function getKnownCompanySize(company: string): RawWebOffer["companySize"] | undefined {
  if (!knownCompanySizes) {
    knownCompanySizes = new Map();
    for (const seeds of Object.values(CURATED_HIGH_SIGNAL_TARGETS)) {
      for (const seed of seeds) {
        const key = normalizeCompanyName(seed.company);
        if (key) knownCompanySizes.set(key, seed.companySize ?? "大厂");
      }
    }
    for (const seeds of Object.values(STARTUP_INDIE_TARGETS)) {
      for (const seed of seeds ?? []) {
        const key = normalizeCompanyName(seed.company);
        if (key) knownCompanySizes.set(key, seed.companySize ?? "精品小厂");
      }
    }
    for (const seed of [...DIVERSE_HIGH_SIGNAL_TARGETS, ...DIVERSE_STARTUP_TARGETS]) {
      const key = normalizeCompanyName(seed.company);
      if (key) knownCompanySizes.set(key, seed.companySize);
    }
  }
  const key = normalizeCompanyName(company);
  if (!key) return undefined;
  const exact = knownCompanySizes.get(key);
  if (exact) return exact;
  for (const [known, size] of knownCompanySizes) {
    if (known.length >= 3 && (key.includes(known) || known.includes(key))) return size;
  }
  return undefined;
}

function withKnownCompanySize(offer: RawWebOffer): RawWebOffer {
  if (offer.companySize) return offer;
  const size = getKnownCompanySize(offer.company);
  return size ? { ...offer, companySize: size } : offer;
}

function buildStartupIndieTargets(
  plan: ExpandedSearchPlan,
  count: number,
  salt: string,
  excludeCompanies: string[],
): RawWebOffer[] {
  const domainSeeds =
    STARTUP_INDIE_TARGETS[plan.domainKey] ??
    (plan.domainKey === "marketing" ? STARTUP_INDIE_TARGETS.content_ops : undefined) ??
    (plan.domainKey === "fullstack" || plan.domainKey === "backend"
      ? STARTUP_INDIE_TARGETS.frontend
      : undefined) ??
    (plan.domainKey === "pm" || plan.domainKey === "design" ? STARTUP_INDIE_TARGETS.ai_pm : undefined) ??
    STARTUP_INDIE_TARGETS.general ??
    [];
  const label = "早期创业与精品小厂目标库（多行业轮换）";
  const merged = dedupeOffersByCompany([
    ...domainSeeds.map((seed) => mapSeedToOffer(seed, plan, label)),
    ...(STARTUP_INDIE_TARGETS.general ?? []).map((seed) => mapSeedToOffer(seed, plan, label)),
    ...DIVERSE_STARTUP_TARGETS.map((seed) => mapDiverseSeedToOffer(seed, plan, label)),
  ]);
  return prioritizeUnseen(merged, excludeCompanies, `${salt}:indie`).slice(0, Math.max(count * 5, 30));
}

function buildHighSignalTargets(
  plan: ExpandedSearchPlan,
  count: number,
  salt: string,
  excludeCompanies: string[],
): RawWebOffer[] {
  const seeds = CURATED_HIGH_SIGNAL_TARGETS[plan.domainKey] ?? CURATED_HIGH_SIGNAL_TARGETS.general;
  const label = "多行业高匹配目标公司库（中文/出海/不同规模）";
  const merged = dedupeOffersByCompany([
    ...seeds.map((seed) => mapSeedToOffer(seed, plan, label)),
    ...DIVERSE_HIGH_SIGNAL_TARGETS.map((seed) => mapDiverseSeedToOffer(seed, plan, label)),
  ]);
  return prioritizeUnseen(merged, excludeCompanies, `${salt}:big`).slice(0, Math.max(count * 5, 30));
}

// Greedily pick a shortlist balancing source, sector, region and company identity.
// One company appears at most once, and previously saved companies are only reused
// when there are not enough fresh candidates.
function selectDiverseOffers(
  candidates: RawWebOffer[],
  opts: { limit: number; excludeCompanies: string[]; salt: string },
): RawWebOffer[] {
  const unique = dedupeOffersByCompany(candidates.map(withKnownCompanySize));
  const excludedKeys = [...new Set(opts.excludeCompanies.map(normalizeCompanyName).filter(Boolean))];
  const isExcluded = (offer: RawWebOffer) => {
    if (offer.source === "Direct Company Target") return false;
    const name = normalizeCompanyName(offer.company);
    return excludedKeys.some((ex) => name === ex || name.includes(ex) || ex.includes(name));
  };
  const picked: RawWebOffer[] = [];
  const remaining = [...unique];
  const sourceCount = new Map<string, number>();
  const sectorCount = new Map<string, number>();
  const regionCount = new Map<string, number>();
  const postingQuota = Math.ceil(opts.limit * 0.6);
  let postingCount = 0;
  let lastSource = "";

  while (picked.length < opts.limit && remaining.length > 0) {
    let bestIndex = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const offer = remaining[i]!;
      const base =
        offer.source === "Direct Company Target" ? 5 : offer.sourceKind === "posting" ? 1.6 : 0.7;
      const sourcePenalty = (sourceCount.get(offer.source) ?? 0) * 1.15;
      const sectorPenalty = offer.sector ? (sectorCount.get(offer.sector) ?? 0) * 0.9 : 0;
      const regionPenalty = offer.region ? (regionCount.get(offer.region) ?? 0) * 0.5 : 0;
      const repeatPenalty = offer.source === lastSource ? 0.25 : 0;
      const excludedPenalty = isExcluded(offer) ? 8 : 0;
      const overPostingPenalty =
        offer.sourceKind === "posting" && postingCount >= postingQuota ? 2.5 : 0;
      const relevanceBoost = Math.min(offer.relevance ?? 0, 6) * 0.35;
      const jitter =
        ((hashString(`${opts.salt}:${normalizeCompanyName(offer.company)}`) % 1000) / 1000) * 0.08;
      const score =
        base +
        relevanceBoost +
        jitter -
        sourcePenalty -
        sectorPenalty -
        regionPenalty -
        repeatPenalty -
        excludedPenalty -
        overPostingPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) break;
    const chosen = remaining.splice(bestIndex, 1)[0]!;
    picked.push(chosen);
    if (chosen.sourceKind === "posting") postingCount++;
    sourceCount.set(chosen.source, (sourceCount.get(chosen.source) ?? 0) + 1);
    if (chosen.sector) sectorCount.set(chosen.sector, (sectorCount.get(chosen.sector) ?? 0) + 1);
    if (chosen.region) regionCount.set(chosen.region, (regionCount.get(chosen.region) ?? 0) + 1);
    lastSource = chosen.source;
  }
  return picked;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)));
}

function plainText(html: string, maxLength = 600): string {
  const text = decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, maxLength);
}

export function compileTermMatchers(terms: readonly string[]): CompiledTermMatcher[] {
  const matchers: CompiledTermMatcher[] = [];
  for (const raw of terms) {
    const term = raw.trim().toLowerCase();
    if (!term) continue;
    if (/^[a-z0-9+#.]+$/.test(term)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      matchers.push(new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`));
    } else {
      matchers.push(term);
    }
  }
  return matchers;
}

export function countTermHits(text: string, matchers: readonly CompiledTermMatcher[]): number {
  const hay = text.toLowerCase();
  let hits = 0;
  for (let i = 0; i < matchers.length; i++) {
    const matcher = matchers[i]!;
    if (typeof matcher === "string") {
      if (hay.includes(matcher)) hits++;
    } else if (matcher.test(hay)) {
      hits++;
    }
  }
  return hits;
}

// Require a title hit, or at least two distinct tag/category hits. This removes
// jobs that only share one generic word with the query.
export function scoreOfferText(
  title: string,
  tagText: string,
  matchers: readonly CompiledTermMatcher[],
): number {
  if (matchers.length === 0) return 1;
  const titleHits = countTermHits(title, matchers);
  const tagHits = tagText.trim() ? countTermHits(tagText, matchers) : 0;
  if (titleHits === 0 && tagHits < 2) return 0;
  return titleHits * 2 + tagHits;
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" && value.trim() ? [value] : [];
}

async function fetchRemotiveOffers(
  searchTerm: string,
  filterMatchers: readonly CompiledTermMatcher[],
  limit: number,
  timeoutMs = 4500,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const remotiveUrl = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(searchTerm)}&limit=${limit}`;
  const res = await fetchTextWithTimeout(remotiveUrl, timeoutMs, signal);
  if (!res.ok) return [];
  try {
    const json = JSON.parse(res.text) as {
      jobs?: Array<{
        title: string;
        company_name: string;
        candidate_required_location?: string;
        salary?: string;
        url: string;
        description?: string;
        tags?: string[];
      }>;
    };
    const scored = (json.jobs ?? [])
      .map((job) => ({
        job,
        relevance: scoreOfferText(job.title, (job.tags ?? []).join(" "), filterMatchers),
      }))
      .filter((entry) => entry.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance);
    return scored.slice(0, limit).map(({ job, relevance }) => ({
      company: job.company_name,
      role: job.title,
      location: job.candidate_required_location || "",
      salary: job.salary || undefined,
      relevance,
      sourceKind: "posting",
      source: "Remotive Live API",
      sourceUrl: job.url,
      companyUrl: "",
      snippet: plainText(job.description ?? ""),
      tags: (job.tags ?? []).slice(0, 6),
    }));
  } catch {
    return [];
  }
}

async function fetchArbeitnowOffers(
  filterMatchers: readonly CompiledTermMatcher[],
  limit: number,
  timeoutMs = 4500,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const res = await fetchTextWithTimeout("https://www.arbeitnow.com/api/job-board-api", timeoutMs, signal);
  if (!res.ok) return [];
  try {
    const json = JSON.parse(res.text) as {
      data?: Array<{
        company_name: string;
        title: string;
        location?: string;
        url: string;
        description?: string;
        tags?: string[];
      }>;
    };
    const scored = (json.data ?? [])
      .map((item) => ({
        item,
        relevance: scoreOfferText(item.title, (item.tags ?? []).join(" "), filterMatchers),
      }))
      .filter((x) => x.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance);
    return scored.slice(0, limit).map(({ item: job, relevance }) => ({
      company: job.company_name,
      role: job.title,
      location: job.location || "",
      relevance,
      sourceKind: "posting",
      source: "Arbeitnow Live API",
      sourceUrl: job.url,
      companyUrl: "",
      snippet: plainText(job.description ?? ""),
      tags: (job.tags ?? []).slice(0, 6),
    }));
  } catch {
    return [];
  }
}

async function fetchRemoteOkOffers(
  filterMatchers: readonly CompiledTermMatcher[],
  limit: number,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const res = await fetchTextWithTimeout("https://remoteok.com/api", timeoutMs, signal);
  if (!res.ok) return [];
  try {
    const json = JSON.parse(res.text) as Array<{
      company?: string;
      position?: string;
      location?: string;
      tags?: string[];
      description?: string;
      url?: string;
      apply_url?: string;
      salary_min?: number;
      salary_max?: number;
      epoch?: number;
    }>;
    const scored = json
      .filter((job) => job?.company && job?.position && (job.url || job.apply_url))
      .map((job) => ({
        job,
        relevance: scoreOfferText(job.position!, (job.tags ?? []).join(" "), filterMatchers),
      }))
      .filter((x) => x.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance || (b.job.epoch ?? 0) - (a.job.epoch ?? 0));
    return scored.slice(0, limit).map(({ job, relevance }) => {
      const salary =
        typeof job.salary_min === "number" && typeof job.salary_max === "number" && job.salary_max > 0
          ? `$${job.salary_min.toLocaleString("en-US")} - $${job.salary_max.toLocaleString("en-US")}`
          : undefined;
      return {
        company: job.company!,
        role: job.position!,
        location: job.location || "Remote",
        salary,
        relevance,
        sourceKind: "posting",
        source: "Remote OK Live Feed",
        sourceUrl: job.url || job.apply_url!,
        companyUrl: "",
        snippet: plainText(job.description ?? ""),
        tags: [...(job.tags ?? []).slice(0, 5), "Remote OK"],
      };
    });
  } catch {
    return [];
  }
}

async function fetchJobicyOffers(
  filterMatchers: readonly CompiledTermMatcher[],
  limit: number,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const res = await fetchTextWithTimeout("https://jobicy.com/api/v2/remote-jobs?count=50", timeoutMs, signal);
  if (!res.ok) return [];
  try {
    const json = JSON.parse(res.text) as {
      jobs?: Array<{
        url?: string;
        jobTitle?: string;
        companyName?: string;
        jobIndustry?: unknown;
        jobType?: unknown;
        jobGeo?: string;
        jobExcerpt?: string;
        jobDescription?: string;
      }>;
    };
    const scored = (json.jobs ?? [])
      .filter((job) => job?.url && job?.jobTitle && job?.companyName)
      .map((job) => ({
        job,
        relevance: scoreOfferText(
          job.jobTitle!,
          [...asStringList(job.jobIndustry), ...asStringList(job.jobType)].join(" "),
          filterMatchers,
        ),
      }))
      .filter((x) => x.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance);
    return scored.slice(0, limit).map(({ job, relevance }) => ({
      company: job.companyName!,
      role: job.jobTitle!,
      location: job.jobGeo || "Remote",
      relevance,
      sourceKind: "posting",
      source: "Jobicy Live Feed",
      sourceUrl: job.url!,
      companyUrl: "",
      snippet: plainText(job.jobExcerpt || job.jobDescription || ""),
      tags: [...asStringList(job.jobIndustry), ...asStringList(job.jobType)].slice(0, 6),
    }));
  } catch {
    return [];
  }
}

async function fetchHimalayasOffers(
  filterMatchers: readonly CompiledTermMatcher[],
  limit: number,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const res = await fetchTextWithTimeout("https://himalayas.app/jobs/api?limit=100", timeoutMs, signal);
  if (!res.ok) return [];
  try {
    const json = JSON.parse(res.text) as {
      jobs?: Array<{
        title?: string;
        excerpt?: string;
        description?: string;
        companyName?: string;
        locationRestrictions?: string[];
        parentCategories?: string[];
        categories?: string[];
        applicationLink?: string;
        guid?: string;
        employmentType?: string;
      }>;
    };
    const scored = (json.jobs ?? [])
      .filter((job) => job?.title && job?.companyName && (job.applicationLink || job.guid))
      .map((job) => ({
        job,
        relevance: scoreOfferText(
          job.title!,
          [...(job.categories ?? []), ...(job.parentCategories ?? [])].join(" "),
          filterMatchers,
        ),
      }))
      .filter((x) => x.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance);
    return scored.slice(0, limit).map(({ job, relevance }) => ({
      company: job.companyName!,
      role: job.title!,
      location: (job.locationRestrictions ?? []).join(" / ") || "Remote",
      relevance,
      sourceKind: "posting",
      source: "Himalayas Live Feed",
      sourceUrl: job.applicationLink || job.guid!,
      companyUrl: "",
      snippet: plainText(job.excerpt || job.description || ""),
      tags: [...(job.parentCategories ?? []), ...(job.categories ?? [])].slice(0, 6),
    }));
  } catch {
    return [];
  }
}

export type WwrRssTagName =
  | "title"
  | "skills"
  | "category"
  | "region"
  | "link"
  | "guid"
  | "description";

export const WWR_RSS_TAG_PATTERNS: Readonly<Record<WwrRssTagName, RegExp>> = {
  title: /<title>([\s\S]*?)<\/title>/,
  skills: /<skills>([\s\S]*?)<\/skills>/,
  category: /<category>([\s\S]*?)<\/category>/,
  region: /<region>([\s\S]*?)<\/region>/,
  link: /<link>([\s\S]*?)<\/link>/,
  guid: /<guid>([\s\S]*?)<\/guid>/,
  description: /<description>([\s\S]*?)<\/description>/,
};

export function extractWwrRssTag(item: string, name: WwrRssTagName): string {
  return decodeEntities(item.match(WWR_RSS_TAG_PATTERNS[name])?.[1] ?? "").trim();
}

async function fetchWwrOffers(
  filterMatchers: readonly CompiledTermMatcher[],
  limit: number,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const res = await fetchTextWithTimeout("https://weworkremotely.com/remote-jobs.rss", timeoutMs, signal);
  if (!res.ok) return [];
  const scored: Array<{
    item: string;
    relevance: number;
    title: string;
    company: string;
    role: string;
    skills: string;
    category: string;
  }> = [];
  for (const match of res.text.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const item = match[1]!;
    const title = extractWwrRssTag(item, "title");
    const splitAt = title.indexOf(":");
    if (splitAt <= 0) continue;
    const company = title.slice(0, splitAt).trim();
    const role = title.slice(splitAt + 1).trim();
    if (!company || !role) continue;
    const skills = extractWwrRssTag(item, "skills");
    const category = extractWwrRssTag(item, "category");
    const relevance = scoreOfferText(role, `${skills} ${category}`, filterMatchers);
    if (relevance > 0) scored.push({ item, relevance, title, company, role, skills, category });
  }
  scored.sort((a, b) => b.relevance - a.relevance);
  return scored.slice(0, limit).map(({ item, company, role, relevance, skills, category }) => ({
    company,
    role,
    location: extractWwrRssTag(item, "region") || "Remote",
    relevance,
    sourceKind: "posting",
    source: "We Work Remotely RSS",
    sourceUrl: extractWwrRssTag(item, "link") || extractWwrRssTag(item, "guid"),
    companyUrl: "",
    snippet: plainText(extractWwrRssTag(item, "description")),
    tags: [category, skills].filter(Boolean).slice(0, 6),
  }));
}

const GREENHOUSE_BOARDS: Array<{
  token: string;
  company: string;
  companyUrl: string;
  companySize: "大厂" | "独角兽";
  sector: string;
  region: string;
}> = [
  {
    token: "cloudflare",
    company: "Cloudflare",
    companyUrl: "https://www.cloudflare.com",
    companySize: "大厂",
    sector: "云/网络安全",
    region: "全球",
  },
  {
    token: "vercel",
    company: "Vercel",
    companyUrl: "https://vercel.com",
    companySize: "独角兽",
    sector: "开发者工具",
    region: "全球/远程",
  },
  {
    token: "figma",
    company: "Figma",
    companyUrl: "https://www.figma.com",
    companySize: "大厂",
    sector: "设计工具",
    region: "全球",
  },
  {
    token: "gitlab",
    company: "GitLab",
    companyUrl: "https://about.gitlab.com",
    companySize: "大厂",
    sector: "DevOps",
    region: "全球/远程",
  },
  {
    token: "canonical",
    company: "Canonical",
    companyUrl: "https://canonical.com",
    companySize: "大厂",
    sector: "开源基础设施",
    region: "全球/远程",
  },
  {
    token: "stripe",
    company: "Stripe",
    companyUrl: "https://stripe.com",
    companySize: "大厂",
    sector: "金融科技",
    region: "全球",
  },
  {
    token: "duolingo",
    company: "Duolingo",
    companyUrl: "https://www.duolingo.com",
    companySize: "独角兽",
    sector: "教育科技",
    region: "美国/全球",
  },
  {
    token: "discord",
    company: "Discord",
    companyUrl: "https://discord.com",
    companySize: "独角兽",
    sector: "社区/社交",
    region: "美国/全球",
  },
  {
    token: "anthropic",
    company: "Anthropic",
    companyUrl: "https://www.anthropic.com",
    companySize: "独角兽",
    sector: "AI 大模型",
    region: "美国/全球",
  },
  {
    token: "datadog",
    company: "Datadog",
    companyUrl: "https://www.datadoghq.com",
    companySize: "大厂",
    sector: "可观测性",
    region: "全球",
  },
];

async function fetchGreenhouseOffers(
  filterMatchers: readonly CompiledTermMatcher[],
  limit: number,
  scale: CompanyScale,
  timeoutMs = 4500,
  maxBoards = 4,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted || scale === "startup" || filterMatchers.length === 0) return [];
  const perBoard = Math.max(2, Math.ceil(limit / 2));
  const offset = Math.floor(Date.now() / (5 * 60 * 1000)) % GREENHOUSE_BOARDS.length;
  const selectedBoards = Array.from(
    { length: Math.min(maxBoards, GREENHOUSE_BOARDS.length) },
    (_, i) => GREENHOUSE_BOARDS[(offset + i) % GREENHOUSE_BOARDS.length]!,
  );
  const groups = await Promise.all(
    selectedBoards.map(async (board) => {
      if (signal?.aborted) return [];
      const res = await fetchTextWithTimeout(
        `https://boards-api.greenhouse.io/v1/boards/${board.token}/jobs`,
        timeoutMs,
        signal,
      );
      if (!res.ok) return [];
      try {
        const json = JSON.parse(res.text) as {
          jobs?: Array<{
            title?: string;
            absolute_url?: string;
            company_name?: string;
            location?: { name?: string };
          }>;
        };
        const scored = (json.jobs ?? [])
          .filter((job) => job?.title && job?.absolute_url)
          .map((job) => ({
            job,
            relevance: scoreOfferText(job.title!, "", filterMatchers),
          }))
          .filter((x) => x.relevance > 0)
          .sort((a, b) => b.relevance - a.relevance)
          .slice(0, perBoard);
        return scored.map(({ job, relevance }) => ({
          company: job.company_name || board.company,
          companySize: board.companySize,
          role: job.title!,
          location: job.location?.name || "",
          sector: board.sector,
          region: board.region,
          relevance,
          sourceKind: "posting" as const,
          source: "Greenhouse 官方招聘板",
          sourceUrl: job.absolute_url!,
          companyUrl: board.companyUrl,
          snippet: `官方招聘板岗位：${job.title}${job.location?.name ? ` · ${job.location.name}` : ""}`,
          tags: [board.sector, board.region, "Greenhouse"],
        }));
      } catch {
        return [];
      }
    }),
  );
  return groups.flat().slice(0, Math.max(limit * 2, 12));
}

export interface ResolveCompanyWebsiteUrlOptions {
  signal?: AbortSignal;
}

const SUPPORTED_POSTING_HOST_RE = /^(www\.)?(remotive|arbeitnow)\.com$/;
const POSTING_EXCLUDED_HOST_RE =
  /(^|\.)(remotive\.com|arbeitnow\.com|linkedin\.com|facebook\.com|instagram\.com|twitter\.com|x\.com)$/i;

const COMPANY_URL_CACHE_MAX_ENTRIES = 500;
const COMPANY_URL_POSITIVE_TTL_MS = 15 * 60 * 1000;
const COMPANY_URL_NEGATIVE_TTL_MS = 60 * 1000;

interface CompanyUrlCacheEntry {
  value: string;
  expiresAt: number;
}

interface InFlightCompanyUrlLookup {
  promise: Promise<string>;
  controller: AbortController;
  waiters: number;
}

const companyWebsiteUrlCache = new Map<string, CompanyUrlCacheEntry>();
const inFlightCompanyWebsiteLookups = new Map<string, InFlightCompanyUrlLookup>();

export function clearCompanyWebsiteUrlCache(): void {
  companyWebsiteUrlCache.clear();
  inFlightCompanyWebsiteLookups.clear();
}

function extractAbortSignal(options?: ResolveCompanyWebsiteUrlOptions | AbortSignal): AbortSignal | undefined {
  if (!options) return undefined;
  return options instanceof AbortSignal ? options : options.signal;
}

function linkAbortSignal(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => {};
  const onAbort = () => {
    if (!child.signal.aborted) {
      child.abort(parent.reason ?? new DOMException("Aborted", "AbortError"));
    }
  };
  if (parent.aborted) {
    onAbort();
    return () => {};
  }
  parent.addEventListener("abort", onAbort, { once: true });
  return () => {
    parent.removeEventListener("abort", onAbort);
  };
}

function normalizeSupportedPostingUrl(postingUrl?: string): string {
  if (!postingUrl || !URL.canParse(postingUrl)) return "";
  const posting = new URL(postingUrl);
  if (posting.protocol !== "https:" || !SUPPORTED_POSTING_HOST_RE.test(posting.hostname)) {
    return "";
  }
  return `${posting.origin}${posting.pathname}${posting.search}`;
}

function getCachedCompanyWebsiteUrl(key: string): string | undefined {
  const entry = companyWebsiteUrlCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    companyWebsiteUrlCache.delete(key);
    return undefined;
  }
  // Refresh LRU recency
  companyWebsiteUrlCache.delete(key);
  companyWebsiteUrlCache.set(key, entry);
  return entry.value;
}

function setCachedCompanyWebsiteUrl(key: string, value: string): void {
  const ttlMs = value ? COMPANY_URL_POSITIVE_TTL_MS : COMPANY_URL_NEGATIVE_TTL_MS;
  if (companyWebsiteUrlCache.has(key)) {
    companyWebsiteUrlCache.delete(key);
  }
  companyWebsiteUrlCache.set(key, {
    value,
    expiresAt: Date.now() + ttlMs,
  });
  while (companyWebsiteUrlCache.size > COMPANY_URL_CACHE_MAX_ENTRIES) {
    const oldestKey = companyWebsiteUrlCache.keys().next().value;
    if (oldestKey === undefined) break;
    companyWebsiteUrlCache.delete(oldestKey);
  }
}

// Job feeds omit employer URLs. Only accept links attributed to the hiring
// organization itself, never the board's own profile or an inferred domain.
export async function employerSiteFromPosting(
  postingUrl: string,
  options?: ResolveCompanyWebsiteUrlOptions | AbortSignal,
): Promise<string> {
  const signal = extractAbortSignal(options);
  if (signal?.aborted) return "";
  const normalizedPosting = normalizeSupportedPostingUrl(postingUrl);
  if (!normalizedPosting) return "";
  try {
    const res = await safeFetch(normalizedPosting, {
      allowedProtocols: ["https:"],
      allowNonStandardPorts: false,
      timeoutMs: 5500,
      maxRedirects: 3,
      maxBytes: 512_000,
      truncateBody: true,
      headers: { "User-Agent": USER_AGENT },
      signal,
    });
    if (!res.ok) {
      await res.cancel();
      return "";
    }
    const html = await res.text();
    for (const script of html.matchAll(
      /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
    )) {
      let data;
      try {
        data = JSON.parse(script[1]);
      } catch {
        continue;
      }
      for (const entry of [data].flat()) {
        for (const job of entry?.["@graph"] ?? [entry]) {
          if (job?.["@type"] !== "JobPosting") continue;
          const org = job.hiringOrganization;
          for (const candidate of [org?.url, org?.sameAs].flat()) {
            if (typeof candidate !== "string" || !URL.canParse(candidate)) continue;
            const site = new URL(candidate);
            if (
              site.protocol !== "https:" ||
              site.username ||
              site.password ||
              site.port ||
              POSTING_EXCLUDED_HOST_RE.test(site.hostname)
            )
              continue;
            return site.href;
          }
        }
      }
    }
  } catch {
    // A posting can expire or block automated access. Keep the original job URL.
  }
  return "";
}

const AGGREGATOR_HOST_RE =
  /(^|\.)(remotive\.com|arbeitnow\.com|linkedin\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|glassdoor\.com|indeed\.com|crunchbase\.com|wikipedia\.org|github\.com|greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|bamboohr\.com|wellfound\.com)$/i;

async function resolveFromClearbit(cleanName: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return "";
  try {
    const res = await fetch(
      `https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(cleanName)}`,
      { signal: combineAbortSignal(3000, signal), headers: { "User-Agent": USER_AGENT } },
    );
    if (!res.ok) return "";
    const suggestions = (await res.json()) as Array<{ name?: string; domain?: string }>;
    if (!Array.isArray(suggestions)) return "";
    const targetNorm = cleanName.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
    const matched =
      suggestions.find((s) => {
        if (!s.domain || AGGREGATOR_HOST_RE.test(s.domain)) return false;
        const sNorm = (s.name ?? "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
        return sNorm === targetNorm || sNorm.startsWith(targetNorm) || targetNorm.startsWith(sNorm);
      }) ?? suggestions.find((s) => s.domain && !AGGREGATOR_HOST_RE.test(s.domain));

    if (matched?.domain) {
      return `https://${matched.domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}/`;
    }
  } catch {
    // continue to fallback
  }
  return "";
}

async function resolveFromTldProbes(slug: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return "";
  const tlds = ["com", "ai", "io"] as const;
  const controllers = tlds.map(() => new AbortController());
  const cleanups = controllers.map((c) => linkAbortSignal(signal, c));

  const abortLowerTlds = (fromIndex: number) => {
    for (let i = fromIndex; i < controllers.length; i++) {
      if (!controllers[i].signal.aborted) {
        controllers[i].abort(new DOMException("Superseded by higher-priority TLD", "AbortError"));
      }
    }
  };

  const probePromises = tlds.map((tld, idx): Promise<string> => {
    const candidate = `https://${slug}.${tld}/`;
    const probeController = controllers[idx];
    return (async (): Promise<string> => {
      if (probeController.signal.aborted) return "";
      try {
        const probe = await safeFetch(candidate, {
          method: "HEAD",
          allowedProtocols: ["https:"],
          allowNonStandardPorts: false,
          timeoutMs: 2500,
          maxRedirects: 3,
          headers: { "User-Agent": USER_AGENT },
          signal: probeController.signal,
        });
        if (probe.ok || (probe.status >= 300 && probe.status < 400)) {
          const finalUrl =
            probe.url && URL.canParse(probe.url) ? new URL(probe.url) : new URL(candidate);
          if (finalUrl.protocol === "https:" && !AGGREGATOR_HOST_RE.test(finalUrl.hostname)) {
            return `${finalUrl.origin}/`;
          }
        }
      } catch {
        // ignore failed or aborted probe
      }
      return "";
    })().then((url) => {
      if (url) {
        abortLowerTlds(idx + 1);
      }
      return url;
    });
  });

  try {
    for (const p of probePromises) {
      const value = await p;
      if (value) return value;
    }
    return "";
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

async function executeParallelCompanyWebsiteResolution(
  normalizedPostingUrl: string,
  cleanName: string,
  slug: string,
  sharedSignal: AbortSignal,
): Promise<string> {
  if (sharedSignal.aborted) return "";

  const stage1Controller = new AbortController();
  const stage2Controller = new AbortController();
  const stage3Controller = new AbortController();

  const cleanups = [
    linkAbortSignal(sharedSignal, stage1Controller),
    linkAbortSignal(sharedSignal, stage2Controller),
    linkAbortSignal(sharedSignal, stage3Controller),
  ];

  const abortControllerSafely = (controller: AbortController, reason: string) => {
    if (!controller.signal.aborted) {
      controller.abort(new DOMException(reason, "AbortError"));
    }
  };

  const hasPostingStage = Boolean(normalizedPostingUrl);
  const hasClearbitStage = cleanName.length >= 2;
  const hasTldStage = hasClearbitStage && slug.length >= 3 && slug.length <= 24;

  // Launch all eligible stages concurrently before awaiting any of them
  const stage1Promise = hasPostingStage
    ? employerSiteFromPosting(normalizedPostingUrl, { signal: stage1Controller.signal })
        .catch(() => "")
        .then((url) => {
          if (url) {
            abortControllerSafely(stage2Controller, "Superseded by posting URL");
            abortControllerSafely(stage3Controller, "Superseded by posting URL");
          }
          return url;
        })
    : null;

  const stage2Promise = hasClearbitStage
    ? resolveFromClearbit(cleanName, stage2Controller.signal)
        .catch(() => "")
        .then((url) => {
          if (url) {
            abortControllerSafely(stage3Controller, "Superseded by Clearbit URL");
          }
          return url;
        })
    : null;

  const stage3Promise = hasTldStage
    ? resolveFromTldProbes(slug, stage3Controller.signal).catch(() => "")
    : null;

  try {
    if (stage1Promise) {
      const fromPosting = await stage1Promise;
      if (fromPosting) return fromPosting;
    }
    if (stage2Promise) {
      const fromClearbit = await stage2Promise;
      if (fromClearbit) return fromClearbit;
    }
    if (stage3Promise) {
      const fromProbe = await stage3Promise;
      if (fromProbe) return fromProbe;
    }
    return "";
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

function awaitLookupWithSignal(
  cacheKey: string,
  entry: InFlightCompanyUrlLookup,
  signal?: AbortSignal,
): Promise<string> {
  entry.waiters += 1;
  if (!signal) {
    return entry.promise;
  }
  if (signal.aborted) {
    entry.waiters -= 1;
    if (entry.waiters <= 0) {
      if (inFlightCompanyWebsiteLookups.get(cacheKey) === entry) {
        inFlightCompanyWebsiteLookups.delete(cacheKey);
      }
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
      }
    }
    return Promise.resolve("");
  }

  return new Promise<string>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters -= 1;
      if (entry.waiters <= 0) {
        if (inFlightCompanyWebsiteLookups.get(cacheKey) === entry) {
          inFlightCompanyWebsiteLookups.delete(cacheKey);
        }
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
        }
      }
      resolve("");
    };

    signal.addEventListener("abort", onAbort, { once: true });

    entry.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve("");
      },
    );
  });
}

/**
 * Resolves a company's real official homepage URL when a job feed omits companyUrl.
 * Launches eligible stages in parallel with strict precedence:
 * posting JSON-LD > Clearbit company domain autocomplete > verified brand .com/.ai/.io probe.
 */
export async function resolveCompanyWebsiteUrl(
  companyName: string,
  postingUrl?: string,
  options?: ResolveCompanyWebsiteUrlOptions | AbortSignal,
): Promise<string> {
  const signal = extractAbortSignal(options);
  if (signal?.aborted) return "";

  const normalizedPostingUrl = normalizeSupportedPostingUrl(postingUrl);
  const cleanName = (companyName ?? "")
    .replace(/\b(inc|llc|ltd|corp|co|gmbh|sas|bv|plc|technologies|technology|labs|ai)\b\.?/gi, " ")
    .replace(/[（(][^）)]*[）)]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const hasPostingStage = Boolean(normalizedPostingUrl);
  const hasClearbitStage = cleanName.length >= 2;
  if (!hasPostingStage && !hasClearbitStage) return "";

  const cacheKey = `${hasClearbitStage ? cleanName.toLowerCase() : ""}|${normalizedPostingUrl}`;
  const cached = getCachedCompanyWebsiteUrl(cacheKey);
  if (cached !== undefined) return cached;

  let inFlight = inFlightCompanyWebsiteLookups.get(cacheKey);
  if (!inFlight) {
    const slug = hasClearbitStage ? cleanName.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
    const controller = new AbortController();
    const entry: InFlightCompanyUrlLookup = {
      controller,
      waiters: 0,
      promise: Promise.resolve(""),
    };
    entry.promise = executeParallelCompanyWebsiteResolution(
      normalizedPostingUrl,
      cleanName,
      slug,
      controller.signal,
    )
      .catch(() => "")
      .then((result) => {
        if (!controller.signal.aborted) {
          setCachedCompanyWebsiteUrl(cacheKey, result);
        }
        return result;
      })
      .finally(() => {
        if (inFlightCompanyWebsiteLookups.get(cacheKey) === entry) {
          inFlightCompanyWebsiteLookups.delete(cacheKey);
        }
      });
    inFlightCompanyWebsiteLookups.set(cacheKey, entry);
    inFlight = entry;
  }

  return awaitLookupWithSignal(cacheKey, inFlight, signal);
}

async function fetchV2exJobOffers(
  filterTerms: string[],
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  try {
    const res = await fetchWithTimeout(
      "https://www.v2ex.com/api/topics/show.json?node_name=jobs",
      5500,
      "GET",
      signal,
    );
    if (!res.ok) return [];
    const topics = (await res.json()) as Array<{
      id?: number;
      title?: string;
      content?: string;
      url?: string;
    }>;
    if (!Array.isArray(topics)) return [];

    const scored: Array<{ score: number; offer: RawWebOffer }> = [];
    for (const t of topics) {
      const title = (t.title ?? "").trim();
      const content = (t.content ?? "").replace(/\s+/g, " ").trim();
      const url = (t.url ?? "").trim();
      if (!title || !url) continue;
      const hay = `${title} ${content.slice(0, 400)}`.toLowerCase();
      let score = 0;
      for (const term of filterTerms) {
        if (term.length >= 2 && hay.includes(term.toLowerCase())) score += 1;
      }
      if (filterTerms.length > 0 && score === 0) continue;

      const cityMatch = title.match(/[【\[（(]([^】\]）)]{1,12})[】\]）)]/);
      const cleanTitle = title.replace(/[【\[（(][^】\]）)]{1,16}[】\]）)]/g, " ").replace(/\s+/g, " ").trim();
      const parts = cleanTitle.split(/[-|｜/／·—–\s]{2,}|招聘|诚聘|直招|内推/).map((s) => s.trim()).filter(Boolean);
      const company = (parts[0] || "V2EX 招聘团队").slice(0, 32);
      const role = (parts[1] || cleanTitle).slice(0, 64);

      scored.push({
        score,
        offer: {
          company,
          role,
          location: cityMatch?.[1] || "中国 / 远程",
          region: "中国",
          source: "V2EX 酷工作",
          sourceKind: "posting",
          sourceUrl: url,
          companyUrl: "",
          snippet: content.slice(0, 420) || title,
          tags: ["V2EX", "中文直招"],
        },
      });
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.offer);
  } catch {
    return [];
  }
}

async function fetchEleduckJobOffers(
  filterTerms: string[],
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  try {
    const res = await fetchWithTimeout(
      "https://svc.eleduck.com/api/v1/posts?category=5&page=1",
      5500,
      "GET",
      signal,
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      posts?: Array<{
        id?: string;
        title?: string;
        full_title?: string;
        summary?: string;
        tags?: Array<{ name?: string }>;
      }>;
    };
    const posts = Array.isArray(data.posts) ? data.posts : [];
    const scored: Array<{ score: number; offer: RawWebOffer }> = [];

    for (const p of posts) {
      const title = (p.full_title || p.title || "").trim();
      const summary = (p.summary || "").replace(/\s+/g, " ").trim();
      if (!title || !p.id) continue;
      const tagNames = (p.tags ?? []).map((t) => t.name || "").filter(Boolean);
      const hay = `${title} ${summary} ${tagNames.join(" ")}`.toLowerCase();
      let score = 0;
      for (const term of filterTerms) {
        if (term.length >= 2 && hay.includes(term.toLowerCase())) score += 1;
      }
      if (filterTerms.length > 0 && score === 0) continue;

      const cleanTitle = title.replace(/[【\[][^】\]]+[】\]]/g, "").trim();
      const segments = cleanTitle.split(/[|｜\-—]/).map((s) => s.trim()).filter(Boolean);
      const company = (segments[0] || "电鸭远程团队").slice(0, 32);
      const role = (segments.slice(1).join(" · ") || cleanTitle).slice(0, 64);

      scored.push({
        score,
        offer: {
          company,
          role,
          location: "远程 / 中国",
          region: "中国",
          source: "电鸭社区",
          sourceKind: "posting",
          sourceUrl: `https://eleduck.com/posts/${p.id}`,
          companyUrl: "",
          snippet: summary.slice(0, 420) || title,
          tags: ["电鸭", ...tagNames.slice(0, 3)],
        },
      });
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.offer);
  } catch {
    return [];
  }
}

function detectPlatformLabel(url: string): string {
  const lower = url.toLowerCase();
  if (lower.includes("zhipin.com")) return "BOSS直聘";
  if (lower.includes("shixiseng.com")) return "实习僧";
  if (lower.includes("nowcoder.com")) return "牛客";
  if (lower.includes("maimai.cn")) return "脉脉";
  if (lower.includes("linkedin.com")) return "LinkedIn";
  if (lower.includes("lagou.com")) return "拉勾";
  if (lower.includes("liepin.com")) return "猎聘";
  return "";
}

function cleanDomesticKeyword(query: string): string {
  return query
    .replace(/实习生?|校招|应届生?|社招|招聘|岗位|方向|中国|北京|上海|深圳|杭州|广州/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "AI";
}

function inferCompanySizeFromScale(scale?: string): RawWebOffer["companySize"] {
  if (!scale) return undefined;
  if (/10000|2000以上|1000以上/.test(scale)) return "大厂";
  if (/500-999|1000-9999|500以上/.test(scale)) return "独角兽";
  if (/100-499|50-150/.test(scale)) return "精品小厂";
  if (/0-20|20-99|15-50/.test(scale)) return "早期创业";
  return undefined;
}

/**
 * Nowcoder (牛客广场) official public internship & campus job search API.
 * Covers hundreds of real Chinese tech/AI/internet companies with full JD, salary, and city.
 */
async function fetchNowcoderJobOffers(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const isCampus = /校招|应届|秋招|春招/.test(query) && !/实习/.test(query);
  const keyword = cleanDomesticKeyword(query).slice(0, 24);
  try {
    const res = await fetch("https://www.nowcoder.com/np-api/u/job/square-search", {
      method: "POST",
      signal: combineAbortSignal(5500, signal),
      headers: {
        "User-Agent": USER_AGENT,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        page: 1,
        pageSize: Math.min(10, Math.max(4, limit)),
        query: keyword,
        recruitType: isCampus ? 1 : 2,
      }),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      code?: number;
      data?: {
        datas?: Array<{
          data?: {
            id?: number;
            jobName?: string;
            ext?: string;
            jobCity?: string;
            salaryMin?: number;
            salaryMax?: number;
            salaryType?: number;
            recommendInternCompany?: {
              companyName?: string;
              companyShortName?: string;
              industryTagNameList?: string[];
              personScales?: string;
            };
          };
        }>;
      };
    };
    const items = json.data?.datas ?? [];
    const out: RawWebOffer[] = [];
    for (const row of items) {
      const d = row.data;
      if (!d?.id || !d.jobName) continue;
      const comp = d.recommendInternCompany;
      const company = (comp?.companyShortName || comp?.companyName || "牛客在招企业").trim();
      let jdText = "";
      if (d.ext) {
        try {
          const parsedExt = JSON.parse(d.ext) as { infos?: string; requirements?: string };
          jdText = [parsedExt.infos, parsedExt.requirements].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        } catch {
          jdText = "";
        }
      }
      const salary =
        d.salaryMin && d.salaryMax
          ? d.salaryType === 1
            ? `${d.salaryMin}-${d.salaryMax}元/天`
            : `${d.salaryMin}-${d.salaryMax}K`
          : undefined;
      out.push({
        company,
        companySize: inferCompanySizeFromScale(comp?.personScales),
        role: d.jobName.trim(),
        location: d.jobCity || "中国",
        salary,
        sector: comp?.industryTagNameList?.[0] || "互联网/科技",
        region: "中国",
        source: "牛客",
        sourceKind: "posting",
        sourceUrl: `https://www.nowcoder.com/jobs/detail/${d.id}`,
        companyUrl: "",
        snippet: jdText.slice(0, 480) || `${company} · ${d.jobName}`,
        tags: ["牛客", isCampus ? "校招" : "实习"],
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Xiaohongshu (小红书) official campus/intern careers API.
 * Often includes direct team/HR emails inside job qualifications.
 */
async function fetchXiaohongshuJobOffers(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const keyword = cleanDomesticKeyword(query).slice(0, 20);
  try {
    const res = await fetch(
      "https://job.xiaohongshu.com/websiterecruit/position/pageQueryPosition",
      {
        method: "POST",
        signal: combineAbortSignal(5000, signal),
        headers: {
          "User-Agent": USER_AGENT,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pageNum: 1,
          pageSize: Math.min(4, Math.max(2, limit)),
          positionName: keyword,
          recruitType: "intern",
        }),
      },
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      data?: {
        list?: Array<{
          positionId?: number;
          positionName?: string;
          workplace?: string;
          duty?: string;
          qualification?: string;
          jobType?: string;
        }>;
      };
    };
    return (json.data?.list ?? [])
      .filter((p) => p.positionId && p.positionName)
      .slice(0, Math.min(3, limit))
      .map((p) => ({
        company: "小红书",
        companySize: "大厂" as const,
        role: p.positionName!.trim(),
        location: p.workplace || "上海/北京/深圳",
        sector: p.jobType || "消费社交/AI",
        region: "中国",
        source: "小红书官网",
        sourceKind: "posting" as const,
        sourceUrl: `https://job.xiaohongshu.com/campus/position/${p.positionId}`,
        companyUrl: "https://www.xiaohongshu.com/",
        snippet: [p.duty, p.qualification]
          .filter(Boolean)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 520),
        tags: ["小红书", "实习"],
      }));
  } catch {
    return [];
  }
}

/**
 * Kuaishou (快手) official campus/intern careers API.
 */
async function fetchKuaishouJobOffers(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const keyword = cleanDomesticKeyword(query).slice(0, 20);
  try {
    const res = await fetch(
      "https://campus.kuaishou.cn/recruit/campus/e/api/v1/open/positions/simple",
      {
        method: "POST",
        signal: combineAbortSignal(5000, signal),
        headers: {
          "User-Agent": USER_AGENT,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pageNum: 1,
          pageSize: Math.min(4, Math.max(2, limit)),
          name: keyword,
          recruitProject: "intern",
        }),
      },
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      result?: {
        list?: Array<{
          id?: number;
          name?: string;
          description?: string;
          positionDemand?: string;
          workLocationDicts?: Array<{ name?: string }>;
        }>;
      };
    };
    return (json.result?.list ?? [])
      .filter((p) => p.id && p.name)
      .slice(0, Math.min(2, limit))
      .map((p) => ({
        company: "快手",
        companySize: "大厂" as const,
        role: p.name!.trim(),
        location: p.workLocationDicts?.map((d) => d.name).filter(Boolean).join("/") || "北京",
        sector: "内容/AI",
        region: "中国",
        source: "快手校招",
        sourceKind: "posting" as const,
        sourceUrl: `https://campus.kuaishou.cn/recruit/campus/e/#/campus/job-info/${p.id}`,
        companyUrl: "https://www.kuaishou.com/",
        snippet: [p.description, p.positionDemand]
          .filter(Boolean)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 480),
        tags: ["快手", "校招/实习"],
      }));
  } catch {
    return [];
  }
}

/**
 * Tencent (腾讯) official careers API.
 */
async function fetchTencentJobOffers(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const keyword = cleanDomesticKeyword(query).slice(0, 20);
  try {
    const res = await fetchWithTimeout(
      `https://careers.tencent.com/tencentcareer/api/post/Query?keyword=${encodeURIComponent(keyword)}&pageIndex=1&pageSize=${Math.min(4, Math.max(2, limit))}&language=zh-cn&area=cn`,
      5000,
      "GET",
      signal,
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      Data?: {
        Posts?: Array<{
          PostId?: string;
          RecruitPostName?: string;
          LocationName?: string;
          BGName?: string;
          CategoryName?: string;
          Responsibility?: string;
          PostURL?: string;
        }>;
      };
    };
    return (json.Data?.Posts ?? [])
      .filter((p) => p.RecruitPostName && p.PostURL)
      .slice(0, Math.min(2, limit))
      .map((p) => ({
        company: `腾讯${p.BGName ? ` (${p.BGName})` : ""}`,
        companySize: "大厂" as const,
        role: p.RecruitPostName!.trim(),
        location: p.LocationName || "深圳",
        sector: p.CategoryName || "互联网/AI",
        region: "中国",
        source: "腾讯官网",
        sourceKind: "posting" as const,
        sourceUrl: p.PostURL!.replace(/^http:\/\//i, "https://"),
        companyUrl: "https://www.tencent.com/",
        snippet: (p.Responsibility || "").replace(/\s+/g, " ").trim().slice(0, 460),
        tags: ["腾讯", p.BGName || "技术"].filter(Boolean),
      }));
  } catch {
    return [];
  }
}

async function fetchDeepSeekSearchOffers(
  query: string,
  limit: number,
  scale: CompanyScale,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return [];
  const baseHost = (process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com")
    .replace(/\/v1\/?$/i, "")
    .replace(/\/+$/, "");
  const endpoint = `${baseHost}/v1/tools/search`;
  const isChinese = /[\u4e00-\u9fa5]/.test(query);

  const channelQueries: Array<{ channel: string; q: string; count: number; priority: number }> = isChinese
    ? [
        {
          channel: "BOSS直聘",
          q: `site:zhipin.com/job_detail ${query} -site:cv.zhipin.com`,
          count: 4,
          priority: 3,
        },
        ...(scale === "startup"
          ? []
          : [
              {
                channel: "国内官方校招",
                q: `(site:jobs.bytedance.com OR site:careers.tencent.com OR site:job.xiaohongshu.com OR site:nowcoder.com/jobs/detail OR site:shixiseng.com/intern) ${query}`,
                count: 4,
                priority: 3,
              },
            ]),
        {
          channel: "DeepSeek全网直招",
          q: `${query} 招聘`,
          count: 4,
          priority: 2,
        },
      ]
    : [
        {
          channel: "ATS直招",
          q: `(site:boards.greenhouse.io OR site:jobs.ashbyhq.com OR site:jobs.lever.co OR site:wellfound.com/jobs) ${query}`,
          count: 5,
          priority: 3,
        },
        {
          channel: "DeepSeek Web Search",
          q: `${query} jobs hiring`,
          count: 5,
          priority: 2,
        },
      ];

  type DsSearchResult = {
    rerank_score?: number;
    title?: string;
    url?: string;
    snippet?: string;
    summary?: string;
  };

  async function runOne(ch: { channel: string; q: string; count: number; priority: number }) {
    if (signal?.aborted) return [] as Array<{ ch: typeof ch; item: DsSearchResult }>;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        signal: combineAbortSignal(7500, signal),
        body: JSON.stringify({
          query: ch.q,
          count: ch.count,
          ori_question: `查找正在招聘的「${query}」真实岗位`,
        }),
      });
      if (!res.ok) return [] as Array<{ ch: typeof ch; item: DsSearchResult }>;
      const data = (await res.json()) as { results?: DsSearchResult[] };
      return (data.results ?? []).map((item) => ({ ch, item }));
    } catch {
      return [] as Array<{ ch: typeof ch; item: DsSearchResult }>;
    }
  }

  const batches = await Promise.all(channelQueries.map(runOne));
  const seenUrls = new Set<string>();
  const out: RawWebOffer[] = [];

  for (const batch of batches) {
    for (const { ch, item } of batch) {
      const rawUrl = (item.url ?? "").trim().replace(/#\d+$/, "");
      const title = (item.title ?? "").trim();
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) continue;
      if (/cv\.zhipin\.com|简历模板/i.test(`${rawUrl} ${title}`)) continue;
      const normUrl = rawUrl.toLowerCase();
      if (seenUrls.has(normUrl)) continue;
      seenUrls.add(normUrl);

      let hostname = "";
      try {
        hostname = new URL(rawUrl).hostname.replace(/^www\./, "");
      } catch {
        continue;
      }

      const snippet = (item.summary || item.snippet || "").replace(/\s+/g, " ").trim().slice(0, 420);
      const isBoss = /zhipin\.com/i.test(hostname);
      const isByte = /bytedance\.com/i.test(hostname);
      const isTencent = /tencent\.com/i.test(hostname);
      const isXhs = /xiaohongshu\.com/i.test(hostname);

      const salaryMatch = title.match(/\d+\s*[-~]\s*\d+\s*(?:元\/天|k|K|万)/);
      const salary = salaryMatch ? salaryMatch[0] : undefined;

      let company = "";
      let role = title;

      if (isBoss) {
        const companyFromSnippet =
          snippet.match(/(?:公司|团队|企业)[:：\s]*([^\s，,。；;]{2,18})/)?.[1] ||
          snippet.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,14}(?:科技|网络|信息|软件|智能|互联网|数据|集团)(?:有限)?(?:公司)?)/)?.[1];
        company = companyFromSnippet || "BOSS直聘在招团队";
        // If title is only salary (e.g. "200-250元/天"), derive a cleaner role label from snippet or query
        if (!title || /^\d+\s*[-~]\s*\d+/.test(title)) {
          const roleLine = snippet.match(/(?:职位名称|岗位|招聘)[:：\s]*([^\s，,。；;]{3,28})/)?.[1];
          role = roleLine || `${query}（BOSS直聘）`;
        }
      } else if (isByte) {
        company = "字节跳动 ByteDance";
        const roleLine = snippet.match(/([^\s。；;]{2,24}(?:实习生|工程师|开发|算法|产品)[^\s。；;]{0,16})/)?.[1];
        role = roleLine || query;
      } else if (isTencent) {
        company = "腾讯 Tencent";
        role = title.replace(/腾讯.*招聘/g, "").trim() || query;
      } else if (isXhs) {
        company = "小红书 Xiaohongshu";
        role = title.replace(/小红书.*招聘/g, "").trim() || query;
      } else {
        const parts = title.split(/\s*[|｜–—-]\s*/).map((p) => p.trim()).filter(Boolean);
        if (parts.length >= 2) {
          role = parts[0]!.slice(0, 64);
          company = parts.at(-1)!.replace(/领英职位|The Muse|Accel Job Board/gi, "").trim().slice(0, 32) || hostname.split(".")[0] || "目标公司";
        } else {
          role = title.slice(0, 64) || query;
          company = hostname.split(".")[0] || "目标公司";
        }
      }

      const platformLabel = isBoss
        ? "BOSS直聘 (DeepSeek Search)"
        : detectPlatformLabel(rawUrl) || `DeepSeek Search (${hostname})`;

      out.push({
        company,
        role: role.slice(0, 64),
        location: "",
        ...(salary ? { salary } : {}),
        relevance: Math.round((item.rerank_score ?? 1) * 3 + ch.priority * 2),
        sourceKind: "posting",
        source: platformLabel,
        sourceUrl: rawUrl,
        companyUrl: isBoss ? "" : isByte ? "https://www.bytedance.com" : isTencent ? "https://www.tencent.com" : isXhs ? "https://www.xiaohongshu.com" : "",
        snippet,
        tags: [query, ch.channel, ...(salary ? [salary] : [])],
      });
    }
  }

  return out
    .sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0))
    .slice(0, limit);
}

async function fetchTavilyOffers(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const apiKey = process.env.TAVILY_API_KEY?.trim();
  if (!apiKey) return [];
  try {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: combineAbortSignal(7000, signal),
      body: JSON.stringify({
        api_key: apiKey,
        query: `${query} hiring OR jobs OR 招聘 (site:zhipin.com OR site:shixiseng.com OR site:nowcoder.com OR site:maimai.cn OR site:linkedin.com/jobs OR site:jobs.ashbyhq.com OR site:boards.greenhouse.io OR site:jobs.lever.co OR site:ycombinator.com/companies)`,
        search_depth: "basic",
        max_results: Math.min(10, Math.max(4, limit)),
      }),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    const out: RawWebOffer[] = [];
    for (const item of data.results ?? []) {
      const url = (item.url ?? "").trim();
      const title = (item.title ?? "").trim();
      if (!url || !title || !/^https?:\/\//i.test(url)) continue;
      let hostname = "";
      try {
        hostname = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        continue;
      }
      const platformLabel = detectPlatformLabel(url);
      const isJobBoard =
        Boolean(platformLabel) ||
        /greenhouse|lever|ashbyhq|workable|smartrecruiters|breezy|ycombinator|jobs\.|careers\./i.test(
          url,
        );
      const companyGuess =
        title.split(/[-|｜@–—:：_]/).at(-1)?.trim().slice(0, 32) ||
        hostname.split(".")[0] ||
        "目标公司";
      out.push({
        company: companyGuess,
        role: title.split(/[-|｜@–—_]/)[0]?.trim().slice(0, 64) || query,
        location: "",
        sourceKind: isJobBoard ? "posting" : "lead",
        source: platformLabel || `Tavily (${hostname})`,
        sourceUrl: url,
        companyUrl: isJobBoard ? "" : `https://${hostname}`,
        snippet: (item.content ?? "").trim().slice(0, 420),
        tags: [query, platformLabel || "Tavily Web Search"],
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchSearxngOffers(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return [];
  const base = process.env.SEARXNG_URL?.trim().replace(/\/+$/, "");
  if (!base) return [];
  try {
    const searchUrl = `${base}/search?q=${encodeURIComponent(
      `${query} jobs OR careers OR 招聘`,
    )}&format=json&language=auto`;
    const res = await fetchWithTimeout(searchUrl, 6500, "GET", signal);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    const out: RawWebOffer[] = [];
    for (const item of (data.results ?? []).slice(0, Math.min(10, Math.max(4, limit)))) {
      const url = (item.url ?? "").trim();
      const title = (item.title ?? "").trim();
      if (!url || !title || !/^https?:\/\//i.test(url)) continue;
      let hostname = "";
      try {
        hostname = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        continue;
      }
      const isJobBoard = /greenhouse|lever|ashbyhq|workable|jobs\.|careers\.|zhaopin|boss|lagou/i.test(
        url,
      );
      const companyGuess =
        title.split(/[-|｜@–—:：]/).at(-1)?.trim().slice(0, 32) ||
        hostname.split(".")[0] ||
        "目标公司";
      out.push({
        company: companyGuess,
        role: title.split(/[-|｜@–—]/)[0]?.trim().slice(0, 64) || query,
        location: "",
        sourceKind: isJobBoard ? "posting" : "lead",
        source: `SearXNG (${hostname})`,
        sourceUrl: url,
        companyUrl: isJobBoard ? "" : `https://${hostname}`,
        snippet: (item.content ?? "").trim().slice(0, 420),
        tags: [query, "SearXNG Meta-Search"],
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function enrichShortPostingSnippets(
  offers: RawWebOffer[],
  signal?: AbortSignal,
): Promise<RawWebOffer[]> {
  if (signal?.aborted) return offers;
  const toEnrich = offers
    .filter(
      (o) =>
        o.sourceKind === "posting" &&
        o.snippet.length < 80 &&
        /^https:\/\//i.test(o.sourceUrl),
    )
    .slice(0, 2);
  if (toEnrich.length === 0) return offers;

  await Promise.allSettled(
    toEnrich.map(async (offer) => {
      if (signal?.aborted) return;
      try {
        const validated = await validateSafeUrl(offer.sourceUrl, {
          allowedProtocols: ["https:"],
          allowNonStandardPorts: false,
        });
        if (signal?.aborted) return;
        const res = await fetchWithTimeout(`https://r.jina.ai/${validated.url.href}`, 4500, "GET", signal);
        if (!res.ok) {
          await res.cancel();
          return;
        }
        const text = (await res.text())
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 600);
        if (text.length > offer.snippet.length + 40) {
          offer.snippet = text;
        }
      } catch {
        // Keep original snippet if Jina Reader is unavailable
      }
    }),
  );
  return offers;
}

const LIVE_FEED_CACHE_TTL_MS = 5 * 60 * 1000;
const LIVE_FEED_CACHE_MAX = 64;

interface CachedLiveFeed {
  expiresAt: number;
  offers: RawWebOffer[];
}

export function getLiveFeedCache(): Map<string, CachedLiveFeed> {
  const g = globalThis as unknown as { __offerhuntLiveFeedCache?: Map<string, CachedLiveFeed> };
  if (!g.__offerhuntLiveFeedCache) g.__offerhuntLiveFeedCache = new Map();
  return g.__offerhuntLiveFeedCache;
}

export async function searchInternetOffers(params: {
  query: string;
  targetCompanies?: string[];
  companyScale?: CompanyScale;
  salt?: string;
  excludeCompanies?: string[];
  limit?: number;
  signal?: AbortSignal;
}): Promise<{
  offers: RawWebOffer[];
  liveFetchedCount: number;
  sourcesTried: string[];
  expandedQueries: string[];
}> {
  const signal = params.signal;
  const limit = Math.min(Math.max(params.limit ?? 8, 1), 16);
  const scale: CompanyScale = params.companyScale ?? "all";
  const salt = params.salt || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const excludeCompanies = params.excludeCompanies ?? [];
  const plan = expandSearchQuery(params.query);
  const sourcesTried: string[] = [];
  const expandedQueries = [...new Set([plan.originalQuery, ...plan.englishQueries])];
  const results: RawWebOffer[] = [];
  const fetchLimit = Math.min(Math.max(limit * 2, 10), 16);

  if (params.targetCompanies && params.targetCompanies.length > 0) {
    sourcesTried.push("user-target-companies");
    for (const raw of params.targetCompanies.slice(0, 4)) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const isUrl = /^https?:\/\//i.test(cleaned);
      const companyUrl = isUrl
        ? cleaned
        : `https://${cleaned.toLowerCase().replace(/[^a-z0-9.-]/g, "")}${cleaned.includes(".") ? "" : ".com"}`;
      const companyName = isUrl
        ? (() => {
            try {
              return new URL(cleaned).hostname.replace(/^www\./, "").split(".")[0] ?? cleaned;
            } catch {
              return cleaned;
            }
          })()
        : cleaned;
      results.push({
        company: companyName,
        role: plan.originalQuery,
        location: "",
        sourceKind: "lead",
        source: "Direct Company Target",
        sourceUrl: companyUrl,
        companyUrl,
        snippet: `用户指定的目标用人单位：${companyName}（${companyUrl}），需结合其官网审美与产品方向定制简历与直投文案。`,
        tags: [plan.originalQuery, "Direct Outreach"],
      });
    }
  }

  sourcesTried.push(
    "nowcoder.com/np-api/u/job/square-search",
    "job.xiaohongshu.com/websiterecruit",
    "campus.kuaishou.cn/recruit/campus",
    "careers.tencent.com/tencentcareer",
    "v2ex.com/api/topics/jobs",
    "eleduck.com/api/v1/posts",
    "remotive.com/api/remote-jobs",
    "arbeitnow.com/api/job-board-api",
    "remoteok.com/api",
    "jobicy.com/api/v2/remote-jobs",
    "himalayas.app/jobs/api",
    "weworkremotely.com/remote-jobs.rss",
  );
  if (scale !== "startup") sourcesTried.push("greenhouse.io/job-boards");
  if (process.env.DEEPSEEK_API_KEY?.trim()) sourcesTried.push("deepseek/v1/tools/search");
  if (process.env.TAVILY_API_KEY?.trim()) sourcesTried.push("tavily.com/search");
  if (process.env.SEARXNG_URL?.trim()) sourcesTried.push("searxng/meta-search");

  const allowedSizes =
    scale === "startup" ? ["早期创业", "精品小厂"] : scale === "bigtech" ? ["独角兽", "大厂"] : null;
  const feedCacheKey = `${plan.originalQuery.trim().toLowerCase()}|${scale}`;
  const feedCache = getLiveFeedCache();
  const cachedFeed = feedCache.get(feedCacheKey);
  let liveOffers: RawWebOffer[];

  if (cachedFeed && cachedFeed.expiresAt > Date.now()) {
    liveOffers = cachedFeed.offers;
    sourcesTried.push("edge-cache-hit");
  } else if (signal?.aborted) {
    liveOffers = [];
  } else {
    const isChineseQuery = /[\u4e00-\u9fa5]/.test(plan.originalQuery);
    const hasDeepSeek = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
    // Keep total subrequests well under Cloudflare Workers' 50-subrequest limit
    const runGlobalBoards = !hasDeepSeek || !isChineseQuery;
    const greenhouseLimit = hasDeepSeek ? (isChineseQuery ? 0 : 4) : isChineseQuery ? 3 : 5;

    const [
      nowcoder,
      xiaohongshu,
      kuaishou,
      tencent,
      v2ex,
      eleduck,
      primaryRemotive,
      arbeitnow,
      remoteok,
      jobicy,
      himalayas,
      wwr,
      greenhouse,
      deepseekSearch,
      tavily,
      searxng,
    ] = await Promise.all([
      isChineseQuery ? fetchNowcoderJobOffers(plan.originalQuery, fetchLimit, signal) : Promise.resolve([]),
      isChineseQuery && !hasDeepSeek && scale !== "startup"
        ? fetchXiaohongshuJobOffers(plan.originalQuery, fetchLimit, signal)
        : Promise.resolve([]),
      isChineseQuery && !hasDeepSeek && scale !== "startup"
        ? fetchKuaishouJobOffers(plan.originalQuery, fetchLimit, signal)
        : Promise.resolve([]),
      isChineseQuery && scale !== "startup"
        ? fetchTencentJobOffers(plan.originalQuery, fetchLimit, signal)
        : Promise.resolve([]),
      isChineseQuery ? fetchV2exJobOffers(plan.filterTerms, fetchLimit, signal) : Promise.resolve([]),
      isChineseQuery && !hasDeepSeek
        ? fetchEleduckJobOffers(plan.filterTerms, fetchLimit, signal)
        : Promise.resolve([]),
      runGlobalBoards
        ? fetchRemotiveOffers(plan.englishQueries[0] ?? plan.originalQuery, plan.filterMatchers, fetchLimit, 4500, signal)
        : Promise.resolve([]),
      runGlobalBoards && !hasDeepSeek
        ? fetchArbeitnowOffers(plan.filterMatchers, fetchLimit, 4500, signal)
        : Promise.resolve([]),
      runGlobalBoards && !hasDeepSeek
        ? fetchRemoteOkOffers(plan.filterMatchers, fetchLimit, 5000, signal)
        : Promise.resolve([]),
      runGlobalBoards && !hasDeepSeek && !isChineseQuery
        ? fetchJobicyOffers(plan.filterMatchers, fetchLimit, 5000, signal)
        : Promise.resolve([]),
      runGlobalBoards && !hasDeepSeek
        ? fetchHimalayasOffers(plan.filterMatchers, fetchLimit, 5000, signal)
        : Promise.resolve([]),
      runGlobalBoards && !hasDeepSeek && !isChineseQuery
        ? fetchWwrOffers(plan.filterMatchers, fetchLimit, 5000, signal)
        : Promise.resolve([]),
      greenhouseLimit > 0
        ? fetchGreenhouseOffers(plan.filterMatchers, fetchLimit, scale, 4500, greenhouseLimit, signal)
        : Promise.resolve([]),
      fetchDeepSeekSearchOffers(plan.originalQuery, fetchLimit, scale, signal),
      fetchTavilyOffers(plan.originalQuery, fetchLimit, signal),
      fetchSearxngOffers(plan.originalQuery, fetchLimit, signal),
    ]);
    const remotive =
      signal?.aborted || !runGlobalBoards || primaryRemotive.length > 0 || !plan.englishQueries[1]
        ? primaryRemotive
        : await fetchRemotiveOffers(plan.englishQueries[1], plan.filterMatchers, fetchLimit, 3500, signal);

    const domesticLive = [
      ...deepseekSearch.filter((o) => /BOSS直聘|字节|腾讯|小红书|nowcoder|shixiseng/i.test(`${o.source} ${o.company} ${o.sourceUrl}`)),
      ...nowcoder,
      ...xiaohongshu,
      ...kuaishou,
      ...tencent,
      ...v2ex,
      ...eleduck,
    ];
    const globalLive = [
      ...deepseekSearch.filter((o) => !/BOSS直聘|字节|腾讯|小红书|nowcoder|shixiseng/i.test(`${o.source} ${o.company} ${o.sourceUrl}`)),
      ...tavily,
      ...searxng,
      ...greenhouse,
      ...remotive,
      ...arbeitnow,
      ...remoteok,
      ...jobicy,
      ...himalayas,
      ...wwr,
    ];
    liveOffers = (isChineseQuery ? [...domesticLive, ...globalLive] : [...globalLive, ...domesticLive])
      .map(withKnownCompanySize)
      .filter((offer) => !allowedSizes || !offer.companySize || allowedSizes.includes(offer.companySize));

    if (!signal?.aborted && liveOffers.length > 0) {
      if (feedCache.size >= LIVE_FEED_CACHE_MAX) {
        const oldestKey = feedCache.keys().next().value;
        if (oldestKey) feedCache.delete(oldestKey);
      }
      feedCache.set(feedCacheKey, {
        expiresAt: Date.now() + LIVE_FEED_CACHE_TTL_MS,
        offers: liveOffers,
      });
    }
  }

  const indie = scale === "bigtech" ? [] : buildStartupIndieTargets(plan, limit, salt, excludeCompanies);
  const large = scale === "startup" ? [] : buildHighSignalTargets(plan, limit, salt, excludeCompanies);
  if (indie.length) sourcesTried.push("curated-startup-indie-targets");
  if (large.length) sourcesTried.push("curated-high-signal-targets");

  const asksSenior =
    /高级|资深|主管|总监|负责人|架构师|senior|staff|principal|lead|head|director|architect/i.test(
      plan.originalQuery,
    );
  const seniorPattern =
    /\b(?:senior|sr\.?|staff|principal|lead|head|director|architect|vp|chief|cto)\b|高级|资深|主管|总监|负责人|首席|架构师/i;
  const candidates = [...results, ...liveOffers, ...indie, ...large].filter(
    (offer) => offer.source === "Direct Company Target" || asksSenior || !seniorPattern.test(offer.role),
  );
  const offers = await enrichShortPostingSnippets(
    selectDiverseOffers(candidates, {
      limit,
      excludeCompanies,
      salt,
    }),
    signal,
  );

  return {
    offers,
    liveFetchedCount: offers.filter((offer) => offer.sourceKind === "posting").length,
    sourcesTried,
    expandedQueries,
  };
}

function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
