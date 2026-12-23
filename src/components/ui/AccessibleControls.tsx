"use client";

import { forwardRef, type ComponentPropsWithoutRef } from "react";

export type AccessibleControlVariant = "outlined" | "embedded";

export interface AccessibleInputProps extends ComponentPropsWithoutRef<"input"> {
  variant?: AccessibleControlVariant;
}

export interface AccessibleTextareaProps extends ComponentPropsWithoutRef<"textarea"> {
  variant?: AccessibleControlVariant;
}

export interface AccessibleSelectProps extends ComponentPropsWithoutRef<"select"> {
  variant?: AccessibleControlVariant;
}

const OUTLINED_BORDER_CLASSES =
  "border border-[var(--app-color-input-border)] focus:border-[var(--app-color-input-border-focus)]";

const EMBEDDED_BORDER_CLASSES = "border-0";

const PLACEHOLDER_CLASSES =
  "placeholder:text-[var(--app-color-placeholder)] placeholder:opacity-100";

function joinClasses(...parts: Array<string | undefined | false>): string {
  return parts.filter(Boolean).join(" ");
}

/**
 * Shared accessible `<input>` primitive enforcing WCAG 2.2 AA contrast tokens:
 * - SC 1.4.11 (3:1+ boundary via `--app-color-input-border` and `--app-color-input-border-focus`)
 * - SC 1.4.3 (4.5:1+ placeholder at 100% opacity via `--app-color-placeholder`)
 * - Preserves real CSS borders for Windows High Contrast Mode (`forced-colors: active`)
 *   and preserves the global `:focus-visible` indicator in `src/app/globals.css`.
 */
export const AccessibleInput = forwardRef<HTMLInputElement, AccessibleInputProps>(
  function AccessibleInput({ variant = "outlined", className, ...props }, ref) {
    const borderClasses =
      variant === "embedded" ? EMBEDDED_BORDER_CLASSES : OUTLINED_BORDER_CLASSES;
    return (
      <input
        ref={ref}
        {...props}
        className={joinClasses(borderClasses, PLACEHOLDER_CLASSES, className)}
      />
    );
  },
);

/**
 * Shared accessible `<textarea>` primitive enforcing WCAG 2.2 AA border and placeholder tokens.
 */
export const AccessibleTextarea = forwardRef<HTMLTextAreaElement, AccessibleTextareaProps>(
  function AccessibleTextarea({ variant = "outlined", className, ...props }, ref) {
    const borderClasses =
      variant === "embedded" ? EMBEDDED_BORDER_CLASSES : OUTLINED_BORDER_CLASSES;
    return (
      <textarea
        ref={ref}
        {...props}
        className={joinClasses(borderClasses, PLACEHOLDER_CLASSES, className)}
      />
    );
  },
);

/**
 * Shared accessible `<select>` primitive enforcing WCAG 2.2 AA border and focus tokens.
 */
export const AccessibleSelect = forwardRef<HTMLSelectElement, AccessibleSelectProps>(
  function AccessibleSelect({ variant = "outlined", className, ...props }, ref) {
    const borderClasses =
      variant === "embedded" ? EMBEDDED_BORDER_CLASSES : OUTLINED_BORDER_CLASSES;
    return (
      <select
        ref={ref}
        {...props}
        className={joinClasses(borderClasses, className)}
      />
    );
  },
);
