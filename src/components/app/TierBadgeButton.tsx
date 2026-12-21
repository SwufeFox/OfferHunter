"use client";

import { motion } from "framer-motion";
import { Crown, User, Zap } from "lucide-react";
import type { PublicAccount } from "@/lib/security/accounts";
import type { BetaBudgetSnapshot } from "@/lib/security/beta-budget";
import type { PublicReferralSummary } from "@/lib/security/referrals";
import type { TierConfig, UserTier } from "@/lib/security/tiers";

export interface AccountSnapshot {
  account: PublicAccount | null;
  tier: UserTier;
  tierConfig: TierConfig;
  usage: {
    usedToday: number;
    dailyLimit: number;
    used10m: number;
    limit10m: number;
  };
  betaBudget?: BetaBudgetSnapshot;
  referral?: PublicReferralSummary;
  canSwitchTier: boolean;
  allTiers: Record<UserTier, TierConfig>;
}

export function TierBadgeButton({
  snapshot,
  showNewTag = false,
  onClick,
}: {
  snapshot: AccountSnapshot | null;
  showNewTag?: boolean;
  onClick: () => void;
}) {
  const tier: UserTier = snapshot?.tier ?? "free";
  const userLabel = snapshot?.account?.name;

  if (tier === "ultra") {
    return (
      <motion.button
        key="tier-ultra"
        initial={{ opacity: 0.4, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ type: "spring", stiffness: 460, damping: 28 }}
        type="button"
        onClick={onClick}
        className="tier-ultra-ring group relative inline-flex rounded-full shadow-[0_2px_14px_rgba(139,92,246,0.3)] transition-transform hover:scale-[1.03] active:scale-[0.98]"
      >
        <span className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0b0d17] px-3 text-xs font-bold tracking-wide text-white">
          <Crown className="size-3.5 text-amber-300" aria-hidden />
          <span className="bg-gradient-to-r from-amber-200 via-fuchsia-200 to-cyan-200 bg-clip-text text-transparent">
            ULTRA
          </span>
          {showNewTag && (
            <span className="rounded-full bg-white/15 px-1.5 py-0.2 text-[9px] font-bold tracking-wider text-amber-200">
              NEW
            </span>
          )}
          {userLabel && (
            <span className="hidden max-w-[72px] truncate border-l border-white/15 pl-1.5 font-normal text-white/75 sm:inline">
              {userLabel}
            </span>
          )}
        </span>
      </motion.button>
    );
  }

  if (tier === "pro") {
    return (
      <motion.button
        key="tier-pro"
        initial={{ opacity: 0.4, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ type: "spring", stiffness: 460, damping: 28 }}
        type="button"
        onClick={onClick}
        className="inline-flex h-8.5 items-center gap-1.5 rounded-full bg-gradient-to-r from-[#1d4ed8] via-[#4f46e5] to-[#7c3aed] px-3.5 text-xs font-semibold tracking-wide text-white shadow-[0_2px_10px_rgba(79,70,229,0.28)] transition-all hover:opacity-95 hover:shadow-[0_4px_14px_rgba(79,70,229,0.36)] active:scale-[0.98]"
      >
        <Zap className="size-3.5 fill-current text-blue-100" aria-hidden />
        <span>PRO</span>
        {showNewTag && (
          <span className="rounded-full bg-white/20 px-1.5 py-0.2 text-[9px] font-bold tracking-wider text-white">
            NEW
          </span>
        )}
        {userLabel && (
          <span className="hidden max-w-[72px] truncate border-l border-white/25 pl-1.5 font-normal text-white/90 sm:inline">
            {userLabel}
          </span>
        )}
      </motion.button>
    );
  }

  return (
    <motion.button
      key="tier-free"
      initial={{ opacity: 0.4, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ type: "spring", stiffness: 460, damping: 28 }}
      type="button"
      onClick={onClick}
      className="inline-flex h-8.5 items-center gap-1.5 rounded-full border border-[var(--md-sys-color-outline-variant)] bg-white px-3 text-xs font-semibold text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-on-surface)]"
    >
      <User className="size-3.5" aria-hidden />
      <span>FREE</span>
      {userLabel && (
        <span className="hidden max-w-[72px] truncate border-l border-[var(--md-sys-color-outline-variant)] pl-1.5 font-normal sm:inline">
          {userLabel}
        </span>
      )}
    </motion.button>
  );
}
