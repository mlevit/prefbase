import type { ButtonHTMLAttributes, Ref } from "react";
import { Spinner } from "./Spinner.js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "md" | "sm" | "icon";

const BASE =
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-md border text-sm font-medium whitespace-nowrap select-none " +
  "transition-colors motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-60 active:not-disabled:translate-y-px";

// 44 px high on a touch screen (a coarse pointer) at any width, a phone or a tablet. 36 or 32 px with a mouse.
const SIZE: Record<ButtonSize, string> = {
  md: "h-9 px-3.5 pointer-coarse:h-11 pointer-coarse:px-4",
  sm: "h-8 px-2.5 pointer-coarse:h-11 pointer-coarse:px-3",
  icon: "size-9 pointer-coarse:size-11",
};

// not-disabled, not enabled: a link styled as a button (buttonClass on an <a>) is never :enabled, but it hovers too.
const VARIANT: Record<ButtonVariant, string> = {
  primary: "border-accent bg-accent text-accent-fg hover:not-disabled:border-accent-hover hover:not-disabled:bg-accent-hover",
  secondary: "border-border-strong bg-surface text-fg hover:not-disabled:bg-surface-2",
  ghost: "border-transparent bg-transparent text-fg hover:not-disabled:bg-surface-2",
  danger: "border-danger bg-danger text-danger-fg hover:not-disabled:border-danger-hover hover:not-disabled:bg-danger-hover",
};

export function buttonClass(variant: ButtonVariant = "secondary", size: ButtonSize = "md", extra = ""): string {
  return `${BASE} ${SIZE[size]} ${VARIANT[variant]} ${extra}`.trim();
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner and disables the button while an action runs. */
  busy?: boolean;
}

export function Button({ ref, variant = "secondary", size = "md", busy = false, type = "button", className = "", disabled, children, ...rest }: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      className={buttonClass(variant, size, className)}
      disabled={disabled === true || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy && <Spinner size="sm" />}
      {children}
    </button>
  );
}
