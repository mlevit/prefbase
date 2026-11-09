import type { ReactNode } from "react";
import { WarningIcon } from "./icons.js";

export type BannerTone = "info" | "warning" | "danger";

const TONE: Record<BannerTone, string> = {
  info: "bg-accent-soft text-accent-soft-fg",
  warning: "bg-warning-soft text-warning-soft-fg",
  danger: "bg-danger-soft text-danger-soft-fg",
};

/**
 * A note across a page or a sheet: a retired project, a deprecation, a stale file. `alert` announces it, for a banner
 * that appears after an action. `action` is a button under the text.
 */
export function Banner({ tone = "info", title, children, action, alert = false }: { tone?: BannerTone; title: string; children?: ReactNode; action?: ReactNode; alert?: boolean }) {
  return (
    <div className={`flex gap-2.5 rounded-lg px-4 py-3 text-sm leading-5 ${TONE[tone]}`} role={alert ? "alert" : undefined}>
      {/* The 20 px icon and the title's 20 px line share a centre line. */}
      <WarningIcon />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="font-semibold break-words">{title}</p>
        {children !== undefined && <div className="flex flex-col gap-1 break-words">{children}</div>}
        {action !== undefined && <div className="pt-1.5">{action}</div>}
      </div>
    </div>
  );
}
