"use client";

import type { ReactNode } from "react";
import { MotionConfig } from "framer-motion";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";

/**
 * Wraps dynamically imported views that still rely on framer-motion so they
 * honor the in-app reduced-motion toggle without pulling framer-motion into
 * the initial `/` layout or page chunks.
 */
export function DeferredMotionConfig({ children }: { children: ReactNode }) {
  const { reducedMotion } = useMotionPreference();
  return (
    <MotionConfig reducedMotion={reducedMotion ? "always" : "user"}>
      {children}
    </MotionConfig>
  );
}
