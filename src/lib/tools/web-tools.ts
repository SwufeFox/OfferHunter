import type { GhFindSnapshot } from "@/lib/storage/db";
import type {
  VerifiableLinkAudit,
} from "@/lib/types";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function fetchWithTimeout(url: string, timeoutMs = 6500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
      },
      redirect: "follow",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies whether candidate portfolio / GitHub URLs are publicly reachable
 * (OfferHunter's "作品链接无需登录即可公开查看" rule).
 */
export async function auditUrlsAccessibility(urls: string[]): Promise<VerifiableLinkAudit[]> {
  const unique = [...new Set(urls.map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u)))].slice(
    0,
    6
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

      try {
        const res = await fetchWithTimeout(url, 5000);
        if (res.ok) {
          return {
            url,
            label,
            status: "reachable",
            httpStatus: res.status,
            note: `公开可访问（HTTP ${res.status}），招聘方可直接核验。`,
          };
        }
        return {
          url,
          label,
          status: "unreachable",
          httpStatus: res.status,
          note: `返回 HTTP ${res.status}，请确认仓库/站点是否已设为公开或链接拼写有误。`,
        };
      } catch (err) {
        return {
          url,
          label,
          status: "unreachable",
          note: `请求超时或无法连接（${err instanceof Error ? err.message : "network error"}），建议确认国内/国际网络可访问性。`,
        };
      }
    })
  );
}

export type CompanyScale = "all" | "startup" | "bigtech";

