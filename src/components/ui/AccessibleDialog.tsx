"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

// ---------------------------------------------------------------------------
// Focusable element utilities
// ---------------------------------------------------------------------------

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "summary",
  "audio[controls]",
  "video[controls]",
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isElementVisible(el: HTMLElement): boolean {
  if (el.hasAttribute("hidden") || el.hasAttribute("inert")) return false;
  if (el.closest("[hidden], [inert]")) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  if (el.getClientRects().length === 0) return false;
  return true;
}

function isInteractiveCustomElement(el: HTMLElement): boolean {
  if (!el.tagName.includes("-")) return true;
  // Exclude non-interactive web components (e.g., @material/web md-ripple)
  // unless they explicitly opt into tab focus with a non-negative tabindex.
  const tabIndexAttr = el.getAttribute("tabindex");
  if (tabIndexAttr === null) return false;
  const parsed = Number.parseInt(tabIndexAttr, 10);
  return !Number.isNaN(parsed) && parsed >= 0;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
  return candidates.filter((el) => {
    if (el.tabIndex < 0) return false;
    if ((el as HTMLButtonElement).disabled) return false;
    if (!isInteractiveCustomElement(el)) return false;
    return isElementVisible(el);
  });
}

// ---------------------------------------------------------------------------
// Lightweight overlay stack manager (inert + aria-hidden fallback)
// ---------------------------------------------------------------------------

interface OverlayEntry {
  id: symbol;
  portalRoot: HTMLElement;
  originFocus: HTMLElement | null;
}

interface SavedSiblingState {
  hadInert: boolean;
  inertAttr: string | null;
  ariaHidden: string | null;
}

const IGNORED_BODY_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
  "LINK",
  "NEXT-ROUTE-ANNOUNCER",
]);

const overlayStack: OverlayEntry[] = [];
const savedSiblings = new Map<HTMLElement, SavedSiblingState>();
let lastClosedOriginFocus: HTMLElement | null = null;
let clearLastOriginScheduled = false;

function scheduleClearLastOrigin() {
  if (clearLastOriginScheduled) return;
  clearLastOriginScheduled = true;
  queueMicrotask(() => {
    clearLastOriginScheduled = false;
    lastClosedOriginFocus = null;
  });
}

function setSiblingInert(el: HTMLElement) {
  if (!savedSiblings.has(el)) {
    savedSiblings.set(el, {
      hadInert: Boolean((el as HTMLElement & { inert?: boolean }).inert),
      inertAttr: el.getAttribute("inert"),
      ariaHidden: el.getAttribute("aria-hidden"),
    });
  }
  (el as HTMLElement & { inert: boolean }).inert = true;
  el.setAttribute("inert", "");
  el.setAttribute("aria-hidden", "true");
}

function restoreSiblingState(el: HTMLElement) {
  const saved = savedSiblings.get(el);
  if (!saved) return;
  savedSiblings.delete(el);
  (el as HTMLElement & { inert: boolean }).inert = saved.hadInert;
  if (saved.inertAttr === null) {
    el.removeAttribute("inert");
  } else {
    el.setAttribute("inert", saved.inertAttr);
  }
  if (saved.ariaHidden === null) {
    el.removeAttribute("aria-hidden");
  } else {
    el.setAttribute("aria-hidden", saved.ariaHidden);
  }
}

export function isOverlayInertnessExempt(el: {
  tagName: string;
  hasAttribute: (name: string) => boolean;
}): boolean {
  return (
    IGNORED_BODY_TAGS.has(el.tagName) ||
    el.hasAttribute("data-live-announcer-root") ||
    el.hasAttribute("data-live-announcer")
  );
}

export function syncOverlayInertnessForRoot(activePortalRoot: HTMLElement | null) {
  if (typeof document === "undefined") return;

  if (!activePortalRoot) {
    for (const el of Array.from(savedSiblings.keys())) {
      restoreSiblingState(el);
    }
    return;
  }

  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (isOverlayInertnessExempt(child)) continue;

    if (child === activePortalRoot) {
      restoreSiblingState(child);
    } else {
      setSiblingInert(child);
    }
  }
}

