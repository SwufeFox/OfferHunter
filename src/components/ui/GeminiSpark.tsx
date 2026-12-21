"use client";

import { useId } from "react";
import { useMotionPreference } from "@/components/app/MotionPreferenceProvider";

interface GeminiSparkProps {
  className?: string;
  spinning?: boolean;
}

/**
 * OfferHunt architectural emblem:
 * Matte obsidian superellipse housing a crisp broken geometric "O" reticle
 * pierced cleanly at 45° by a sharp upward-right vector lock (↗) with a single luminous apex beacon.
 * High-contrast silhouette engineered to read razor-sharp from 16px favicon to 64px hero.
 */
export function GeminiSpark({ className = "size-6", spinning = false }: GeminiSparkProps) {
  const { reducedMotion } = useMotionPreference();
  const uid = useId().replace(/:/g, "");
  const bgId = `oh-bg-${uid}`;
  const beaconId = `oh-beacon-${uid}`;
  const shouldSpin = spinning && !reducedMotion;

  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={`${className} ${shouldSpin ? "animate-spin" : ""}`}
      style={shouldSpin ? { animationDuration: "2.4s" } : undefined}
    >
      <defs>
        <linearGradient id={bgId} x1="4" y1="2" x2="28" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#18181b" />
          <stop offset="100%" stopColor="#09090b" />
        </linearGradient>
        <linearGradient id={beaconId} x1="15" y1="17" x2="25" y2="7" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#818cf8" />
        </linearGradient>
      </defs>

      {/* Matte obsidian squircle + hairline specular rim */}
      <rect x="1.5" y="1.5" width="29" height="29" rx="8.5" fill={`url(#${bgId})`} />
      <rect
        x="2"
        y="2"
        width="28"
        height="28"
        rx="8"
        stroke="#ffffff"
        strokeOpacity="0.14"
        strokeWidth="1"
      />

      {/* Crisp geometric broken "O" aperture ring (open at NE 45° for the vector breakthrough) */}
      <path
        d="M23.6 15.8A7.6 7.6 0 1 1 16.2 8.4"
        stroke="#ffffff"
        strokeWidth="2.6"
        strokeLinecap="round"
      />

      {/* Sharp NE vector spear piercing out of the ring */}
      <path
        d="M15.4 16.6L23.2 8.8"
        stroke={`url(#${beaconId})`}
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <path
        d="M18.4 8.6H23.4V13.6"
        stroke="#ffffff"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const OfferHuntLogo = GeminiSpark;
