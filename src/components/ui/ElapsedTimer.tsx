"use client";

import { memo, useEffect, useState } from "react";

interface ElapsedTimerProps {
  /** Optional epoch ms start time so elapsed seconds stay accurate across remounts/switches. */
  startedAt?: number;
  prefix?: string;
  suffix?: string;
  className?: string;
}

function computeElapsed(startedAt?: number): number {
  if (typeof startedAt !== "number") return 0;
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
}

export const ElapsedTimer = memo(function ElapsedTimer({
  startedAt,
  prefix = "",
  suffix = "s",
  className,
}: ElapsedTimerProps) {
  const [elapsedSec, setElapsedSec] = useState(() => computeElapsed(startedAt));

  useEffect(() => {
    setElapsedSec(computeElapsed(startedAt));
    const timer = setInterval(() => {
      if (typeof startedAt === "number") {
        setElapsedSec(computeElapsed(startedAt));
      } else {
        setElapsedSec((s) => s + 1);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <span className={className}>
      {prefix}
      {elapsedSec}
      {suffix}
    </span>
  );
});