export interface RawWebOffer {
  company: string;
  companySize?: "早期创业" | "精品小厂" | "独角兽" | "大厂";
  role: string;
  location: string;
  salary?: string;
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

interface ExpandedSearchPlan {
  originalQuery: string;
  isNonEnglish: boolean;
  isInternship: boolean;
  domainKey: RoleDomainKey;
  englishQueries: string[];
  filterTerms: string[];
}

interface CuratedCompanySeed {
  company: string;
  companySize?: "早期创业" | "精品小厂" | "独角兽" | "大厂";
  companyUrl: string;
  sourceUrl: string;
  roleTemplate: (isInternship: boolean) => string;
  snippet: string;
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
    pattern: /ai\s*工程|算法|大模型|llm|agent|机器学习|深度学习|nlp|cv|rag|多模态/i,
    englishQueries: ["AI engineer", "machine learning engineer"],
    filterTerms: ["ai", "ml", "machine", "learning", "llm", "agent", "python", "nlp", "data"],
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
      roleTemplate: (intern) => (intern ? "内容运营实习生（社区生态方向）" : "内容运营专员（社区与创作者增长）"),
      snippet: "负责垂类优质内容选题策划、创作者冷启动与爆款复盘；看重网感、数据归因能力（CTR/互动率/完播率）及个人公开内容作品集。",
      tags: ["内容运营", "社区增长", "选题策划", "数据复盘"],
    },
    {
      company: "哔哩哔哩 Bilibili",
      companyUrl: "https://www.bilibili.com",
      sourceUrl: "https://jobs.bilibili.com",
      roleTemplate: (intern) => (intern ? "内容运营实习生（知识/科技区）" : "内容运营（UP主生态与活动策划）"),
      snippet: "策划垂类征稿活动与热门话题，联动 UP 主提升投稿活跃与播放转化；偏好有校园自媒体、B站/公众号运营实战数据的候选人。",
      tags: ["内容运营", "UP主生态", "活动策划", "新媒体"],
    },
    {
      company: "少数派 sspai",
      companyUrl: "https://sspai.com",
      sourceUrl: "https://sspai.com",
      roleTemplate: (intern) => (intern ? "新媒体与内容编辑实习生" : "内容运营与专题编辑"),
      snippet: "围绕效率工具、AI 应用与数字生活方式产出高质量选题与专题栏目；强调文字审美、结构化表达和独立策展能力。",
      tags: ["内容编辑", "科技媒体", "效率工具", "专题策划"],
    },
  ],
  growth_ops: [
    {
      company: "飞书 Feishu",
      companyUrl: "https://www.feishu.cn",
      sourceUrl: "https://jobs.bytedance.com",
      roleTemplate: (intern) => (intern ? "产品运营实习生（效率协作与AI）" : "用户增长与产品运营"),
      snippet: "搭建用户分层触达、最佳实践模板生态与活动转化漏斗，通过留存与活跃数据迭代运营策略；看重逻辑清晰与项目闭环能力。",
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
      snippet: "拆解拉新、首单转化与复购核心指标，结合 SQL/Excel 数据洞察落地策略优化，看重务实执行与量化结果。",
      tags: ["增长运营", "SQL", "指标拆解", "本地生活"],
    },
  ],
  ai_pm: [
    {
      company: "月之暗面 Kimi",
      companyUrl: "https://www.kimi.com",
      sourceUrl: "https://www.moonshot.cn",
      roleTemplate: (intern) => (intern ? "AI 产品经理实习生" : "AI 产品经理（大模型应用）"),
      snippet: "定义大模型对话、长文本与 Agent 工作流产品体验，构建评测集并协同算法迭代效果；极度看重 AI 原生直觉与真实 Demo 作品。",
      tags: ["AI产品", "大模型", "Prompt/Eval", "Agent"],
    },
    {
      company: "MiniMax",
      companyUrl: "https://www.minimaxi.com",
      sourceUrl: "https://www.minimaxi.com",
      roleTemplate: (intern) => (intern ? "AI 产品实习生（多模态/Agent）" : "AI 产品经理（多模态与开放平台）"),
      snippet: "深入多模态模型与开发者平台场景，完成需求抽象、竞品拆解与核心指标验证，偏好动手搭过 AI 应用的候选人。",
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
      snippet: "负责高交互 Web 应用、AI 工作台与前端工程化建设；看重 React/TypeScript 基础、性能优化实践与可公开访问的在线作品。",
      tags: ["前端", "React", "TypeScript", "性能优化"],
    },
    {
      company: "Vercel",
      companyUrl: "https://vercel.com",
      sourceUrl: "https://vercel.com/careers",
      roleTemplate: (intern) => (intern ? "Frontend Engineering Intern" : "Frontend / Design Engineer"),
      snippet: "Build fast, accessible web experiences with Next.js, React, and modern design systems; values public GitHub repos and shipped live demos.",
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
      snippet: "负责高并发微服务架构设计与稳定性治理，看重扎实的计算机基础、数据库调优及可量化的线上性能改进。",
      tags: ["后端", "Go", "分布式", "高并发"],
    },
    {
      company: "PingCAP",
      companyUrl: "https://www.pingcap.com",
      sourceUrl: "https://www.pingcap.com/careers",
      roleTemplate: (intern) => (intern ? "基础架构/后端实习生" : "后端研发工程师（云原生/数据库）"),
      snippet: "参与 TiDB 云服务与分布式存储生态研发；非常看重 GitHub 开源 PR、系统调试能力与清晰技术文档。",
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
      snippet: "端到端交付 Next.js/React 前端与 Node/Python 后端服务，快速迭代 AI 原生产品原型并上线验证。",
      tags: ["全栈", "TypeScript", "Next.js", "Node/Python"],
    },
    {
      company: "月之暗面 Kimi",
      companyUrl: "https://www.kimi.com",
      sourceUrl: "https://www.moonshot.cn",
      roleTemplate: (intern) => (intern ? "全栈工程实习生（AI 产品研发）" : "全栈工程师（大模型应用）"),
      snippet: "负责 Kimi Web/App 交互体验与后端流式推理编排，偏好能独立从 0 到 1 上线项目的极客型工程师。",
      tags: ["全栈", "AI应用", "TypeScript", "流式交互"],
    },
    {
      company: "Vercel",
      companyUrl: "https://vercel.com",
      sourceUrl: "https://vercel.com/careers",
      roleTemplate: (intern) => (intern ? "Fullstack Software Engineering Intern" : "Fullstack Software Engineer"),
      snippet: "Ship end-to-end developer tools, AI SDK integrations, and high-throughput web infrastructure.",
      tags: ["Fullstack", "Next.js", "TypeScript", "AI SDK"],
    },
  ],
  ai_eng: [
    {
      company: "MiniMax",
      companyUrl: "https://www.minimaxi.com",
      sourceUrl: "https://www.minimaxi.com",
      roleTemplate: (intern) => (intern ? "AI 应用/Agent 研发实习生" : "AI 工程师（Agent 与推理应用）"),
      snippet: "构建多步 Agent 编排、工具调用评测与推理加速链路；看重 GitHub 硬核代码、评测基准设计与工程落地速度。",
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
      snippet: "通过 SQL/Python 拆解业务波动与实验归因，输出可落地的经营建议；看重指标体系思维与清晰结论表达。",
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
      snippet: "Craft intuitive creative tools and systems; values high craft, interactive prototypes, and clear design rationale.",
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
      snippet: "联动全球 KOL 与科技媒体推进新品发布传播，偏好双语表达流利、懂短视频内容爆款逻辑的候选人。",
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
      const englishQueries = [...new Set([
        ...rule.englishQueries,
        ...(asciiTokens.length > 0 ? [asciiTokens.join(" ")] : []),
      ])].slice(0, 3);
      const filterTerms = [...new Set([...rule.filterTerms, ...asciiTokens])];
      return {
        originalQuery,
        isNonEnglish,
        isInternship,
        domainKey: rule.domainKey,
        englishQueries,
        filterTerms,
      };
    }
  }

  const fallbackEnglish =
    asciiTokens.length > 0 ? asciiTokens.join(" ") : isNonEnglish ? "software product operations" : originalQuery;
  return {
    originalQuery,
    isNonEnglish,
    isInternship,
    domainKey: "general",
    englishQueries: [fallbackEnglish],
    filterTerms:
      asciiTokens.length > 0
        ? asciiTokens
        : fallbackEnglish
            .toLowerCase()
            .split(/[\s,/]+/)
            .filter((t) => t.length >= 2),
  };
}

