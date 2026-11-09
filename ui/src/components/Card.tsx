import { useId, type ReactNode } from "react";

/** A titled section of a page, with optional actions beside the title. */
export function Card({ title, intro, actions, children }: { title: ReactNode; intro?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-4 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          {/* From sm the actions sit beside the title: the title is as tall as a button, so they share a centre line. */}
          <h2 id={id} className={`flex items-center text-base leading-6 font-semibold break-words ${actions !== undefined ? "sm:min-h-9 sm:pointer-coarse:min-h-11" : ""}`}>
            {title}
          </h2>
          {intro !== undefined && <div className="text-sm leading-6 text-muted">{intro}</div>}
        </div>
        {actions !== undefined && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
