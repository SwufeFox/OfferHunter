"use client";

import { useId } from "react";

export {
  AccessibleInput,
  AccessibleTextarea,
  AccessibleSelect,
  type AccessibleControlVariant,
  type AccessibleInputProps,
  type AccessibleTextareaProps,
  type AccessibleSelectProps,
} from "./AccessibleControls";

export interface FormFieldControlProps {
  id: string;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
}

export interface FormFieldProps {
  label: React.ReactNode;
  error?: string | null;
  invalid?: boolean;
  describedBy?: string;
  layout?: "stacked" | "inline";
  id?: string;
  className?: string;
  labelClassName?: string;
  errorClassName?: string;
  children: (controlProps: FormFieldControlProps) => React.ReactNode;
}

export function FormField({
  label,
  error,
  invalid = false,
  describedBy,
  layout = "stacked",
  id,
  className,
  labelClassName,
  errorClassName,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const inputId = id ?? `${generatedId}-input`;
  const errorId = `${generatedId}-error`;
  const isInvalid = Boolean(error) || invalid;
  const describedByIds =
    [error ? errorId : null, describedBy || null].filter(Boolean).join(" ") || undefined;

  const controlProps: FormFieldControlProps = {
    id: inputId,
    ...(isInvalid ? { "aria-invalid": true } : {}),
    ...(describedByIds ? { "aria-describedby": describedByIds } : {}),
  };

  const defaultLabelClass =
    layout === "inline"
      ? "shrink-0 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]"
      : "text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)]";

  const labelEl = (
    <label htmlFor={inputId} className={labelClassName ?? defaultLabelClass}>
      {label}
    </label>
  );

  const errorEl = error ? (
    <p
      id={errorId}
      role="alert"
      className={errorClassName ?? "text-xs text-[var(--md-sys-color-error)]"}
    >
      {error}
    </p>
  ) : null;

  if (layout === "inline") {
    return (
      <div className={className ? `flex flex-col gap-1 ${className}` : "flex flex-col gap-1"}>
        <div className="flex min-w-0 items-center gap-2">
          {labelEl}
          {children(controlProps)}
        </div>
        {errorEl}
      </div>
    );
  }

  return (
    <div className={className ? `flex flex-col gap-1 ${className}` : "flex flex-col gap-1"}>
      {labelEl}
      {children(controlProps)}
      {errorEl}
    </div>
  );
}