const STARTUP_INDIE_TARGETS: Partial<Record<RoleDomainKey, CuratedCompanySeed[]>> = {
  content_ops: [
    {
      company: "小宇宙 / 即刻 (xiaoyuzhoufm.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.xiaoyuzhoufm.com",
      sourceUrl: "https://www.xiaoyuzhoufm.com",
      roleTemplate: (intern) => (intern ? "播客与兴趣社区内容运营实习生" : "内容生态与社区运营（精品小厂）"),
      snippet: "专注高质量播客与同好社区生态，扁平化团队不卷 PPT；极度看重网感、独立审美、懂梗与真实社区冷启动经验。",
      tags: ["精品小厂", "播客社区", "内容运营", "同好文化"],
    },
    {
      company: "机核网 GCORES (gcores.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.gcores.com",
      sourceUrl: "https://www.gcores.com",
      roleTemplate: (intern) => (intern ? "泛娱乐/亚文化内容编辑实习生" : "内容策划与播客/视频运营"),
      snippet: "国内头部独立游戏与亚文化内容厂牌，涵盖播客、视频、线下核聚变活动；偏好有鲜明个人表达与强内容操盘力的创作者。",
      tags: ["独立厂牌", "亚文化", "内容策划", "线下活动"],
    },
    {
      company: "TapTap 心动 (taptap.cn)",
      companySize: "精品小厂",
      companyUrl: "https://www.taptap.cn",
      sourceUrl: "https://www.taptap.cn",
      roleTemplate: (intern) => (intern ? "玩家社区内容运营实习生" : "社区运营（游戏与创作者生态）"),
      snippet: "不联运、重口碑的独立玩家社区与开发者平台；欢迎反套路、真懂玩家语境与弹幕/梗文化的内容运营。",
      tags: ["玩家社区", "内容生态", "创作者运营", "口碑驱动"],
    },
    {
      company: "少数派 sspai (sspai.com)",
      companySize: "精品小厂",
      companyUrl: "https://sspai.com",
      sourceUrl: "https://sspai.com",
      roleTemplate: (intern) => (intern ? "新媒体与专题编辑实习生" : "内容运营与数字生活编辑"),
      snippet: "小而美的科技与效率媒体团队，强调文字质感、专题策划与社区专栏运营，适合厌倦大厂流水线的创作者。",
      tags: ["独立媒体", "专题编辑", "远程友好", "精品小厂"],
    },
    {
      company: "看理想 Vistopia (vistopia.com.cn)",
      companySize: "精品小厂",
      companyUrl: "https://www.vistopia.com.cn",
      sourceUrl: "https://www.vistopia.com.cn",
      roleTemplate: (intern) => (intern ? "播客与文化内容策划实习生" : "文化音频与新媒体内容运营"),
      snippet: "精品文化音频与视频厂牌，深耕深度播客、青年文化与公共表达，极度看重叙事审美与原创内容把控力。",
      tags: ["文化厂牌", "深度播客", "内容策划", "精品小厂"],
    },
    {
      company: "鹰角网络 Hypergryph (hypergryph.com)",
      companySize: "精品小厂",
      companyUrl: "https://www.hypergryph.com",
      sourceUrl: "https://jobs.hypergryph.com",
      roleTemplate: (intern) => (intern ? "玩家社区与二创生态实习生" : "社区内容运营（二创与同人生态）"),
      snippet: "以极致先锋审美与高粘性玩家二创社区著称的独立游戏厂商，欢迎真懂二创梗文化与社区氛围的运营者。",
      tags: ["先锋审美", "二创生态", "游戏社区", "上海"],
    },
    {
      company: "三顿半 Saturnbird (saturnbird.com)",
      companySize: "早期创业",
      companyUrl: "https://www.saturnbird.com",
      sourceUrl: "https://www.saturnbird.com",
      roleTemplate: (intern) => (intern ? "品牌内容与社群体验实习生" : "品牌内容策划与用户社群运营"),
      snippet: "以高辨识度视觉美学与“返航计划”线下社群著称的新消费精品团队，看重创意表达与线下同好联动能力。",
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
      roleTemplate: (intern) => (intern ? "前端工程实习生（React/Next.js）" : "Frontend Engineer (Developer Tools)"),
      snippet: "出海开发者 PaaS 创业团队，追求极致部署体验与交互细节；看重 GitHub 公开项目、审美与端到端交付力。",
      tags: ["早期创业", "开发者工具", "Next.js", "全远程"],
    },
    {
      company: "Dify.AI (dify.ai)",
      companySize: "早期创业",
      companyUrl: "https://dify.ai",
      sourceUrl: "https://dify.ai",
      roleTemplate: (intern) => (intern ? "前端开发实习生（AI Workflow 画布）" : "前端工程师（开源 LLM 平台）"),
      snippet: "全球高星开源 LLM 应用开发平台，聚焦可视化编排画布与复杂 React 状态管理；欢迎开源贡献者。",
      tags: ["开源创业", "AI Workflow", "React", "TypeScript"],
    },
    {
      company: "Linear (linear.app)",
      companySize: "精品小厂",
      companyUrl: "https://linear.app",
      sourceUrl: "https://linear.app/careers",
      roleTemplate: (intern) => (intern ? "Frontend Craft Intern" : "Product Frontend Engineer"),
      snippet: "极客审美标杆小团队，追求 60fps 本地优先交互与像素级工艺；最看重个人作品集与对软件手艺的执着。",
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
      snippet: "面向全球开发者定义 AI Workflow 与 Agent 交互范式，偏好自己能写 Demo、懂提示词工程的实干型 PM。",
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

function prioritizeUnseen<T extends { company: string }>(
  items: T[],
  excludeCompanies: string[],
  salt: string
): T[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
  const excludedSet = excludeCompanies.map(norm).filter(Boolean);
  const isExcluded = (company: string) => {
    const c = norm(company);
    return excludedSet.some((ex) => ex && (c.includes(ex) || ex.includes(c)));
  };
  const fresh = items.filter((item) => !isExcluded(item.company));
  const seen = items.filter((item) => isExcluded(item.company));
  return [...saltedShuffle(fresh, `${salt}:fresh`), ...saltedShuffle(seen, `${salt}:seen`)];
}

function mapSeedToOffer(
  seed: CuratedCompanySeed,
  plan: ExpandedSearchPlan,
  sourceLabel: string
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
    sourceKind: "lead",
    source: sourceLabel,
    sourceUrl: seed.sourceUrl,
    companyUrl: seed.companyUrl,
    snippet: seed.snippet,
    tags: seed.tags,
  };
}

function buildStartupIndieTargets(
  plan: ExpandedSearchPlan,
  count: number,
  salt: string,
  excludeCompanies: string[]
): RawWebOffer[] {
  const domainSeeds =
    STARTUP_INDIE_TARGETS[plan.domainKey] ??
    (plan.domainKey === "marketing" ? STARTUP_INDIE_TARGETS.content_ops : undefined) ??
    (plan.domainKey === "fullstack" || plan.domainKey === "backend"
      ? STARTUP_INDIE_TARGETS.frontend
      : undefined) ??
    (plan.domainKey === "pm" || plan.domainKey === "design"
      ? STARTUP_INDIE_TARGETS.ai_pm
      : undefined) ??
    STARTUP_INDIE_TARGETS.general ??
    [];
  const merged = [...domainSeeds, ...(STARTUP_INDIE_TARGETS.general ?? [])];
  const seen = new Set<string>();
  const uniqueSeeds: CuratedCompanySeed[] = [];
  for (const s of merged) {
    if (seen.has(s.company)) continue;
    seen.add(s.company);
    uniqueSeeds.push(s);
  }
  const ranked = prioritizeUnseen(uniqueSeeds, excludeCompanies, `${salt}:indie`);
  return ranked.slice(0, count).map((seed) =>
    mapSeedToOffer(seed, plan, "精品小厂与早期创业公司库（高成长/扁平团队）")
  );
}

function buildHighSignalTargets(
  plan: ExpandedSearchPlan,
  count: number,
  salt: string,
  excludeCompanies: string[]
): RawWebOffer[] {
  const seeds = CURATED_HIGH_SIGNAL_TARGETS[plan.domainKey] ?? CURATED_HIGH_SIGNAL_TARGETS.general;
  const ranked = prioritizeUnseen(seeds, excludeCompanies, `${salt}:big`);
  return ranked
    .slice(0, count)
    .map((seed) =>
      mapSeedToOffer(seed, plan, "高匹配中文/出海目标库（公开API无直接中文匹配时自动补全）")
    );
}

async function fetchRemotiveOffers(searchTerm: string, limit: number, timeoutMs = 4500): Promise<RawWebOffer[]> {
  try {
    const remotiveUrl = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(searchTerm)}&limit=${limit}`;
    const res = await fetchWithTimeout(remotiveUrl, timeoutMs);
    if (!res.ok) return [];
    const json = (await res.json()) as {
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
    return (json.jobs ?? []).slice(0, limit).map((job) => {
      const plainDesc = (job.description ?? "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 600);
      return {
        company: job.company_name,
        role: job.title,
        location: job.candidate_required_location || "",
        salary: job.salary || undefined,
        sourceKind: "posting",
        source: "Remotive Live API",
        sourceUrl: job.url,
        companyUrl: "",
        snippet: plainDesc,
        tags: (job.tags ?? []).slice(0, 6),
      };
    });
  } catch {
    return [];
  }
}

async function fetchArbeitnowOffers(filterTerms: string[], limit: number, timeoutMs = 4500): Promise<RawWebOffer[]> {
  try {
    const res = await fetchWithTimeout("https://www.arbeitnow.com/api/job-board-api", timeoutMs);
    if (!res.ok) return [];
    const json = (await res.json()) as {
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
      .map((item) => {
        const hay = `${item.title} ${item.company_name} ${(item.tags ?? []).join(" ")}`.toLowerCase();
        const hits =
          filterTerms.length === 0
            ? 1
            : filterTerms.reduce((acc, term) => (hay.includes(term) ? acc + 1 : acc), 0);
        return { item, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits);

    return scored.slice(0, limit).map(({ item: job }) => {
      const plainDesc = (job.description ?? "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 600);
      return {
        company: job.company_name,
        role: job.title,
        location: job.location || "",
        sourceKind: "posting",
        source: "Arbeitnow Live API",
        sourceUrl: job.url,
        companyUrl: "",
        snippet: plainDesc,
        tags: (job.tags ?? []).slice(0, 6),
      };
    });
  } catch {
    return [];
  }
}

// Job feeds omit employer URLs. Only accept links attributed to the hiring
// organization itself, never the board's own profile or an inferred domain.
export async function employerSiteFromPosting(postingUrl: string): Promise<string> {
  const posting = new URL(postingUrl);
  if (posting.protocol !== "https:" || !/^(www\.)?(remotive|arbeitnow)\.com$/.test(posting.hostname)) return "";
  try {
    const res = await fetch(posting, { redirect: "error", signal: AbortSignal.timeout(5500), headers: {"User-Agent": USER_AGENT} });
    if (!res.ok) return "";
    const html = await res.text();
    for (const script of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      let data;
      try { data = JSON.parse(script[1]); } catch { continue; }
      for (const entry of [data].flat()) {
        for (const job of entry?.["@graph"] ?? [entry]) {
          if (job?.["@type"] !== "JobPosting") continue;
          const org = job.hiringOrganization;
          for (const candidate of [org?.url, org?.sameAs].flat()) {
            if (typeof candidate !== "string" || !URL.canParse(candidate)) continue;
            const site = new URL(candidate);
            if (site.protocol !== "https:" || site.username || site.password || site.port ||
              /(^|\.)(remotive\.com|arbeitnow\.com|linkedin\.com|facebook\.com|instagram\.com|twitter\.com|x\.com)$/i.test(site.hostname)) continue;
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

export async function searchInternetOffers(params: {
  query: string;
  targetCompanies?: string[];
  companyScale?: CompanyScale;
  salt?: string;
  excludeCompanies?: string[];
  limit?: number;
}): Promise<{
  offers: RawWebOffer[];
  liveFetchedCount: number;
  sourcesTried: string[];
  expandedQueries: string[];
}> {
  const limit = Math.min(Math.max(params.limit ?? 5, 1), 8);
  const scale: CompanyScale = params.companyScale ?? "all";
  const salt = params.salt || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const excludeCompanies = params.excludeCompanies ?? [];
  const plan = expandSearchQuery(params.query);
  const sourcesTried: string[] = [];
  const expandedQueries = [...new Set([plan.originalQuery, ...plan.englishQueries])];
  const results: RawWebOffer[] = [];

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

  // Neither feed reports employer size. Only use them for unrestricted searches.
  if (scale === "all" && results.length < limit) {
    sourcesTried.push("remotive.com/api/remote-jobs", "arbeitnow.com/api/job-board-api");
    const [primary, matches] = await Promise.all([
      fetchRemotiveOffers(plan.englishQueries[0] ?? plan.originalQuery, limit),
      fetchArbeitnowOffers(plan.filterTerms, limit),
    ]);
    const remote = primary.length || matches.length >= limit || !plan.englishQueries[1]
      ? primary
      : await fetchRemotiveOffers(plan.englishQueries[1], limit, 3500);
    results.push(...prioritizeUnseen([...remote, ...matches], excludeCompanies, `${salt}:live`));
  }

  const seenCompanies = new Set(results.map((item) => item.company.toLowerCase()));
  if (seenCompanies.size < limit) {
    const indie = scale === "bigtech" ? [] : buildStartupIndieTargets(plan, limit, salt, excludeCompanies);
    const large = scale === "startup" ? [] : buildHighSignalTargets(plan, limit, salt, excludeCompanies);
    if (indie.length) sourcesTried.push("curated-startup-indie-targets");
    if (large.length) sourcesTried.push("curated-high-signal-targets");
    for (let i = 0; i < Math.max(indie.length, large.length); i++) {
      for (const lead of [indie[i], large[i]]) {
        if (lead && !seenCompanies.has(lead.company.toLowerCase())) {
          results.push(lead);
          seenCompanies.add(lead.company.toLowerCase());
        }
      }
    }
  }

  const deduped: RawWebOffer[] = [];
  const seen = new Set<string>();
  for (const offer of results) {
    const key = `${offer.company.toLowerCase()}::${offer.role.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(offer);
    if (deduped.length >= limit) break;
  }

  return {
    offers: deduped,
    liveFetchedCount: deduped.filter((offer) => offer.sourceKind === "posting").length,
    sourcesTried,
    expandedQueries,
  };
}

function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

function scoreToGhFindRank(score: number): string {
  if (score >= 90) return "大乘";
  if (score >= 80) return "合体";
  if (score >= 70) return "炼虚";
  if (score >= 60) return "化神";
  if (score >= 50) return "元婴";
  if (score >= 40) return "金丹";
  if (score >= 30) return "筑基";
  return "练气";
}

/**
 * Fetches deterministic developer score from FindAny/ghfind (https://ghfind.com/api/score/{username}),
 * with graceful fallback to public GitHub profile metadata if Cloudflare blocks server fetch.
 */
export async function fetchGhFindProfile(rawUsername: string): Promise<GhFindSnapshot> {
  const username = rawUsername
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/^@/, "")
    .split("/")[0]
    ?.trim();

  if (!username) {
    return {
      username: "",
      score: null,
      rank: "未提供",
      summary: "未提供有效的 GitHub 用户名",
      profileUrl: "",
      fetchedAt: Date.now(),
    };
  }

  // 1. Try ghfind.com deterministic scoring REST API
  try {
    const res = await fetchWithTimeout(
      `https://ghfind.com/api/score/${encodeURIComponent(username)}`,
      6000
    );
    if (res.ok) {
      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("application/json")) {
        const data = (await res.json()) as {
          score?: number;
          totalScore?: number;
          rank?: string;
          tier?: string;
          level?: number;
          flags?: string[];
        };
        const numeric =
          typeof data.score === "number"
            ? Math.round(data.score)
            : typeof data.totalScore === "number"
              ? Math.round(data.totalScore)
              : null;
        const rank =
          data.rank || data.tier || (numeric !== null ? scoreToGhFindRank(numeric) : "已扫描");
        return {
          username,
          score: numeric,
          rank,
          summary:
            numeric !== null
              ? `ghfind 确定性评分 ${numeric}/100（${rank}）`
              : `ghfind 已返回公开档案（${rank}）`,
          profileUrl: `https://ghfind.com/u/${username}`,
          fetchedAt: Date.now(),
        };
      }
    }
  } catch {
    // Fallback to GitHub public profile
  }

  // 2. Fallback: GitHub public profile HTML/API
  try {
    const res = await fetchWithTimeout(`https://github.com/${encodeURIComponent(username)}`, 5500);
    if (res.ok) {
      const html = await res.text();
      const repoMatch = html.match(/Repositories[\s\S]{0,160}?Counter[^>]*>(\d+)/i);
      const repos = repoMatch ? Number(repoMatch[1]) : 0;
      return {
        username,
        score: null,
        rank: repos >= 15 ? "活跃开源" : repos > 0 ? "公开可见" : "空仓预警",
        summary: `GitHub 主页公开可达（约 ${repos} 个公开仓库，可前往 ghfind.com/u/${username} 查看完整评分）`,
        profileUrl: `https://ghfind.com/u/${username}`,
        fetchedAt: Date.now(),
      };
    }
  } catch {
    // ignore
  }

  return {
    username,
    score: null,
    rank: "待核验",
    summary: `暂未能直连 ghfind/GitHub（可手动访问 ghfind.com/u/${username}）`,
    profileUrl: `https://ghfind.com/u/${username}`,
    fetchedAt: Date.now(),
  };
}
