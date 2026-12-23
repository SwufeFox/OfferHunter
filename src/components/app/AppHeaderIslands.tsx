"use client";

import { memo, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { BriefcaseIcon, ProfileBookIcon, ResumeDocIcon } from "@/components/ui/DynamicNavIcons";
import { GeminiSpark } from "@/components/ui/GeminiSpark";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";

export const APP_VIEWS = [
  { id: "mentor", label: "建档", Icon: ProfileBookIcon },
  { id: "builder", label: "简历", Icon: ResumeDocIcon },
  { id: "radar", label: "投递", Icon: BriefcaseIcon },
] as const;

export type AppView = (typeof APP_VIEWS)[number]["id"];

const LUCKY_CHARMS = [
  "Offer +1 ✨",
  "简历直通二面 🚀",
  "HR 秒回你 🎯",
  "面试官频频点头 💡",
  "薪资超预期 🎉",
  "算法题秒出最优解 ⚡",
  "系统设计正中下怀 🧠",
  "一投就约面 📬",
  "免笔试直通终面 🪪",
  "SP Offer 正在路上 🏆",
  "手握三家随便挑 🃏",
  "总监面聊成老朋友 ☕",
  "今日投递已读必回 💌",
  "八股刚好全背过 📖",
  "反问环节直接封神 🎤",
  "内推直达业务老大 🔑",
  "冷邮件意外收获回复 ✉️",
  "代码 Review 零槽点 ✅",
  "谈薪稳稳多加 20% 💰",
  "心仪团队正好扩招 🌱",
  "简历 6 秒一眼锁定 👁️",
  "转正名额提前锁定 🔒",
  "PR 刚好在面试前合入 🔀",
  "拒绝泡池子，当晚出结果 ⏱️",
  "技术面聊到超时不舍得挂 📞",
  "今日宜投递，忌内耗 🧭",
  "上上签：双选皆大欢喜 🏮",
  "隐藏签：Dream Company 向你招手 🌟",
] as const;

export const BrandCharmButton = memo(function BrandCharmButton() {
  const [luckyCharm, setLuckyCharm] = useState<{ id: number; text: string } | null>(null);
  const [sparkSpin, setSparkSpin] = useState(0);
  const announcePolite = useAnnounce("polite");
  const charmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (charmTimerRef.current) {
        clearTimeout(charmTimerRef.current);
        charmTimerRef.current = null;
      }
    };
  }, []);

  return (
    <div className="relative flex min-w-0 items-center">
      <button
        type="button"
        onClick={() => {
          setSparkSpin((n) => n + 180);
          const pool = LUCKY_CHARMS.filter((c) => c !== luckyCharm?.text);
          const text = pool[Math.floor(Math.random() * pool.length)] ?? LUCKY_CHARMS[0];
          const id = Date.now();
          setLuckyCharm({ id, text });
          announcePolite(`抽中求职好运签：${text}`);
          if (charmTimerRef.current) clearTimeout(charmTimerRef.current);
          charmTimerRef.current = setTimeout(() => {
            setLuckyCharm(null);
          }, 1800);
        }}
        title="点一下抽求职好运签"
        className="group -ml-1 flex items-center gap-1.5 rounded-xl px-1 py-1 transition-colors hover:bg-zinc-900/[0.04] sm:-ml-1.5 sm:gap-2 sm:px-1.5"
      >
        <motion.span
          animate={{ rotate: sparkSpin }}
          whileHover={{ scale: 1.06 }}
          whileTap={{ scale: 0.94 }}
          transition={{ type: "spring", stiffness: 420, damping: 24 }}
          className="inline-flex shrink-0 rounded-[9px] shadow-[0_2px_8px_rgba(9,9,11,0.16)]"
        >
          <GeminiSpark className="size-6 sm:size-[30px]" />
        </motion.span>
        <span className="flex items-baseline gap-1.5" translate="no">
          <span className="text-[15px] tracking-[-0.04em] text-zinc-950 sm:text-[18px]">
            <span className="font-bold">Offer</span>
            <span className="font-medium text-zinc-600">Hunt</span>
          </span>
          <span className="hidden rounded-[5px] border border-zinc-200/90 bg-zinc-50 px-1.5 py-[1px] text-[9px] font-semibold tracking-[0.12em] text-zinc-500 uppercase sm:inline-block">
            BETA
          </span>
        </span>
      </button>
      <AnimatePresence mode="popLayout">
        {luckyCharm && (
          <motion.span
            key={luckyCharm.id}
            initial={{ opacity: 0, y: 6, scale: 0.92 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.92 }}
            transition={{ type: "spring", stiffness: 460, damping: 28 }}
            className="pointer-events-none absolute left-full top-1/2 ml-2 hidden -translate-y-1/2 whitespace-nowrap rounded-full bg-[var(--md-sys-color-primary-container)] px-2.5 py-0.5 text-xs font-medium text-[var(--md-sys-color-on-primary-container)] shadow-xs sm:inline-block"
          >
            {luckyCharm.text}
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  );
});

interface DesktopNavBarProps {
  activeView: AppView;
  offerCount: number;
  onNavigate: (next: AppView) => void;
}

export const DesktopNavBar = memo(function DesktopNavBar({
  activeView,
  offerCount,
  onNavigate,
}: DesktopNavBarProps) {
  const [hoveredView, setHoveredView] = useState<AppView | null>(null);

  return (
    <nav aria-label="求职工作台" className="hidden gap-1 sm:flex">
      {APP_VIEWS.map((item) => {
        const isActive = activeView === item.id;
        const isHovered = hoveredView === item.id;
        const Icon = item.Icon;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={isActive ? "page" : undefined}
            onClick={() => onNavigate(item.id)}
            onMouseEnter={() => setHoveredView(item.id)}
            onMouseLeave={() => setHoveredView((cur) => (cur === item.id ? null : cur))}
            className={`relative flex h-9 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium transition-colors sm:h-10 sm:gap-2 sm:px-5 sm:text-sm ${
              isActive
                ? "text-[var(--md-sys-color-on-primary-container)]"
                : "text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container)]/70"
            }`}
          >
            {isActive && (
              <motion.span
                layoutId="offerhunt-nav-pill"
                transition={{ type: "spring", stiffness: 420, damping: 32 }}
                className="absolute inset-0 rounded-full bg-[var(--md-sys-color-primary-container)]"
              />
            )}
            <span className="relative z-10 flex items-center gap-2">
              <Icon active={isActive} hovered={isHovered} className="hidden size-[18px] sm:inline-block" />
              {item.label}
              {item.id === "radar" && offerCount > 0 && (
                <span className="hidden text-xs tabular-nums sm:inline">{offerCount}</span>
              )}
            </span>
          </button>
        );
      })}
    </nav>
  );
});
