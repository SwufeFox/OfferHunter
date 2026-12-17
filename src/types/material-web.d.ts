import type { DetailedHTMLProps, HTMLAttributes } from "react";

type MdElement<T = Record<string, unknown>> = DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & T;

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "md-filled-button": MdElement<{ disabled?: boolean; type?: string; href?: string }>;
      "md-filled-tonal-button": MdElement<{ disabled?: boolean; type?: string; href?: string }>;
      "md-outlined-button": MdElement<{ disabled?: boolean; type?: string; href?: string }>;
      "md-text-button": MdElement<{ disabled?: boolean; type?: string; href?: string }>;
      "md-icon-button": MdElement<{ disabled?: boolean; type?: string; "aria-label"?: string }>;
      "md-filled-icon-button": MdElement<{ disabled?: boolean; type?: string; "aria-label"?: string }>;
      "md-linear-progress": MdElement<{
        value?: number;
        max?: number;
        indeterminate?: boolean;
        "four-color"?: boolean;
      }>;
      "md-circular-progress": MdElement<{
        value?: number;
        indeterminate?: boolean;
        "four-color"?: boolean;
      }>;
      "md-chip-set": MdElement;
      "md-assist-chip": MdElement<{ label?: string; elevated?: boolean; href?: string }>;
      "md-ripple": MdElement<{ disabled?: boolean }>;
      "md-divider": MdElement<{ inset?: boolean }>;
      "md-elevation": MdElement;
      "md-tabs": MdElement<{ "active-tab-index"?: number }>;
      "md-primary-tab": MdElement<{ active?: boolean }>;
    }
  }
}
