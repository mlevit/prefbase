import type { ReactNode } from "react";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

const TONE: Record<BadgeTone, string> = {
  neutral: "border-border bg-surface-2 text-muted",
  accent: "border-transparent bg-accent-soft text-accent-soft-fg",
  success: "border-transparent bg-success-soft text-success-soft-fg",
  warning: "border-transparent bg-warning-soft text-warning-soft-fg",
  danger: "border-transparent bg-danger-soft text-danger-soft-fg",
};

/** A short label. `mono` is for a type or a key. */
export function Badge({ tone = "neutral", mono = false, title, children }: { tone?: BadgeTone; mono?: boolean; title?: string; children: ReactNode }) {
  return (
    <span
      data-badge
      title={title}
      className={`inline-flex h-5 shrink-0 items-center rounded border px-1.5 text-xs leading-none font-medium whitespace-nowrap ${mono ? "font-mono" : ""} ${TONE[tone]}`}
    >
      {children}
    </span>
  );
}
