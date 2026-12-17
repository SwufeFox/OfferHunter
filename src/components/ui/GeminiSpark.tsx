"use client";

interface GeminiSparkProps {
  className?: string;
  spinning?: boolean;
}

/**
 * Signature 4-point Gemini Sparkle emblem with luminous gradient.
 */
export function GeminiSpark({ className = "h-4 w-4", spinning = false }: GeminiSparkProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`${className} ${spinning ? "animate-spin" : ""}`}
      style={spinning ? { animationDuration: "2.4s" } : undefined}
    >
      <defs>
        <linearGradient id="gemini-spark-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="48%" stopColor="#8B5CF6" />
          <stop offset="100%" stopColor="#D96570" />
        </linearGradient>
      </defs>
      <path
        d="M12 2C12.3 7.1 16.9 11.7 22 12C16.9 12.3 12.3 16.9 12 22C11.7 16.9 7.1 12.3 2 12C7.1 11.7 11.7 7.1 12 2Z"
        fill="url(#gemini-spark-grad)"
      />
    </svg>
  );
}
