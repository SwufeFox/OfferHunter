"use client";

import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";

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
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    if (!tier) return;

    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const durationMs = reduced ? 900 : 2150;

    const timer = window.setTimeout(() => {
      onDoneRef.current();
    }, durationMs);

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" || e.key === "Enter" || e.key === " ") {
        onDoneRef.current();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
    };
  }, [tier]);

  const copy = tier ? CINEMA_COPY[tier] : null;

  return (
    <AnimatePresence>
      {tier && copy && (
        <motion.div
          role="status"
          aria-live="polite"
          aria-label={`已切换至 OfferHunt ${copy.wordmark}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.48, ease: [0.22, 1, 0.36, 1] }}
          onClick={() => onDoneRef.current()}
          className="fixed inset-0 z-[90] flex cursor-pointer items-center justify-center overflow-hidden bg-[#050608]/95 select-none"
        >
          {/* Subtle anamorphic ambient bloom */}
          <motion.div
            aria-hidden
            initial={{ opacity: 0, scale: 0.86 }}
            animate={{ opacity: [0, 1, 0.85], scale: [0.86, 1.04, 1] }}
            exit={{ opacity: 0, scale: 1.08 }}
            transition={{ duration: 1.6, ease: [0.16, 1, 0.3, 1] }}
            className="pointer-events-none absolute inset-0"
            style={{ background: copy.accentGlow }}
          />

          {/* 2.39:1 Cinema Letterbox Top Bar */}
          <motion.div
            aria-hidden
            initial={{ y: "-100%" }}
            animate={{ y: "0%" }}
            exit={{ y: "-100%" }}
            transition={{ duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
            className="pointer-events-none absolute inset-x-0 top-0 h-[10vh] bg-black"
          />

          {/* 2.39:1 Cinema Letterbox Bottom Bar */}
          <motion.div
            aria-hidden
            initial={{ y: "100%" }}
            animate={{ y: "0%" }}
            exit={{ y: "100%" }}
            transition={{ duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[10vh] bg-black"
          />

          {/* Center Anamorphic Title Stage */}
          <div className="relative z-10 flex w-full max-w-2xl flex-col items-center px-6 text-center">
            {/* Micro brand eyebrow */}
            <div className="overflow-hidden">
              <motion.p
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 0.62, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.55, delay: 0.16, ease: [0.22, 1, 0.36, 1] }}
                className="text-[11px] font-medium tracking-[0.42em] text-white uppercase"
              >
                OFFERHUNT
              </motion.p>
            </div>

            {/* Rack-focus Cinema Title */}
            <motion.h2
              initial={{ opacity: 0, scale: 1.08, letterSpacing: "0.34em", filter: "blur(10px)" }}
              animate={{ opacity: 1, scale: 1, letterSpacing: "0.18em", filter: "blur(0px)" }}
              exit={{ opacity: 0, scale: 0.97, filter: "blur(6px)" }}
              transition={{ duration: 0.85, delay: 0.22, ease: [0.16, 1, 0.3, 1] }}
              className="mt-3 pl-[0.18em] text-5xl font-light text-white sm:text-6xl"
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
              initial={{ scaleX: 0, opacity: 0 }}
              animate={{ scaleX: 1, opacity: 1 }}
              exit={{ scaleX: 0.4, opacity: 0 }}
              transition={{ duration: 0.9, delay: 0.3, ease: [0.16, 1, 0.3, 1] }}
              className="mt-5 h-px w-64 sm:w-80"
              style={{ background: copy.accentLine }}
            />

            {/* Whisper-clean Subtitle */}
            <div className="mt-4 overflow-hidden">
              <motion.p
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 0.72, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.55, delay: 0.55, ease: [0.22, 1, 0.36, 1] }}
                className="text-xs tracking-[0.18em] text-zinc-300 sm:text-[13px]"
              >
                {copy.subtitle}
              </motion.p>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
