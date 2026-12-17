"use client";

export type TelemetryMeta = Record<string, string | number | boolean>;

export function trackEvent(event: string, meta?: TelemetryMeta): void {
  try {
    const payload = JSON.stringify({ event, ...(meta ? { meta } : {}) });
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([payload], { type: "application/json" });
      navigator.sendBeacon("/api/telemetry", blob);
      return;
    }
    void fetch("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
    });
  } catch {
    // Ignore telemetry failures on client.
  }
}

export async function submitFeedback(input: {
  rating: "up" | "down" | "note";
  context: string;
  comment?: string;
}): Promise<boolean> {
  try {
    const res = await fetch("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "feedback_submitted",
        feedback: {
          rating: input.rating,
          context: input.context,
          comment: input.comment?.trim().slice(0, 500) || undefined,
        },
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
