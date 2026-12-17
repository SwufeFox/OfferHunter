"use client";

import { useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";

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
 * Thick starlight-gradient tactile stepped slider:
 * - Thick pill rail filled with a luminous blue-to-violet gradient & twinkling stardust
 * - Crisp large white draggable thumb with spring snap across discrete notches
 */
export function TactileStepSlider<T extends string>({
  label,
  options,
  value,
  disabled = false,
  onChange,
  compact = false,
}: TactileStepSliderProps<T>) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const count = options.length;
  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.id === value),
  );
  const current = options[activeIdx] ?? options[0]!;
  // Keep a small minimum fill so the gradient & stardust are always visible even on stop 0
  const rawPct = count > 1 ? (activeIdx / (count - 1)) * 100 : 100;
  const visualPct = Math.max(12, rawPct);

  function pickFromClientX(clientX: number) {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || count <= 1) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (count - 1));
    const chosen = options[idx];
    if (chosen && chosen.id !== value) {
      onChange(chosen.id);
    }
  }

  return (
    <div
      className={`select-none ${disabled ? "pointer-events-none opacity-50" : ""} ${
        compact ? "min-w-[180px]" : "min-w-[220px]"
      }`}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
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

      {/* Thick starlight pill track */}
      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label ?? "档位选择"}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={activeIdx}
        aria-valuetext={current.label}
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
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
          pickFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (!dragging || disabled) return;
          pickFromClientX(e.clientX);
        }}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        className="relative flex h-6 cursor-pointer items-center px-2"
      >
        {/* Outer thick rounded pill rail */}
        <div
          className={`relative w-full overflow-hidden rounded-full bg-[var(--md-sys-color-surface-container)] shadow-inner ${
            compact ? "h-3.5" : "h-4"
          }`}
        >
          {/* Luminous blue -> indigo -> violet gradient fill */}
          <motion.div
            className="relative h-full overflow-hidden rounded-full"
            style={{
              background: "linear-gradient(90deg, #1d4ed8 0%, #5b6cf9 48%, #a855f7 100%)",
            }}
            animate={{ width: `${visualPct}%` }}
            transition={{ type: "spring", stiffness: 460, damping: 32 }}
          >
            {/* Twinkling stardust particles */}
            {STARDUST.map((star, i) => (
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
            ))}
          </motion.div>
        </div>

        {/* Large crisp white draggable thumb */}
        <motion.div
          className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white"
          animate={{
            left: `calc(${visualPct}% * 0.92 + 4%)`,
            width: dragging ? (compact ? 22 : 24) : compact ? 20 : 22,
            height: dragging ? (compact ? 22 : 24) : compact ? 20 : 22,
            boxShadow: dragging
              ? "0 0 0 5px rgba(124, 58, 237, 0.22), 0 2px 8px rgba(15, 23, 42, 0.25)"
              : "0 1px 6px rgba(15, 23, 42, 0.22)",
          }}
          transition={{ type: "spring", stiffness: 480, damping: 30 }}
        />
      </div>
    </div>
  );
}
