"use client";

import { useEffect, useState } from "react";
import { motion, useMotionValue, useReducedMotion, useSpring } from "framer-motion";

/**
 * Precision studio cursor ring with lerp spring physics.
 * Automatically disabled on touch devices and prefers-reduced-motion.
 */
export function CustomCursor() {
  const prefersReduced = useReducedMotion();
  const [enabled, setEnabled] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [visible, setVisible] = useState(false);

  const rawX = useMotionValue(-100);
  const rawY = useMotionValue(-100);
  const x = useSpring(rawX, { stiffness: 420, damping: 32, mass: 0.25 });
  const y = useSpring(rawY, { stiffness: 420, damping: 32, mass: 0.25 });

  useEffect(() => {
    if (prefersReduced) return;
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
    if (!fine.matches) return;
    setEnabled(true);

    const onMove = (e: MouseEvent) => {
      rawX.set(e.clientX);
      rawY.set(e.clientY);
      if (!visible) setVisible(true);
      const target = e.target as HTMLElement | null;
      const isControl = Boolean(
        target?.closest("button, a, input, textarea, select, [role='button']")
      );
      setInteractive(isControl);
    };

    const onLeave = () => setVisible(false);

    window.addEventListener("mousemove", onMove, { passive: true });
    document.addEventListener("mouseleave", onLeave);
    return () => {
      window.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseleave", onLeave);
    };
  }, [prefersReduced, rawX, rawY, visible]);

  if (!enabled || !visible) return null;

  return (
    <motion.div
      aria-hidden="true"
      className="pointer-events-none fixed top-0 left-0 z-40 hidden -translate-x-1/2 -translate-y-1/2 rounded-full border border-blue-700/45 bg-blue-700/5 mix-blend-multiply md:block"
      style={{ x, y }}
      animate={{
        scale: interactive ? 1.85 : 1,
        opacity: interactive ? 0.9 : 0.55,
      }}
      transition={{ duration: 0.18, ease: "easeOut" }}
    >
      <div className="h-6 w-6" />
    </motion.div>
  );
}
