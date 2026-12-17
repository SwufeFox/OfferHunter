"use client";

import { motion } from "framer-motion";

interface DynamicIconProps {
  active: boolean;
  hovered: boolean;
  className?: string;
}

const SPRING = { type: "spring", stiffness: 420, damping: 22 } as const;

/**
 * 建档：档案卡片 / 人物徽章，悬停或选中时人物与边框弹跳 + 柔和填充
 */
export function ProfileBookIcon({ active, hovered, className = "size-[18px]" }: DynamicIconProps) {
  const animate = active || hovered;
  return (
    <motion.svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      animate={animate ? { scale: 1.06, rotate: hovered && !active ? -3 : 0 } : { scale: 1, rotate: 0 }}
      transition={SPRING}
    >
      <motion.rect
        x="4"
        y="3"
        width="16"
        height="18"
        rx="3"
        animate={{
          fill: active ? "currentColor" : "rgba(0,0,0,0)",
          fillOpacity: active ? 0.14 : 0,
        }}
        transition={{ duration: 0.22 }}
      />
      <motion.circle
        cx="12"
        cy="9.5"
        r="2.4"
        animate={
          animate
            ? { y: -0.6, scale: 1.08, fill: active ? "currentColor" : "rgba(0,0,0,0)" }
            : { y: 0, scale: 1, fill: "rgba(0,0,0,0)" }
        }
        transition={SPRING}
      />
      <motion.path
        d="M7.8 17.2c.8-2 2.4-3 4.2-3s3.4 1 4.2 3"
        animate={animate ? { pathLength: 1, y: -0.4 } : { pathLength: 1, y: 0 }}
        transition={SPRING}
      />
    </motion.svg>
  );
}

/**
 * 简历：文档折角 + 文本行依次书写扫出
 */
export function ResumeDocIcon({ active, hovered, className = "size-[18px]" }: DynamicIconProps) {
  const animate = active || hovered;
  return (
    <motion.svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      animate={animate ? { scale: 1.06, y: hovered && !active ? -1 : 0 } : { scale: 1, y: 0 }}
      transition={SPRING}
    >
      <motion.path
        d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"
        animate={{
          fill: active ? "currentColor" : "rgba(0,0,0,0)",
          fillOpacity: active ? 0.14 : 0,
        }}
        transition={{ duration: 0.22 }}
      />
      <motion.path
        d="M14 3v5h5"
        animate={animate ? { scale: 1.04 } : { scale: 1 }}
        transition={SPRING}
      />
      <motion.path
        d="M9 13h6"
        initial={false}
        animate={hovered ? { pathLength: [0.25, 1] } : { pathLength: 1 }}
        transition={{ duration: 0.35, ease: "easeOut" }}
      />
      <motion.path
        d="M9 16.5h4.2"
        initial={false}
        animate={hovered ? { pathLength: [0.2, 1] } : { pathLength: 1 }}
        transition={{ duration: 0.4, delay: 0.06, ease: "easeOut" }}
      />
    </motion.svg>
  );
}

/**
 * 投递：公文包，悬停/选中时提手轻提、包身弹性微晃
 */
export function BriefcaseIcon({ active, hovered, className = "size-[18px]" }: DynamicIconProps) {
  const animate = active || hovered;
  return (
    <motion.svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      animate={
        hovered
          ? { scale: 1.06, rotate: [0, -6, 4, 0] }
          : active
            ? { scale: 1.04, rotate: 0 }
            : { scale: 1, rotate: 0 }
      }
      transition={{ duration: 0.42, ease: "easeInOut" }}
    >
      <motion.path
        d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"
        animate={animate ? { y: -0.9 } : { y: 0 }}
        transition={SPRING}
      />
      <motion.rect
        x="3.5"
        y="7"
        width="17"
        height="13"
        rx="2.5"
        animate={{
          fill: active ? "currentColor" : "rgba(0,0,0,0)",
          fillOpacity: active ? 0.14 : 0,
        }}
        transition={{ duration: 0.22 }}
      />
      <motion.path
        d="M3.5 12.2h17"
        animate={{ opacity: active ? 0.85 : 0.6 }}
        transition={{ duration: 0.2 }}
      />
    </motion.svg>
  );
}
