import { isBetaBudgetExhaustedSync } from "./beta-budget";

export type UserTier = "free" | "pro" | "ultra";

export interface TierConfig {
  id: UserTier;
  name: string;
  tagline: string;
  quotaLabel: string;
  aiPer10m: number;
  aiPerDay: number;
  maxMaterials: number;
  maxFileBytes: number;
  maxFilesPerUpload: number;
  perks: string[];
}

export const TIER_CONFIGS: Record<UserTier, TierConfig> = {
  free: {
    id: "free",
    name: "Free",
    tagline: "轻量尝鲜",
    quotaLabel: "基础用量",
    aiPer10m: 16,
    aiPerDay: 32,
    maxMaterials: 5,
    maxFileBytes: 2 * 1024 * 1024,
    maxFilesPerUpload: 2,
    perks: [
      "基础素材库容量",
      "逐家手动生成定制简历",
      "一页 A4 简历与 PDF 导出",
    ],
  },
  pro: {
    id: "pro",
    name: "Pro",
    tagline: "完整求职工作流",
    quotaLabel: "比 Free 多得多",
    aiPer10m: 60,
    aiPerDay: 200,
    maxMaterials: 20,
    maxFileBytes: 5 * 1024 * 1024,
    maxFilesPerUpload: 5,
    perks: [
      "大容量素材库 · 支持截图识别",
      "自由 AI 视觉语言排版定制",
      "逐家手动定制简历与话术",
    ],
  },
  ultra: {
    id: "ultra",
    name: "Ultra",
    tagline: "全自动并发旗舰",
    quotaLabel: "最高使用上限",
    aiPer10m: 240,
    aiPerDay: 1200,
    maxMaterials: 50,
    maxFileBytes: 15 * 1024 * 1024,
    maxFilesPerUpload: 10,
    perks: [
      "自动开猎 + 并发全量定制",
      "超大素材库容量与高并发通道",
      "专属黑金虹彩标识",
    ],
  },
};

export function getDefaultTier(): UserTier {
  const envDefault = process.env.OFFERHUNT_DEFAULT_TIER?.trim().toLowerCase();
  const base: UserTier =
    envDefault === "free" || envDefault === "pro" || envDefault === "ultra" ? envDefault : "free";
  if (base === "ultra" && isBetaBudgetExhaustedSync()) {
    return "free";
  }
  return base;
}

export function isValidTier(value: unknown): value is UserTier {
  return value === "free" || value === "pro" || value === "ultra";
}

export function getTierConfig(tier: UserTier): TierConfig {
  return TIER_CONFIGS[tier] ?? TIER_CONFIGS.free;
}
