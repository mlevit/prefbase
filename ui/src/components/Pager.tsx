import { s } from "../strings.js";
import { Button } from "./Button.js";

/**
 * Previous and Next for a list the server answers in pages. `next` is the server's next offset, or null. A button
 * that cannot run (Previous on the first page, Next on the last) is hidden, not disabled.
 */
export function Pager({ offset, count, next, limit, onChange }: { offset: number; count: number; next: number | null; limit: number; onChange: (offset: number) => void }) {
  if (offset === 0 && next === null) return null;
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm text-muted" aria-live="polite">
        {s.common.pageOf(offset + 1, offset + count)}
      </span>
      <div className="flex gap-2">
        {offset > 0 && (
          <Button size="sm" onClick={() => onChange(Math.max(0, offset - limit))}>
            {s.common.previous}
          </Button>
        )}
        {next !== null && (
          <Button size="sm" onClick={() => onChange(next)}>
            {s.common.next}
          </Button>
        )}
      </div>
    </div>
  );
}
