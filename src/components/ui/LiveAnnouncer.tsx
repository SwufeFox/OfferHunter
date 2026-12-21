"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type AnnouncePoliteness = "polite" | "assertive";

export const POLITE_COALESCE_MS = 250;

type AnnounceFn = (message: string, politeness?: AnnouncePoliteness) => void;

const LiveAnnouncerContext = createContext<AnnounceFn | null>(null);

export interface AnnouncerScheduler {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  requestAnimationFrame: (fn: () => void) => number;
  cancelAnimationFrame: (id: number) => void;
}

const defaultScheduler: AnnouncerScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  requestAnimationFrame: (fn) =>
    typeof globalThis.requestAnimationFrame === "function"
      ? globalThis.requestAnimationFrame(fn)
      : (globalThis.setTimeout(fn, 0) as unknown as number),
  cancelAnimationFrame: (id) => {
    if (typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(id);
    } else {
      globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    }
  },
};

export interface LiveAnnouncerController {
  announce: AnnounceFn;
  dispose: () => void;
}

/**
 * Pure controller for live region scheduling:
 * - Polite messages coalesce rapid bursts within `coalesceMs` (250ms) so only
 *   the latest milestone is spoken.
 * - Assertive messages flush immediately.
 * - Repeated identical messages clear to "" and re-inject on the next animation
 *   frame so screen readers (Firefox+NVDA, Safari+VoiceOver) re-announce them.
 */
export function createLiveAnnouncerController(
  onUpdate: (politeness: AnnouncePoliteness, text: string) => void,
  options?: {
    coalesceMs?: number;
    scheduler?: AnnouncerScheduler;
  },
): LiveAnnouncerController {
  const coalesceMs = options?.coalesceMs ?? POLITE_COALESCE_MS;
  const scheduler = options?.scheduler ?? defaultScheduler;

  let politeTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPolite: string | null = null;
  let politeRaf: number | null = null;
  let assertiveRaf: number | null = null;

  function commit(politeness: AnnouncePoliteness, text: string) {
    if (politeness === "assertive") {
      if (assertiveRaf !== null) {
        scheduler.cancelAnimationFrame(assertiveRaf);
        assertiveRaf = null;
      }
      onUpdate("assertive", "");
      assertiveRaf = scheduler.requestAnimationFrame(() => {
        assertiveRaf = null;
        onUpdate("assertive", text);
      });
      return;
    }

    if (politeRaf !== null) {
      scheduler.cancelAnimationFrame(politeRaf);
      politeRaf = null;
    }
    onUpdate("polite", "");
    politeRaf = scheduler.requestAnimationFrame(() => {
      politeRaf = null;
      onUpdate("polite", text);
    });
  }

  const announce: AnnounceFn = (message, politeness = "polite") => {
    const trimmed = message.trim();
    if (!trimmed) return;

    if (politeness === "assertive") {
      commit("assertive", trimmed);
      return;
    }

    pendingPolite = trimmed;
    if (politeTimer === null) {
      politeTimer = scheduler.setTimeout(() => {
        politeTimer = null;
        const next = pendingPolite;
        pendingPolite = null;
        if (next) {
          commit("polite", next);
        }
      }, coalesceMs);
    }
  };

  function dispose() {
    if (politeTimer !== null) {
      scheduler.clearTimeout(politeTimer);
      politeTimer = null;
    }
    pendingPolite = null;
    if (politeRaf !== null) {
      scheduler.cancelAnimationFrame(politeRaf);
      politeRaf = null;
    }
    if (assertiveRaf !== null) {
      scheduler.cancelAnimationFrame(assertiveRaf);
      assertiveRaf = null;
    }
  }

  return { announce, dispose };
}

export function LiveAnnouncerProvider({ children }: { children: ReactNode }) {
  const [politeMessage, setPoliteMessage] = useState("");
  const [assertiveMessage, setAssertiveMessage] = useState("");
  const controllerRef = useRef<LiveAnnouncerController | null>(null);

  if (controllerRef.current === null) {
    controllerRef.current = createLiveAnnouncerController((politeness, text) => {
      if (politeness === "assertive") {
        setAssertiveMessage(text);
      } else {
        setPoliteMessage(text);
      }
    });
  }

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.dispose();
    };
  }, []);

  const announce = useCallback<AnnounceFn>((message, politeness = "polite") => {
    controllerRef.current?.announce(message, politeness);
  }, []);

  return (
    <LiveAnnouncerContext.Provider value={announce}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-live-announcer="polite"
        className="sr-only"
      >
        {politeMessage}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        data-live-announcer="assertive"
        className="sr-only"
      >
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext.Provider>
  );
}

export function useAnnounce(): (message: string, politeness?: AnnouncePoliteness) => void;
export function useAnnounce(defaultPoliteness: AnnouncePoliteness): (message: string) => void;
export function useAnnounce(defaultPoliteness?: AnnouncePoliteness) {
  const ctx = useContext(LiveAnnouncerContext);
  return useCallback(
    (message: string, politeness?: AnnouncePoliteness) => {
      ctx?.(message, politeness ?? defaultPoliteness ?? "polite");
    },
    [ctx, defaultPoliteness],
  );
}
