import type { OfferHuntDatabase } from "@/lib/storage/db";

export function createSampleDatabase(): OfferHuntDatabase {
  const now = Date.now();
  return {
    profile: {
      name: "林致远（示例）",
      contact: "lin.demo@example.com · 北京/上海",
      education: "示例大学 · 计算机科学与技术 本科 · 2023.09 - 2027.06",
      targetRoles: ["AI 应用开发实习生", "全栈开发实习生"],
      links: [{ label: "coursepilot.example.com", url: "https://coursepilot.example.com" }],
      skills: ["TypeScript", "Next.js", "React", "Python", "PostgreSQL", "Docker"],
      experiences: [
        {
          id: "sample-exp-1",
          company: "校园开源社区",
          role: "核心开发者",
          period: "2025.09 - 2026.06",
          projectName: "CoursePilot 课程知识库问答助手",
          situation: "校内多门专业课讲义和实验文档分散在 PDF 与 Git 仓库，学生考前检索耗时。",
          task: "独立负责后端检索流水线、流式对话接口与前端引用高亮页面。",
          action: [
            "使用 Python + PostgreSQL pgvector 实现按章节切片与混合检索（BM25 + 向量召回），避免长讲义上下文截断",
            "基于 Next.js SSE 流式返回答案并附带原文页码定位，方便学生核对公式与定义",
            "引入请求缓存与文档去重，将常见问题的平均首字响应时间从 2.8s 降到 0.9s",
          ],
          result: "上线运行 2 个学期，服务校内 320+ 名学生，累计处理 4,800+ 次问答查询",
          gaps: ["混合检索的召回率有没有用测试集量化对比过？"],
        },
      ],
      facts: [
        {
          id: "sample-fact-1",
          question: "为什么选择 pgvector 而不是单独部署向量数据库？",
          answer: "学校服务器只有 2C4G 内存，复用现有 PostgreSQL 实例可以减少运维成本并支持事务级同步更新。",
          addedAt: now,
        },
      ],
      completeness: 85,
      missingSlots: ["待补齐的项目细节"],
      updatedAt: now,
    },
    materials: [
      {
        id: `sample-mat-${now}`,
        name: "示例素材-项目笔记.md",
        format: "md",
        sizeBytes: 512,
        extractedText:
          "# CoursePilot 项目复盘\n- 独立完成全栈设计与部署（Next.js + FastAPI + PostgreSQL pgvector）\n- 解决了校内 PDF 讲义检索慢的问题，支持按页码回溯原文\n- 通过高频问题缓存将首字延迟从 2.8s 降到 0.9s，服务 320+ 校内用户，累计 4,800+ 次问答。",
        enabled: true,
        addedAt: now,
      },
    ],
    dialog: [],
    generatedResumes: [],
    offers: [],
    latestPlaybook: null,
  };
}
