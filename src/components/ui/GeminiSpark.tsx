"use client";

import { useId } from "react";

interface GeminiSparkProps {
  className?: string;
  spinning?: boolean;
}

/**
 * OfferHunt flagship emblem:
 * Precision optical crosshair + faceted upward-right hunting arrow (↗)
 * forged inside an obsidian-indigo squircle with electric blue-violet glow.
 */
export function GeminiSpark({ className = "size-6", spinning = false }: GeminiSparkProps) {
  const uid = useId().replace(/:/g, "");
  const bgId = `oh-bg-${uid}`;
  const rimId = `oh-rim-${uid}`;
  const arrowLightId = `oh-al-${uid}`;
  const arrowDarkId = `oh-ad-${uid}`;
  const glowId = `oh-glow-${uid}`;

  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={`${className} ${spinning ? "animate-spin" : ""}`}
      style={spinning ? { animationDuration: "2.4s" } : undefined}
    >
      <defs>
        <linearGradient id={bgId} x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0f172a" />
          <stop offset="55%" stopColor="#1e1b4b" />
          <stop offset="100%" stopColor="#312e81" />
        </linearGradient>
        <linearGradient id={rimId} x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#60a5fa" stopOpacity="0.85" />
          <stop offset="50%" stopColor="#818cf8" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#c084fc" stopOpacity="0.9" />
        </linearGradient>
        <linearGradient id={arrowLightId} x1="8" y1="23" x2="24" y2="8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#93c5fd" />
          <stop offset="55%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#e0e7ff" />
        </linearGradient>
        <linearGradient id={arrowDarkId} x1="14" y1="18" x2="24" y2="9" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3b82f6" />
          <stop offset="100%" stopColor="#a855f7" />
        </linearGradient>
        <radialGradient id={glowId} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(23 9) rotate(90) scale(9)">
          <stop offset="0%" stopColor="#a855f7" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#3b82f6" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* Squircle obsidian base + metallic gradient rim */}
      <rect x="1.5" y="1.5" width="29" height="29" rx="8.5" fill={`url(#${bgId})`} />
      <rect x="1.5" y="1.5" width="29" height="29" rx="8.5" stroke={`url(#${rimId})`} strokeWidth="1.25" />

      {/* Subtle apex aura */}
      <circle cx="23" cy="9" r="9" fill={`url(#${glowId})`} />

      {/* Precision broken radar / sight ring */}
      <path
        d="M8.5 13.2A8 8 0 0 1 13.2 8.5M18.8 23.5A8 8 0 0 0 23.5 18.8"
        stroke="#818cf8"
        strokeOpacity="0.55"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <path
        d="M16 4.8V6.6M16 25.4V27.2M4.8 16H6.6M25.4 16H27.2"
        stroke="#93c5fd"
        strokeOpacity="0.45"
        strokeWidth="1.2"
        strokeLinecap="round"
      />

      {/* Two-tone faceted hunting arrow locking NE (↗) */}
      <path
        d="M9.4 15.6L22.6 9.4L16.3 15.7L9.4 15.6Z"
        fill={`url(#${arrowLightId})`}
      />
      <path
        d="M22.6 9.4L16.4 22.6L16.3 15.7L22.6 9.4Z"
        fill={`url(#${arrowDarkId})`}
      />

      {/* Luminous target bullseye dot */}
      <circle cx="22.6" cy="9.4" r="1.5" fill="#ffffff" />
    </svg>
  );
}

export const OfferHuntLogo = GeminiSpark;
