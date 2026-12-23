"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { X } from "lucide-react";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";
import {
  isTopOverlay,
  useFocusReturn,
  useFocusTrap,
  useOverlayStack,
} from "@/components/ui/AccessibleDialog";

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
  const descriptionId = useId();
  const [mounted, setMounted] = useState(false);

  const portalHostRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const dismissButtonRef = useRef<HTMLButtonElement | null>(null);
  const capturedFocusRef = useRef<HTMLElement | null>(null);
  const dismissedRef = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const handleDismiss = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    onDoneRef.current();
  }, []);

  useEffect(() => {
    setMounted(true);
  }, []);

  const isActive = Boolean(tier) && mounted;

  useFocusReturn(isActive, { capturedFocusRef });
  const overlayId = useOverlayStack(isActive, portalHostRef, capturedFocusRef);
  useFocusTrap(dialogRef, isActive, {
    initialFocusRef: dismissButtonRef,
    overlayId,
  });

  useEffect(() => {
    if (!isActive) return;
    dismissedRef.current = false;

    function onKey(e: KeyboardEvent) {
      if (!isTopOverlay(overlayId)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        handleDismiss();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [isActive, overlayId, handleDismiss]);

  const copy = tier ? CINEMA_COPY[tier] : null;

  if (!mounted) return null;

  return createPortal(
    <div ref={portalHostRef} data-accessible-dialog-root="" data-css-scope="account-modal">
      <AnimatePresence>
        {tier && copy && (
          <motion.div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            tabIndex={-1}
            initial={{ opacity: reducedMotion ? 1 : 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotion ? { duration: 0.01 } : { duration: 0.48, ease: [0.22, 1, 0.36, 1] }}
            onClick={(e) => {
              if (e.target === e.currentTarget) handleDismiss();
            }}
            className="fixed inset-0 z-[90] flex items-center justify-center overflow-y-auto bg-[#050608]/95 px-4 py-12 select-none focus-visible:outline-offset-[-2px]"
          >
            <span className="sr-only" role="status" aria-live="polite">
              已切换至 OfferHunt {copy.wordmark}，{copy.subtitle}
            </span>

            {/* Semantic keyboard-focusable dismiss button */}
            <button
              type="button"
              aria-label={`跳过 OfferHunt ${copy.wordmark} 升级提示`}
              onClick={(e) => {
                e.stopPropagation();
                handleDismiss();
              }}
              className="absolute top-[calc(10vh+1rem)] right-5 z-20 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-medium text-white/80 backdrop-blur-sm transition-colors hover:bg-white/20 hover:text-white focus-visible:ring-2 focus-visible:ring-white/85"
            >
              <X className="size-3.5" aria-hidden />
              <span>跳过</span>
            </button>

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
            <div className="relative z-10 flex w-full max-w-2xl flex-col items-center px-4 text-center sm:px-6">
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
                  id={descriptionId}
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
                ref={dismissButtonRef}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleDismiss();
                }}
                className="mt-8 rounded-full border border-white/30 bg-white/10 px-6 py-2 text-xs font-medium tracking-wider text-white transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              >
                继续使用
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>,
    document.body,
  );
}