function syncOverlayInertness() {
  const top = overlayStack[overlayStack.length - 1];
  syncOverlayInertnessForRoot(top?.portalRoot ?? null);
}

export function isTopOverlay(id: symbol): boolean {
  const top = overlayStack[overlayStack.length - 1];
  return top?.id === id;
}

export function getTopOverlayRoot(): HTMLElement | null {
  return overlayStack[overlayStack.length - 1]?.portalRoot ?? null;
}

export function consumeLastClosedOriginFocus(): HTMLElement | null {
  const origin = lastClosedOriginFocus;
  lastClosedOriginFocus = null;
  return origin;
}

export function useOverlayStack(
  active: boolean,
  portalRootRef: RefObject<HTMLElement | null>,
  originFocusRef?: RefObject<HTMLElement | null>,
): symbol {
  const idRef = useRef<symbol | null>(null);
  if (idRef.current === null) {
    idRef.current = Symbol("accessible-overlay");
  }
  const id = idRef.current;

  useEffect(() => {
    const portalRoot = portalRootRef.current;
    if (!active || !portalRoot) return;

    const entry: OverlayEntry = {
      id,
      portalRoot,
      originFocus:
        originFocusRef?.current ??
        (document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null),
    };

    overlayStack.push(entry);
    syncOverlayInertness();

    return () => {
      const idx = overlayStack.findIndex((item) => item.id === id);
      if (idx !== -1) {
        const [removed] = overlayStack.splice(idx, 1);
        if (overlayStack.length === 0 && removed?.originFocus) {
          lastClosedOriginFocus = removed.originFocus;
          scheduleClearLastOrigin();
        }
      }
      syncOverlayInertness();
    };
  }, [active, id, portalRootRef, originFocusRef]);

  return id;
}

// ---------------------------------------------------------------------------
// Focus hooks: useFocusReturn & useFocusTrap
// ---------------------------------------------------------------------------

export interface UseFocusReturnOptions {
  returnFocusTo?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  capturedFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Captures `document.activeElement` when `active` becomes true and restores
 * focus to it (or `returnFocusTo`, falling back to `fallbackFocusRef` if the
 * primary target is disconnected or unavailable) when `active` becomes false
 * or unmounts. Coordinates with the overlay stack so focus is restored only
 * after background inertness is cleared and never stolen from a newly opened
 * topmost overlay.
 */
export function useFocusReturn(
  active: boolean,
  options?: UseFocusReturnOptions,
) {
  const returnFocusTo = options?.returnFocusTo;
  const fallbackFocusRef = options?.fallbackFocusRef;
  const capturedFocusRef = options?.capturedFocusRef;
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!active) return;

    const handoff = consumeLastClosedOriginFocus();
    const activeEl =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : null;

    // If an overlay just closed in the same commit (e.g. AccountTierModal ->
    // TierUpgradeCeremony), inherit its pre-overlay trigger focus instead of
    // an element inside the exiting dialog.
    const captured: HTMLElement | null =
      handoff && handoff.isConnected ? handoff : activeEl;

    previousFocusRef.current = captured;
    if (capturedFocusRef) {
      capturedFocusRef.current = captured;
    }

    return () => {
      const target = returnFocusTo?.current ?? previousFocusRef.current;
      previousFocusRef.current = null;
      if (!target && !fallbackFocusRef) return;

      queueMicrotask(() => {
        const isEligible = (
          el: HTMLElement | null | undefined,
        ): el is HTMLElement => {
          if (!el || !el.isConnected) return false;
          if ((el as HTMLButtonElement).disabled) return false;
          if (!isElementVisible(el)) return false;
          return typeof el.focus === "function";
        };

        const candidate = isEligible(target)
          ? target
          : isEligible(fallbackFocusRef?.current)
            ? fallbackFocusRef.current
            : null;
        if (!candidate) return;

        const topRoot = getTopOverlayRoot();
        // If another overlay is currently active and the target lies outside it,
        // do not steal focus away from the active overlay.
        if (topRoot && !topRoot.contains(candidate)) return;
        candidate.focus({ preventScroll: true });
      });
    };
  }, [active, returnFocusTo, fallbackFocusRef, capturedFocusRef]);
}

