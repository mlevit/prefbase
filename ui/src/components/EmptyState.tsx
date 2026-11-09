import type { ReactNode } from "react";

/** What an empty list says, and the next step as a button. */
export function EmptyState({ title, body, action }: { title: string; body: ReactNode; action?: ReactNode }) {
  return (
    <div data-empty-state className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border-strong px-5 py-10 text-center">
      <h2 className="text-base font-semibold text-fg">{title}</h2>
      <p className="max-w-sm text-sm leading-6 text-muted">{body}</p>
      {action !== undefined && <div className="pt-1">{action}</div>}
    </div>
  );
}
