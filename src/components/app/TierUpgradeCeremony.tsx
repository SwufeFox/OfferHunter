"use client";

import { useCallback, useEffect, useId, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";

export type UpgradeCeremonyTier = "pro" | "ultra";

const CINEMA_COPY: Record<
  UpgradeCeremonyTier,
  {
    wordmark: string;
    subtitle: string;
    accentLine: string;
    accentGlow: string;
  }
> = {
  pro: {
    wordmark: "PRO",
    subtitle: "高配额 · 自由视觉语言引擎已就绪",
    accentLine: "linear-gradient(90deg, transparent 0%, rgba(147,197,253,0.4) 22%, rgba(255,255,255,0.95) 50%, rgba(165,180,252,0.4) 78%, transparent 100%)",
    accentGlow: "radial-gradient(ellipse 52% 24% at 50% 50%, rgba(99, 102, 241, 0.22), transparent 72%)",
  },
  ultra: {
    wordmark: "ULTRA",
    subtitle: "全自动并发猎岗 · 旗舰算力已激活",
    accentLine: "linear-gradient(90deg, transparent 0%, rgba(253,230,138,0.45) 22%, rgba(255,255,255,0.98) 50%, rgba(212,212,216,0.45) 78%, transparent 100%)",
    accentGlow: "radial-gradient(ellipse 56% 26% at 50% 50%, rgba(245, 194, 107, 0.18), transparent 72%)",
  },
};

export function TierUpgradeCeremony({
  tier,
  onDone,
}: {
  tier: UpgradeCeremonyTier | null;
  onDone: () => void;
}) {
  const { reducedMotion } = useMotionPreference();
  const titleId = useId();
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const dismissBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const handleDismiss = useCallback(() => {
    onDoneRef.current();
  }, []);

  useEffect(() => {
    if (!tier) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const rafId = window.requestAnimationFrame(() => {
      dismissBtnRef.current?.focus();
    });

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onDoneRef.current();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKey);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [tier]);

  const copy = tier ? CINEMA_COPY[tier] : null;

  return (
    <AnimatePresence>
      {tier && copy && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          initial={{ opacity: reducedMotion ? 1 : 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={reducedMotion ? { duration: 0.01 } : { duration: 0.48, ease: [0.22, 1, 0.36, 1] }}
          onClick={(e) => {
            if (e.target === e.currentTarget) handleDismiss();
          }}
          className="fixed inset-0 z-[90] flex items-center justify-center overflow-y-auto bg-[#050608]/95 px-4 py-12 select-none"
        >
          {/* Subtle anamorphic ambient bloom */}
          <motion.div
            aria-hidden
            initial={reducedMotion ? { opacity: 0.85 } : { opacity: 0, scale: 0.86 }}
            animate={reducedMotion ? { opacity: 0.85 } : { opacity: [0, 1, 0.85], scale: [0.86, 1.04, 1] }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 1.08 }}
            transition={reducedMotion ? { duration: 0.01 } : { duration: 1.6, ease: [0.16, 1, 0.3, 1] }}
            className="pointer-events-none absolute inset-0"
            style={{ background: copy.accentGlow }}
          />

          {/* 2.39:1 Cinema Letterbox Top Bar */}
          <motion.div
            aria-hidden
            initial={reducedMotion ? { y: "0%" } : { y: "-100%" }}
            animate={{ y: "0%" }}
            exit={reducedMotion ? { opacity: 0 } : { y: "-100%" }}
            transition={reducedMotion ? { duration: 0.01 } : { duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
            className="pointer-events-none absolute inset-x-0 top-0 h-[10vh] bg-black"
          />

          {/* 2.39:1 Cinema Letterbox Bottom Bar */}
          <motion.div
            aria-hidden
            initial={reducedMotion ? { y: "0%" } : { y: "100%" }}
            animate={{ y: "0%" }}
            exit={reducedMotion ? { opacity: 0 } : { y: "100%" }}
            transition={reducedMotion ? { duration: 0.01 } : { duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[10vh] bg-black"
          />

          {/* Center Anamorphic Title Stage */}
          <div
            className="relative z-10 flex w-full max-w-2xl flex-col items-center px-4 text-center sm:px-6"
            aria-live="polite"
          >
            {/* Micro brand eyebrow */}
            <div className="overflow-hidden">
              <motion.p
                initial={reducedMotion ? { opacity: 0.62 } : { opacity: 0, y: 14 }}
                animate={{ opacity: 0.62, y: 0 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -8 }}
                transition={reducedMotion ? { duration: 0.01 } : { duration: 0.55, delay: 0.16, ease: [0.22, 1, 0.36, 1] }}
                className="text-[11px] font-medium tracking-[0.42em] text-white uppercase"
              >
                OFFERHUNT
              </motion.p>
            </div>

            {/* Rack-focus Cinema Title */}
            <motion.h2
              id={titleId}
              initial={
                reducedMotion
                  ? { opacity: 1 }
                  : { opacity: 0, scale: 1.08, letterSpacing: "0.34em", filter: "blur(10px)" }
              }
              animate={
                reducedMotion
                  ? { opacity: 1 }
                  : { opacity: 1, scale: 1, letterSpacing: "0.18em", filter: "blur(0px)" }
              }
              exit={
                reducedMotion
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.97, filter: "blur(6px)" }
              }
              transition={reducedMotion ? { duration: 0.01 } : { duration: 0.85, delay: 0.22, ease: [0.16, 1, 0.3, 1] }}
              className="mt-3 pl-[0.18em] text-5xl font-light tracking-[0.18em] text-white sm:text-6xl"
              style={{
                textShadow:
                  tier === "ultra"
                    ? "0 0 36px rgba(253, 230, 138, 0.28)"
                    : "0 0 36px rgba(147, 197, 253, 0.28)",
              }}
            >
              {copy.wordmark}
            </motion.h2>

            {/* Razor-thin Anamorphic Optical Flare Line */}
            <motion.div
              aria-hidden
              initial={reducedMotion ? { opacity: 1 } : { scaleX: 0, opacity: 0 }}
              animate={reducedMotion ? { opacity: 1 } : { scaleX: 1, opacity: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { scaleX: 0.4, opacity: 0 }}
              transition={reducedMotion ? { duration: 0.01 } : { duration: 0.9, delay: 0.3, ease: [0.16, 1, 0.3, 1] }}
              className="mt-5 h-px w-64 max-w-full sm:w-80"
              style={{ background: copy.accentLine }}
            />

            {/* Whisper-clean Subtitle */}
            <div className="mt-4 overflow-hidden">
              <motion.p
                initial={reducedMotion ? { opacity: 0.72 } : { opacity: 0, y: 12 }}
                animate={{ opacity: 0.72, y: 0 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
                transition={reducedMotion ? { duration: 0.01 } : { duration: 0.55, delay: 0.55, ease: [0.22, 1, 0.36, 1] }}
                className="text-xs tracking-[0.18em] text-zinc-300 sm:text-[13px]"
              >
                {copy.subtitle}
              </motion.p>
            </div>

            <button
              ref={dismissBtnRef}
              type="button"
              onClick={handleDismiss}
              className="mt-8 rounded-full border border-white/30 bg-white/10 px-6 py-2 text-xs font-medium tracking-wider text-white transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              继续使用
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