export interface UseFocusTrapOptions {
  initialFocusRef?: RefObject<HTMLElement | null>;
  overlayId?: symbol;
}

/**
 * Traps Tab / Shift+Tab keyboard focus inside `containerRef` while `active`,
 * sets initial focus on activation, and guards against focus escaping via
 * `focusin` for browsers without native `inert` support.
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  options?: UseFocusTrapOptions,
) {
  const initialFocusRef = options?.initialFocusRef;
  const overlayId = options?.overlayId;

  useEffect(() => {
    const container = containerRef.current;
    if (!active || !container) return;

    const isActiveTopmost = () =>
      overlayId ? isTopOverlay(overlayId) : true;

    // Place initial focus inside the container.
    const preferred = initialFocusRef?.current;
    if (
      preferred &&
      container.contains(preferred) &&
      !(preferred as HTMLButtonElement).disabled &&
      isElementVisible(preferred)
    ) {
      preferred.focus({ preventScroll: true });
      if (container.scrollHeight > container.clientHeight) {
        preferred.scrollIntoView?.({ block: "nearest" });
      }
    } else {
      const focusables = getFocusableElements(container);
      const first = focusables[0];
      if (first) {
        first.focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== "Tab") return;
      if (!isActiveTopmost()) return;
      const el = containerRef.current;
      if (!el) return;

      const focusables = getFocusableElements(el);
      if (focusables.length === 0) {
        e.preventDefault();
        el.focus({ preventScroll: true });
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const current = document.activeElement as HTMLElement | null;

      if (e.shiftKey) {
        if (
          !current ||
          current === first ||
          !el.contains(current) ||
          Boolean(
            first.compareDocumentPosition(current) &
              Node.DOCUMENT_POSITION_PRECEDING,
          )
        ) {
          e.preventDefault();
          last.focus();
          last.scrollIntoView?.({ block: "nearest" });
        }
      } else if (
        !current ||
        current === last ||
        !el.contains(current) ||
        Boolean(
          last.compareDocumentPosition(current) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        )
      ) {
        e.preventDefault();
        first.focus();
        first.scrollIntoView?.({ block: "nearest" });
      }
    }

    function handleFocusIn(e: FocusEvent) {
      if (!isActiveTopmost()) return;
      const el = containerRef.current;
      if (!el) return;
      const target = e.target as Node | null;
      if (target && el.contains(target)) return;

      const focusables = getFocusableElements(el);
      const fallback = focusables[0] ?? el;
      fallback.focus({ preventScroll: true });
    }

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("focusin", handleFocusIn);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("focusin", handleFocusIn);
    };
  }, [active, containerRef, initialFocusRef, overlayId]);
}

// ---------------------------------------------------------------------------
// AccessibleDialog component
// ---------------------------------------------------------------------------

/**
 * Enforced base layout classes for the backdrop and panel so consumer overrides
 * cannot accidentally drop fixed positioning, viewport height caps, or vertical
 * scrolling (WCAG 2.2 SC 1.4.10 Reflow / Technique C31 / Failure F102).
 *
 * Tailwind v4 emits `.max-h-[90dvh]` before `.max-h-[90vh]` alphabetically, so
 * `supports-[max-height:90dvh]:max-h-[90dvh]` ensures modern browsers apply
 * `90dvh` while older browsers without `dvh` support fall back to `90vh`.
 */
export const ACCESSIBLE_DIALOG_BACKDROP_BASE_CLASS =
  "dialog-backdrop-enter fixed inset-0 z-50 flex items-center justify-center overflow-y-auto overscroll-contain";

export const ACCESSIBLE_DIALOG_DEFAULT_BACKDROP_CLASS =
  "bg-black/35 p-2 sm:p-4";

export const ACCESSIBLE_DIALOG_PANEL_BASE_CLASS =
  "dialog-panel-enter max-h-[90vh] max-h-[90dvh] supports-[max-height:90dvh]:max-h-[90dvh] overflow-y-auto overscroll-contain my-auto";

export const ACCESSIBLE_DIALOG_DEFAULT_PANEL_CLASS =
  "w-full max-w-md rounded-[24px] bg-white p-5 shadow-xl sm:p-6";

