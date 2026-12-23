"use client";

import { useEffect, useRef } from "react";

export interface AbortableStreamsManager {
  /**
   * Registers a new AbortController under `key`, aborting any previous controller
   * currently registered for the same key.
   */
  start: (key: string) => AbortController;
  /**
   * Releases `key` only if `controller` is still the active controller for that key.
   * Returns `false` when a newer superseding controller currently owns `key` (so callers
   * should skip clearing shared loading UI state), and `true` otherwise.
   */
  release: (key: string, controller: AbortController) => boolean;
  /**
   * Aborts and unregisters the active controller for `key`, if any.
   */
  abort: (key: string) => void;
  /**
   * Aborts and unregisters all active controllers managed by this instance.
   */
  abortAll: () => void;
  /**
   * Returns true if a controller is currently registered under `key`.
   */
  has: (key: string) => boolean;
  /**
   * Returns the number of currently active registered controllers.
   */
  activeCount: () => number;
}

/**
 * Creates a keyed registry of AbortControllers that supports superseding-request
 * cancellation, identity-guarded cleanup, and bulk cancellation.
 */
export function createAbortableStreamsManager(): AbortableStreamsManager {
  const controllers = new Map<string, AbortController>();

  return {
    start(key: string): AbortController {
      const existing = controllers.get(key);
      if (existing) {
        controllers.delete(key);
        existing.abort();
      }
      const next = new AbortController();
      controllers.set(key, next);
      return next;
    },

    release(key: string, controller: AbortController): boolean {
      const current = controllers.get(key);
      if (current === controller) {
        controllers.delete(key);
        return true;
      }
      // No active controller for this key (e.g. cancelled via abort/abortAll) -> safe to clear UI state.
      // Another controller owns this key -> a superseding request is active, do not clear UI state.
      return current === undefined;
    },

    abort(key: string): void {
      const existing = controllers.get(key);
      if (!existing) return;
      controllers.delete(key);
      existing.abort();
    },

    abortAll(): void {
      if (controllers.size === 0) return;
      const active = Array.from(controllers.values());
      controllers.clear();
      for (const controller of active) {
        controller.abort();
      }
    },

    has(key: string): boolean {
      return controllers.has(key);
    },

    activeCount(): number {
      return controllers.size;
    },
  };
}

/**
 * Shared client hook that manages keyed AbortController instances with automatic
 * cleanup on component unmount and whenever `resetSignal` changes.
 */
export function useAbortableStreams(resetSignal?: number): AbortableStreamsManager {
  const managerRef = useRef<AbortableStreamsManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = createAbortableStreamsManager();
  }

  const prevResetSignalRef = useRef(resetSignal);
  useEffect(() => {
    if (prevResetSignalRef.current !== resetSignal) {
      prevResetSignalRef.current = resetSignal;
      managerRef.current?.abortAll();
    }
  }, [resetSignal]);

  useEffect(() => {
    const manager = managerRef.current;
    return () => {
      manager?.abortAll();
    };
  }, []);

  return managerRef.current;
}
