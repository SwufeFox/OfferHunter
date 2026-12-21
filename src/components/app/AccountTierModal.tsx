"use client";

import { useId, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Copy, Crown, KeyRound, LogOut, Sparkles, User, Users, X, Zap } from "lucide-react";
import {
  TierUpgradeCeremony,
  type UpgradeCeremonyTier,
} from "@/components/app/TierUpgradeCeremony";
import { AccessibleDialog } from "@/components/ui/AccessibleDialog";
import { FormField } from "@/components/ui/FormField";
import { useAnnounce } from "@/components/ui/LiveAnnouncer";
import type { PublicAccount } from "@/lib/security/accounts";
import type { BetaBudgetSnapshot } from "@/lib/security/beta-budget";
import type { PublicReferralSummary } from "@/lib/security/referrals";
import type { TierConfig, UserTier } from "@/lib/security/tiers";
import { trackEvent } from "@/lib/telemetry/client";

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

export function AccountTierModal({
  open,
  snapshot,
  onClose,
  onUpdated,
  onWorkspaceReload,
}: {
  open: boolean;
  snapshot: AccountSnapshot | null;
  onClose: () => void;
  onUpdated: (next: AccountSnapshot) => void;
  onWorkspaceReload: () => Promise<void>;
}) {
  const [authMode, setAuthMode] = useState<"none" | "login" | "register">("none");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [redeemCode, setRedeemCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorSource, setErrorSource] = useState<"auth" | "general" | null>(null);
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const authErrorId = useId();
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [ceremonyTier, setCeremonyTier] = useState<UpgradeCeremonyTier | null>(null);
  const announcePolite = useAnnounce("polite");
  const [pricingVote, setPricingVote] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage.getItem("offerhunt_pricing_vote");
    } catch {
      return null;
    }
  });

  function handlePricingVote(price: string) {
    setPricingVote(price);
    announcePolite(`已记录你的意向（${price}），正式上线将送早鸟 5 折。`);
    try {
      window.localStorage.setItem("offerhunt_pricing_vote", price);
    } catch {
      // ignore storage failure
    }
    trackEvent("pricing_vote", { price, tier: snapshot?.tier ?? "pro" });
  }

  async function refreshAccount() {
    const res = await fetch("/api/account");
    if (res.ok) onUpdated((await res.json()) as AccountSnapshot);
  }

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || authMode === "none") return;
    setBusy(true);
    setError(null);
    setErrorSource(null);
    setRedeemError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: authMode,
          email: email.trim(),
          password,
          ...(authMode === "register" ? { name: name.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as AccountSnapshot & {
        error?: string;
        workspaceChanged?: boolean;
      };
      if (!res.ok) {
        setError(data.error || "操作失败，请重试。");
        setErrorSource("auth");
        return;
      }
      onUpdated(data);
      setAuthMode("none");
      setPassword("");
      setNotice(authMode === "register" ? "账号已创建，当前档案已自动绑定。" : "登录成功！");
      if (typeof window !== "undefined") {
        let pendingRef = "";
        let pendingCh = "";
        try {
          pendingRef = window.sessionStorage.getItem("oh_pending_ref") ?? "";
          pendingCh = window.sessionStorage.getItem("oh_pending_ch") ?? "";
        } catch {
          // ignore
        }
        if (pendingRef) {
          try {
            const claimRes = await fetch("/api/account", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "claim_referral",
                refCode: pendingRef,
                channel: pendingCh || undefined,
              }),
            });
            if (claimRes.ok || claimRes.status === 403) {
              try {
                window.sessionStorage.removeItem("oh_pending_ref");
                window.sessionStorage.removeItem("oh_pending_ch");
              } catch {
                // ignore
              }
            }
          } catch {
            // ignore transient referral claim errors
          }
        }
      }
      if (data.workspaceChanged) {
        await onWorkspaceReload();
      }
    } catch {
      setError("网络请求失败，请重试。");
      setErrorSource("auth");
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fetch("/api/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "logout" }),
      });
      await refreshAccount();
      await onWorkspaceReload();
      setNotice("已退出登录，切换回本地访客空间。");
    } finally {
      setBusy(false);
    }
  }

  async function handleSwitchTier(tier: UserTier) {
    if (busy || !snapshot || snapshot.tier === tier) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "switch_tier", tier }),
      });
      const data = (await res.json().catch(() => ({}))) as AccountSnapshot & { error?: string };
      if (!res.ok) {
        setError(data.error || "切换失败");
        setErrorSource("general");
        return;
      }
      onUpdated(data);
      trackEvent("tier_switched", { from: snapshot.tier, to: tier });
      setNotice(`已切换至 ${data.tierConfig.name}`);
      if (tier === "pro" || tier === "ultra") {
        onClose();
        setCeremonyTier(tier);
      }
    } catch {
      setError("网络请求失败，请重试。");
      setErrorSource("general");
    } finally {
      setBusy(false);
    }
  }

  function buildShareInviteUrl(refCode: string): string {
    if (typeof window === "undefined") return `/?ref=${refCode}`;
    const url = new URL(window.location.origin);
    url.searchParams.set("ref", refCode);
    return url.toString();
  }

  async function handleCopyInviteLink() {
    const code = snapshot?.referral?.code;
    if (!code) return;
    const shareUrl = buildShareInviteUrl(code);
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedInvite(true);
      announcePolite("已复制邀请链接");
      setTimeout(() => setCopiedInvite(false), 1800);
      trackEvent("referral_link_copied", { ref: code, tier: snapshot?.tier ?? "free" });
    } catch {
      setError("复制失败，请手动复制链接。");
      setErrorSource("general");
    }
  }

  async function handleClaimReferralReward() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "claim_referral_reward" }),
      });
      const data = (await res.json().catch(() => ({}))) as AccountSnapshot & { error?: string };
      if (!res.ok) {
        setError(data.error || "奖励领取失败，请重试。");
        return;
      }
      onUpdated(data);
      setNotice(`已领取邀请奖励，成功升级至 ${data.tierConfig.name}！`);
      if (data.tier === "pro" || data.tier === "ultra") {
        onClose();
        setCeremonyTier(data.tier);
      }
    } catch {
      setError("网络请求失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  async function handleRedeem(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !redeemCode.trim()) return;
    setBusy(true);
    setError(null);
    setErrorSource(null);
    setRedeemError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "redeem_code", code: redeemCode.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as AccountSnapshot & { error?: string };
      if (!res.ok) {
        setRedeemError(data.error || "兑换失败");
        return;
      }
      onUpdated(data);
      setRedeemCode("");
      setNotice(`恭喜解锁 ${data.tierConfig.name} 档位！`);
      if (data.tier === "pro" || data.tier === "ultra") {
        onClose();
        setCeremonyTier(data.tier);
      }
    } catch {
      setRedeemError("网络请求失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  const hasAuthError = Boolean(error && errorSource === "auth");

  const tier = snapshot?.tier ?? "free";
  const usage = snapshot?.usage ?? { usedToday: 0, dailyLimit: 200, used10m: 0, limit10m: 60 };
  const usagePct = Math.min(100, Math.round((usage.usedToday / Math.max(1, usage.dailyLimit)) * 100));
  const tiers: UserTier[] = ["free", "pro", "ultra"];

  return (
    <>
      <AccessibleDialog
        open={open && Boolean(snapshot)}
        onClose={onClose}
        role="dialog"
        hasDescription
        busy={busy}
        backdropClassName="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-[3px] sm:p-5"
        panelClassName="max-h-[90dvh] w-full max-w-3xl overflow-y-auto rounded-[28px] border border-[var(--md-sys-color-outline-variant)]/80 bg-[var(--md-sys-color-surface)] p-5 shadow-2xl sm:p-7"
        backdropMotionProps={{
          initial: { opacity: 0 },
          animate: { opacity: 1 },
          exit: { opacity: 0 },
          transition: { duration: 0.16 },
        }}
        panelMotionProps={{
          initial: { opacity: 0, scale: 0.96, y: 10 },
          animate: { opacity: 1, scale: 1, y: 0 },
          exit: { opacity: 0, scale: 0.96, y: 8 },
          transition: { type: "spring", stiffness: 420, damping: 30 },
        }}
      >
        {({ titleId, descriptionId }) =>
          snapshot ? (
            <>
              {/* Header */}
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2
                      id={titleId}
                      className="text-lg font-bold tracking-tight text-slate-900"
                    >
                      账户与会员
                    </h2>
                    {snapshot.betaBudget?.enabled && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                          snapshot.betaBudget.exhausted
                            ? "bg-amber-50 text-amber-700"
                            : "bg-indigo-50 text-indigo-700"
                        }`}
                      >
                        <span
                          className={`size-1.5 rounded-full ${
                            snapshot.betaBudget.exhausted ? "bg-amber-500" : "bg-indigo-500"
                          }`}
                        />
                        {snapshot.betaBudget.exhausted
                          ? "内测算力池已耗尽 · 已有数据永久保留"
                          : `内测算力池剩余 ${snapshot.betaBudget.remainingPct}%`}
                      </span>
                    )}
                  </div>
                  <p id={descriptionId} className="mt-0.5 text-xs text-slate-500">
                    无自动续费 · 拿到 Offer 随时停
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={onClose}
                  className="rounded-full p-1.5 text-[var(--app-color-icon-muted)] transition-colors hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="size-4" />
                </button>
              </div>

            {/* Quota progress bar + account strip */}
            <div className="mt-4 rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div
                    className={`flex size-10 items-center justify-center rounded-full text-sm font-bold ${
                      tier === "ultra"
                        ? "bg-[#0b0d17] text-amber-300 ring-2 ring-violet-400"
                        : tier === "pro"
                          ? "bg-gradient-to-tr from-[#2563eb] to-[#7c3aed] text-white"
                          : "bg-[var(--md-sys-color-surface-container)] text-[var(--md-sys-color-on-surface-variant)]"
                    }`}
                  >
                    {snapshot.account ? snapshot.account.name.slice(0, 1).toUpperCase() : "访"}
                  </div>
                  <div>
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <span>{snapshot.account ? snapshot.account.name : "访客工作区"}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                          tier === "ultra"
                            ? "bg-[#0b0d17] text-amber-300"
                            : tier === "pro"
                              ? "bg-indigo-100 text-indigo-700"
                              : "bg-slate-100 text-slate-600"
                        }`}
                      >
                        {snapshot.tierConfig.name}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
                      {snapshot.account
                        ? snapshot.account.email
                        : "注册账号后可跨设备同步简历与投递记录"}
                    </p>
                  </div>
                </div>

                {snapshot.account ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleLogout()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--md-sys-color-outline-variant)] px-3.5 py-1.5 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-low)]"
                  >
                    <LogOut className="size-3.5" />
                    退出登录
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setAuthMode(authMode === "login" ? "none" : "login");
                        setError(null);
                        setErrorSource(null);
                      }}
                      className="rounded-full border border-slate-200 px-3.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
                    >
                      登录
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAuthMode(authMode === "register" ? "none" : "register");
                        setError(null);
                        setErrorSource(null);
                      }}
                      className="rounded-full bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90"
                    >
                      注册账号
                    </button>
                  </div>
                )}
              </div>

              {/* Daily quota bar */}
              <div className="mt-3.5">
                <div
                  role="progressbar"
                  aria-label="今日 AI 额度使用进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(usagePct)}
                  className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--md-sys-color-surface-container)]"
                >
                  <div
                    className="h-full rounded-full transition-all duration-500"
                    style={{
                      width: `${Math.max(4, usagePct)}%`,
                      background:
                        tier === "ultra"
                          ? "linear-gradient(90deg, #f59e0b, #ec4899, #8b5cf6)"
                          : tier === "pro"
                            ? "linear-gradient(90deg, #2563eb, #7c3aed)"
                            : "#64748b",
                    }}
                  />
                </div>
              </div>

              {/* Inline Login / Register form */}
              <AnimatePresence initial={false}>
                {authMode !== "none" && !snapshot.account && (
                  <motion.form
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    onSubmit={handleAuthSubmit}
                    className="mt-4 overflow-hidden border-t border-[var(--md-sys-color-outline-variant)]/60 pt-4"
                  >
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      {authMode === "register" && (
                        <FormField
                          label="昵称（选填）"
                          invalid={hasAuthError}
                          describedBy={hasAuthError ? authErrorId : undefined}
                        >
                          {(controlProps) => (
                            <input
                              {...controlProps}
                              type="text"
                              autoComplete="name"
                              placeholder="如：林同学"
                              value={name}
                              onChange={(e) => setName(e.target.value)}
                              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-900 transition-colors focus:border-indigo-500 focus:bg-white"
                            />
                          )}
                        </FormField>
                      )}
                      <FormField
                        label="邮箱地址"
                        invalid={hasAuthError}
                        describedBy={hasAuthError ? authErrorId : undefined}
                      >
                        {(controlProps) => (
                          <input
                            {...controlProps}
                            type="email"
                            required
                            autoComplete="email"
                            placeholder="name@example.com"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-900 transition-colors focus:border-indigo-500 focus:bg-white"
                          />
                        )}
                      </FormField>
                      <FormField
                        label="密码"
                        invalid={hasAuthError}
                        describedBy={hasAuthError ? authErrorId : undefined}
                      >
                        {(controlProps) => (
                          <input
                            {...controlProps}
                            type="password"
                            required
                            minLength={6}
                            autoComplete={
                              authMode === "register" ? "new-password" : "current-password"
                            }
                            placeholder="至少 6 位"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-900 transition-colors focus:border-indigo-500 focus:bg-white"
                          />
                        )}
                      </FormField>
                    </div>
                    <div className="mt-3 flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setAuthMode("none");
                          setError(null);
                          setErrorSource(null);
                        }}
                        className="rounded-full px-3.5 py-1.5 text-xs text-slate-500 hover:bg-slate-100"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        disabled={busy}
                        className="rounded-full bg-slate-900 px-4 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                      >
                        {busy ? "提交中…" : authMode === "register" ? "完成注册" : "立即登录"}
                      </button>
                    </div>
                  </motion.form>
                )}
              </AnimatePresence>
            </div>

            {error && (
              <p
                id={hasAuthError ? authErrorId : undefined}
                role="alert"
                className="mt-3 text-xs text-[var(--md-sys-color-error)]"
              >
                {error}
              </p>
            )}
            {notice && (
              <p role="status" className="mt-3 text-xs font-medium text-indigo-600">
                {notice}
              </p>
            )}

            {/* Free / Pro / Ultra 3-column showcase */}
            <div className="mt-5 grid grid-cols-1 gap-3.5 md:grid-cols-3">
              {tiers.map((tId) => {
                const cfg = snapshot.allTiers[tId];
                const isCurrent = tier === tId;
                const isUltra = tId === "ultra";
                const isPro = tId === "pro";

                const cardInner = (
                  <div
                    className={`relative flex h-full flex-col justify-between rounded-[22px] p-5 ${
                      isUltra
                        ? "bg-gradient-to-b from-[#0d1021] via-[#13112b] to-[#0b0d17] text-white"
                        : isPro
                          ? "border border-indigo-200 bg-gradient-to-b from-white to-indigo-50/45 text-[var(--md-sys-color-on-surface)]"
                          : "border border-[var(--md-sys-color-outline-variant)] bg-white text-[var(--md-sys-color-on-surface)]"
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          {isUltra ? (
                            <Crown className="size-4 text-amber-300" />
                          ) : isPro ? (
                            <Zap className="size-4 fill-indigo-600 text-indigo-600" />
                          ) : (
                            <Sparkles className="size-4 text-[var(--app-color-icon-muted)]" />
                          )}
                          <span
                            className={`text-base font-extrabold tracking-tight ${
                              isUltra
                                ? "bg-gradient-to-r from-amber-200 via-fuchsia-200 to-cyan-200 bg-clip-text text-transparent"
                                : isPro
                                  ? "bg-gradient-to-r from-blue-600 to-violet-600 bg-clip-text text-transparent"
                                  : "text-slate-700"
                            }`}
                          >
                            {cfg.name}
                          </span>
                        </div>
                        {isCurrent && (
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                              isUltra
                                ? "bg-amber-300/20 text-amber-200"
                                : isPro
                                  ? "bg-indigo-600 text-white"
                                  : "bg-slate-200 text-slate-700"
                            }`}
                          >
                            当前档位
                          </span>
                        )}
                      </div>
                      <p
                        className={`mt-1.5 text-[11px] ${
                          isUltra ? "text-slate-300" : "text-[var(--md-sys-color-on-surface-variant)]"
                        }`}
                      >
                        {cfg.tagline}
                      </p>

                      <div className="mt-4">
                        <span
                          className={`text-lg font-bold tracking-tight ${
                            isUltra ? "text-white" : "text-slate-900"
                          }`}
                        >
                          {cfg.quotaLabel}
                        </span>
                      </div>

                      <ul className="mt-4 space-y-2 text-xs">
                        {cfg.perks.map((perk) => (
                          <li key={perk} className="flex items-start gap-2">
                            <Check
                              className={`mt-0.5 size-3.5 shrink-0 ${
                                isUltra
                                  ? "text-amber-300"
                                  : isPro
                                    ? "text-indigo-600"
                                    : "text-[var(--app-color-icon-muted)]"
                              }`}
                            />
                            <span className={isUltra ? "text-white/85" : ""}>{perk}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="mt-5">
                      {isCurrent ? (
                        <div
                          className={`w-full rounded-full py-2 text-center text-xs font-semibold ${
                            isUltra
                              ? "bg-white/10 text-amber-200"
                              : isPro
                                ? "bg-indigo-100 text-indigo-700"
                                : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          正在使用
                        </div>
                      ) : snapshot.canSwitchTier ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSwitchTier(tId)}
                          className={`w-full rounded-full py-2 text-xs font-semibold transition-all hover:opacity-90 disabled:opacity-50 ${
                            isUltra
                              ? "bg-gradient-to-r from-amber-300 via-fuchsia-300 to-cyan-300 text-[#0b0d17]"
                              : isPro
                                ? "bg-gradient-to-r from-blue-600 to-violet-600 text-white"
                                : "border border-[var(--md-sys-color-outline-variant)] bg-white text-slate-700"
                          }`}
                        >
                          切换到 {cfg.name}
                        </button>
                      ) : (
                        <div
                          className={`w-full rounded-full py-2 text-center text-xs ${
                            isUltra ? "bg-white/5 text-slate-200" : "bg-slate-50 text-[var(--app-color-text-muted)]"
                          }`}
                        >
                          使用下方兑换码升级
                        </div>
                      )}
                    </div>
                  </div>
                );

                return isUltra ? (
                  <div
                    key={tId}
                    className="tier-ultra-ring rounded-[23.5px] shadow-[0_8px_28px_rgba(124,58,237,0.28)]"
                  >
                    {cardInner}
                  </div>
                ) : (
                  <div key={tId}>{cardInner}</div>
                );
              })}
            </div>

            {/* Referral unlock card */}
            {snapshot.account && snapshot.referral ? (
              <div className="mt-4 rounded-2xl border border-[var(--md-sys-color-outline-variant)]/80 bg-[var(--md-sys-color-surface-container-low)]/55 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--md-sys-color-on-surface)]">
                    <Users className="size-4 text-[var(--md-sys-color-primary)]" aria-hidden />
                    <span>邀请同学注册解锁更高额度</span>
                  </div>
                  <span className="rounded-full bg-white px-2.5 py-0.5 text-xs font-medium tabular-nums text-[var(--md-sys-color-on-surface)]">
                    已邀请 {snapshot.referral.invitedCount}/{snapshot.referral.ultraTarget} 人
                  </span>
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                  邀请 {snapshot.referral.proTarget} 位同学注册账号可领取 Pro 升级，邀请{" "}
                  {snapshot.referral.ultraTarget} 位注册可领取 Ultra 并发定制。
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <code className="min-w-0 flex-1 truncate rounded-xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white px-3 py-2 text-xs text-[var(--md-sys-color-on-surface)]">
                    {buildShareInviteUrl(snapshot.referral.code)}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyInviteLink()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--md-sys-color-primary)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90"
                  >
                    {copiedInvite ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    <span>{copiedInvite ? "已复制链接" : "复制邀请链接"}</span>
                  </button>
                </div>
                {snapshot.referral.unlockedTier &&
                  tiers.indexOf(snapshot.referral.unlockedTier) > tiers.indexOf(tier) && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3.5 py-2.5">
                      <span className="text-xs font-medium text-indigo-800">
                        已达成 {snapshot.allTiers[snapshot.referral.unlockedTier].name} 邀请条件，可立即领取升级。
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleClaimReferralReward()}
                        className="rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        领取 {snapshot.allTiers[snapshot.referral.unlockedTier].name} 升级
                      </button>
                    </div>
                  )}
              </div>
            ) : (
              <div className="mt-4 rounded-2xl border border-[var(--md-sys-color-outline-variant)]/80 bg-[var(--md-sys-color-surface-container-low)]/55 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--md-sys-color-on-surface)]">
                    <Users className="size-4 text-[var(--md-sys-color-primary)]" aria-hidden />
                    <span>邀请同学注册解锁更高额度</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setAuthMode("register");
                      setError(null);
                    }}
                    className="rounded-full bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90"
                  >
                    注册账号获取邀请链接
                  </button>
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
                  登录后可生成专属邀请链接，邀请同学完成账号注册即可领取 Pro / Ultra 会员额度。
                </p>
              </div>
            )}

            {/* Optional redemption code bar */}
            {!snapshot.canSwitchTier && (
              <form onSubmit={handleRedeem} className="mt-4 flex items-start gap-2">
                <FormField
                  label="兑换码"
                  layout="inline"
                  error={redeemError}
                  className="min-w-0 flex-1"
                  labelClassName="shrink-0 text-xs font-medium text-[var(--md-sys-color-on-surface-variant)]"
                >
                  {(controlProps) => (
                    <div className="relative min-w-0 flex-1">
                      <KeyRound
                        aria-hidden
                        className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--md-sys-color-on-surface-variant)]"
                      />
                      <input
                        {...controlProps}
                        type="text"
                        value={redeemCode}
                        onChange={(e) => {
                          setRedeemCode(e.target.value);
                          if (redeemError) setRedeemError(null);
                        }}
                        placeholder="输入 Pro / Ultra 升级兑换码…"
                        className="w-full rounded-xl border border-[var(--md-sys-color-outline-variant)] bg-white py-2 pl-9 pr-3 text-xs focus:border-[var(--md-sys-color-primary)]"
                      />
                    </div>
                  )}
                </FormField>
                <button
                  type="submit"
                  disabled={busy || !redeemCode.trim()}
                  className="shrink-0 rounded-xl bg-[#0b0d17] px-4 py-2 text-xs font-semibold text-amber-200 hover:opacity-90 disabled:opacity-45"
                >
                  兑换升级
                </button>
              </form>
            )}

            {/* Lightweight 1-click pricing willingness poll */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-50 px-4 py-2.5 text-xs text-slate-600">
              {pricingVote ? (
                <span className="text-slate-600">
                  已记录你的意向（{pricingVote}），正式上线将送早鸟 5 折。
                </span>
              ) : (
                <>
                  <span>内测后，30 天 Ultra 冲刺卡你愿意付多少？</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {["¥19", "¥39", "¥69", "仅用免费"].map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => handlePricingVote(opt)}
                        className="rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            </>
          ) : null
        }
      </AccessibleDialog>
      <TierUpgradeCeremony
        tier={ceremonyTier}
        onDone={() => {
          setCeremonyTier(null);
        }}
      />
    </>
  );
}
