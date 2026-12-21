"use client";

import { useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";

export interface StepSliderOption<T extends string> {
  id: T;
  label: string;
  emoji?: string;
  hint?: string;
}

interface TactileStepSliderProps<T extends string> {
  label?: string;
  options: readonly StepSliderOption<T>[];
  value: T;
  disabled?: boolean;
  onChange: (next: T) => void;
  compact?: boolean;
}

const STARDUST = [
  { left: "10%", top: "58%", size: 2.5, delay: 0 },
  { left: "18%", top: "34%", size: 2, delay: 0.4 },
  { left: "26%", top: "64%", size: 3, delay: 0.9 },
  { left: "38%", top: "38%", size: 2, delay: 0.2 },
  { left: "48%", top: "62%", size: 2.5, delay: 1.1 },
  { left: "60%", top: "32%", size: 3, delay: 0.6 },
  { left: "72%", top: "56%", size: 2, delay: 1.4 },
  { left: "84%", top: "40%", size: 2.5, delay: 0.3 },
] as const;

/**
 * Mobile-first starlight-gradient tactile stepped slider:
 * - `touch-none` + 44px touch target so iOS/Android drags never get hijacked by scroll
 * - Continuous live thumb tracking while dragging + magnetic spring snap on release
 * - Subtle direct-tap stop buttons underneath on mobile for effortless one-hand use
 */
export function TactileStepSlider<T extends string>({
  label,
  options,
  value,
  disabled = false,
  onChange,
  compact = false,
}: TactileStepSliderProps<T>) {
  const { reducedMotion } = useMotionPreference();
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dragPct, setDragPct] = useState<number | null>(null);

  const count = options.length;
  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.id === value),
  );
  const current = options[activeIdx] ?? options[0]!;
  const stepPct = count > 1 ? (activeIdx / (count - 1)) * 100 : 100;
  const livePct = dragPct !== null ? dragPct : stepPct;
  // Keep a small minimum fill so the gradient & stardust stay visible even on stop 0
  const visualPct = Math.max(12, livePct);

  function updateFromClientX(clientX: number) {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || count <= 1) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    setDragPct(ratio * 100);
    const idx = Math.round(ratio * (count - 1));
    const chosen = options[idx];
    if (chosen && chosen.id !== value) {
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try {
          navigator.vibrate(6);
        } catch {
          // ignore
        }
      }
      onChange(chosen.id);
    }
  }

  function finishDrag() {
    setDragging(false);
    setDragPct(null);
  }

  return (
    <div
      className={`w-full select-none sm:w-auto ${disabled ? "pointer-events-none opacity-50" : ""} ${
        compact ? "sm:min-w-[185px]" : "sm:min-w-[220px]"
      }`}
    >
      <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
        {label && (
          <span className="font-medium text-[var(--md-sys-color-on-surface-variant)]">
            {label}
          </span>
        )}
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={current.id}
            initial={{ opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -3 }}
            transition={{ duration: 0.14 }}
            className="ml-auto inline-flex items-center gap-1 font-semibold text-[#5b4ce6]"
            title={current.hint}
          >
            {current.emoji && <span aria-hidden>{current.emoji}</span>}
            <span>{current.label}</span>
          </motion.span>
        </AnimatePresence>
      </div>

      {/* Thick starlight pill track with 44px mobile touch hit zone */}
      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label ?? "档位选择"}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={activeIdx}
        aria-valuetext={current.label}
        aria-disabled={disabled}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === "ArrowRight" || e.key === "ArrowUp") {
            e.preventDefault();
            const next = options[Math.min(count - 1, activeIdx + 1)];
            if (next) onChange(next.id);
          } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
            e.preventDefault();
            const prev = options[Math.max(0, activeIdx - 1)];
            if (prev) onChange(prev.id);
          }
        }}
        onPointerDown={(e) => {
          if (disabled) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
          updateFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (!dragging || disabled) return;
          e.preventDefault();
          updateFromClientX(e.clientX);
        }}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        className="relative flex h-10 touch-none cursor-pointer items-center px-2.5 sm:h-7 sm:px-2"
      >
        {/* Outer thick rounded pill rail */}
        <div
          className={`relative w-full overflow-hidden rounded-full bg-[var(--md-sys-color-surface-container)] shadow-inner ${
            compact ? "h-4 sm:h-3.5" : "h-4.5 sm:h-4"
          }`}
        >
          {/* Discrete subtle notch indicators inside rail */}
          {count > 1 &&
            options.map((opt, idx) => {
              if (idx === 0 || idx === count - 1) return null;
              const notchLeft = (idx / (count - 1)) * 100;
              return (
                <span
                  key={opt.id}
                  aria-hidden
                  style={{ left: `${notchLeft}%` }}
                  className="pointer-events-none absolute top-1/2 z-10 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/55"
                />
              );
            })}

          {/* Luminous blue -> indigo -> violet gradient fill */}
          <motion.div
            className="relative h-full overflow-hidden rounded-full"
            style={{
              background: "linear-gradient(90deg, #1d4ed8 0%, #5b6cf9 48%, #a855f7 100%)",
            }}
            animate={{ width: `${visualPct}%` }}
            transition={
              dragging
                ? { duration: 0.03, ease: "linear" }
                : { type: "spring", stiffness: 460, damping: 32 }
            }
          >
            {/* Twinkling stardust particles */}
            {STARDUST.map((star, i) =>
              reducedMotion ? (
                <span
                  key={i}
                  aria-hidden
                  style={{
                    left: star.left,
                    top: star.top,
                    width: star.size,
                    height: star.size,
                    opacity: 0.65,
                  }}
                  className="pointer-events-none absolute rounded-full bg-white shadow-[0_0_4px_rgba(255,255,255,0.9)]"
                />
              ) : (
                <motion.span
                  key={i}
                  aria-hidden
                  style={{
                    left: star.left,
                    top: star.top,
                    width: star.size,
                    height: star.size,
                  }}
                  animate={{ opacity: [0.3, 1, 0.35], scale: [0.85, 1.25, 0.85] }}
                  transition={{
                    duration: 2.2,
                    delay: star.delay,
                    repeat: Infinity,
                    ease: "easeInOut",
                  }}
                  className="pointer-events-none absolute rounded-full bg-white shadow-[0_0_4px_rgba(255,255,255,0.9)]"
                />
              ),
            )}
          </motion.div>
        </div>

        {/* Large crisp white draggable thumb */}
        <motion.div
          className="pointer-events-none absolute top-1/2 z-20 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white"
          animate={{
            left: `calc(${visualPct}% * 0.90 + 5%)`,
            width: dragging ? (compact ? 25 : 27) : compact ? 22 : 24,
            height: dragging ? (compact ? 25 : 27) : compact ? 22 : 24,
            boxShadow: dragging
              ? "0 0 0 6px rgba(124, 58, 237, 0.22), 0 2px 10px rgba(15, 23, 42, 0.28)"
              : "0 1px 6px rgba(15, 23, 42, 0.24)",
          }}
          transition={
            dragging
              ? { duration: 0.03, ease: "linear" }
              : { type: "spring", stiffness: 480, damping: 30 }
          }
        />
      </div>

      {/* Mobile direct-tap labels so thumbs can tap or drag effortlessly */}
      <div className="mt-0.5 flex items-center justify-between gap-1 sm:hidden">
        {options.map((opt) => {
          const isCurrent = opt.id === value;
          return (
            <button
              key={opt.id}
              type="button"
              disabled={disabled}
              aria-pressed={isCurrent}
              onClick={() => onChange(opt.id)}
              className={`compact-target rounded-md px-1.5 py-0.5 text-[10.5px] transition-colors ${
                isCurrent
                  ? "font-semibold text-[#5b4ce6]"
                  : "text-[var(--md-sys-color-on-surface-variant)]/80"
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