export function composeAccessibleDialogBackdropClassName(
  backdropClassName = ACCESSIBLE_DIALOG_DEFAULT_BACKDROP_CLASS,
): string {
  const trimmed = backdropClassName.trim();
  return trimmed
    ? `${ACCESSIBLE_DIALOG_BACKDROP_BASE_CLASS} ${trimmed}`
    : ACCESSIBLE_DIALOG_BACKDROP_BASE_CLASS;
}

export function composeAccessibleDialogPanelClassName(
  panelClassName = ACCESSIBLE_DIALOG_DEFAULT_PANEL_CLASS,
): string {
  const trimmed = panelClassName.trim();
  return trimmed
    ? `${ACCESSIBLE_DIALOG_PANEL_BASE_CLASS} ${trimmed}`
    : ACCESSIBLE_DIALOG_PANEL_BASE_CLASS;
}

export interface AccessibleDialogIds {
  titleId: string;
  descriptionId: string;
}

export interface AccessibleDialogProps {
  open: boolean;
  onClose: () => void;
  role?: "dialog" | "alertdialog";
  /** Accessible label fallback when not using `titleId` with `aria-labelledby`. */
  ariaLabel?: string;
  /** Set true when rendering an element with `id={descriptionId}` inside the dialog. */
  hasDescription?: boolean;
  /** Prevents Escape and backdrop click dismissal while an async action is in flight. */
  busy?: boolean;
  /** Optional element to focus initially instead of the first focusable control. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Optional element to restore focus to on close instead of the previous activeElement. */
  returnFocusTo?: RefObject<HTMLElement | null>;
  /** Optional fallback element to focus on close if the original trigger disconnected. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  /** Visual styling overrides for the backdrop (background, blur, padding). */
  backdropClassName?: string;
  /** Visual styling overrides for the panel (width, border, surface, padding). */
  panelClassName?: string;
  cssScope?: string;
  children: ReactNode | ((ids: AccessibleDialogIds) => ReactNode);
}

export function AccessibleDialog({
  open,
  onClose,
  role = "dialog",
  ariaLabel,
  hasDescription = false,
  busy = false,
  initialFocusRef,
  returnFocusTo,
  fallbackFocusRef,
  backdropClassName = ACCESSIBLE_DIALOG_DEFAULT_BACKDROP_CLASS,
  panelClassName = ACCESSIBLE_DIALOG_DEFAULT_PANEL_CLASS,
  cssScope,
  children,
}: AccessibleDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const [mounted, setMounted] = useState(false);

  const portalHostRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const capturedFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    setMounted(true);
  }, []);

  const isActive = open && mounted;

  // Effect order matters:
  // 1. Capture previous activeElement BEFORE inertness blurs it.
  useFocusReturn(isActive, { returnFocusTo, fallbackFocusRef, capturedFocusRef });
  // 2. Push onto overlay stack and apply inert + aria-hidden to background siblings.
  const overlayId = useOverlayStack(isActive, portalHostRef, capturedFocusRef);
  // 3. Move initial focus into the dialog and trap Tab / Shift+Tab.
  useFocusTrap(panelRef, isActive, { initialFocusRef, overlayId });

  // Escape dismissal for the topmost active dialog only.
  useEffect(() => {
    if (!isActive) return;

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (!isTopOverlay(overlayId)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!busy) {
        onCloseRef.current();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isActive, busy, overlayId]);

  if (!mounted) return null;

  const content =
    typeof children === "function"
      ? children({ titleId, descriptionId })
      : children;

  return createPortal(
    <div ref={portalHostRef} data-accessible-dialog-root="" data-css-scope={cssScope}>
      {open && (
        <div
          className={composeAccessibleDialogBackdropClassName(backdropClassName)}
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) {
              onCloseRef.current();
            }
          }}
        >
          <div
            ref={panelRef}
            role={role}
            aria-modal="true"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabel ? undefined : titleId}
            aria-describedby={hasDescription ? descriptionId : undefined}
            tabIndex={-1}
            className={composeAccessibleDialogPanelClassName(panelClassName)}
          >
            {content}
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
