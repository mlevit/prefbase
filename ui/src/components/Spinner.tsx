import { s } from "../strings.js";

/** A spinning ring. It is decorative: the busy control or region says what is loading. */
export function Spinner({ size = "md" }: { size?: "sm" | "md" }) {
  const box = size === "sm" ? "size-4" : "size-6";
  return (
    <svg className={`${box} shrink-0 motion-safe:animate-spin`} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** A centred spinner for a whole page, announced to screen readers. */
export function PageSpinner() {
  return (
    <div className="flex min-h-[50dvh] items-center justify-center text-muted" role="status">
      <Spinner />
      <span className="sr-only">{s.app.loading}</span>
    </div>
  );
}

/** Grey bars where rows will appear, while a list loads. */
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface" role="status" aria-busy="true">
      <span className="sr-only">{s.app.loading}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex flex-col gap-2 px-4 py-4" aria-hidden="true">
          <div className="h-4 w-1/3 rounded bg-surface-2 motion-safe:animate-pulse" />
          <div className="h-3 w-2/3 rounded bg-surface-2 motion-safe:animate-pulse" />
        </div>
      ))}
    </div>
  );
}
