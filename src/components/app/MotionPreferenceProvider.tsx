"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { MotionConfig } from "framer-motion";

const STORAGE_KEY = "offerhunt:reduce-motion";

interface MotionPreferenceContextValue {
  reducedMotion: boolean;
  osReduced: boolean;
  userOverride: boolean | null;
  toggleReducedMotion: () => void;
  setReducedMotion: (next: boolean) => void;
}

const MotionPreferenceContext = createContext<MotionPreferenceContextValue>({
  reducedMotion: false,
  osReduced: false,
  userOverride: null,
  toggleReducedMotion: () => {},
  setReducedMotion: () => {},
});

export function MotionPreferenceProvider({ children }: { children: ReactNode }) {
  // Keep initial SSR & first hydration render neutral to avoid Next.js hydration mismatches.
  const [osReduced, setOsReduced] = useState(false);
  const [userOverride, setUserOverride] = useState<boolean | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;

    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === "true") setUserOverride(true);
      else if (saved === "false") setUserOverride(false);
    } catch {
      // Ignore storage access errors (e.g. private browsing restrictions).
    }

    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    setOsReduced(mediaQuery.matches);

    const handleChange = (event: MediaQueryListEvent) => {
      setOsReduced(event.matches);
    };

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleChange);
      return () => mediaQuery.removeEventListener("change", handleChange);
    }

    mediaQuery.addListener(handleChange);
    return () => mediaQuery.removeListener(handleChange);
  }, []);

  const reducedMotion = userOverride !== null ? userOverride : osReduced;

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (reducedMotion) {
      document.documentElement.setAttribute("data-reduce-motion", "true");
    } else {
      document.documentElement.removeAttribute("data-reduce-motion");
    }
  }, [reducedMotion]);

  const setReducedMotion = useCallback((next: boolean) => {
    setUserOverride(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // Ignore storage write errors.
    }
  }, []);

  const toggleReducedMotion = useCallback(() => {
    setReducedMotion(!reducedMotion);
  }, [reducedMotion, setReducedMotion]);

  const value = useMemo<MotionPreferenceContextValue>(
    () => ({
      reducedMotion,
      osReduced,
      userOverride,
      toggleReducedMotion,
      setReducedMotion,
    }),
    [reducedMotion, osReduced, userOverride, toggleReducedMotion, setReducedMotion],
  );

  return (
    <MotionPreferenceContext.Provider value={value}>
      <MotionConfig reducedMotion={reducedMotion ? "always" : "user"}>
        {children}
      </MotionConfig>
    </MotionPreferenceContext.Provider>
  );
}

export function useMotionPreference(): MotionPreferenceContextValue {
  return useContext(MotionPreferenceContext);
}
