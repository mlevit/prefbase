import type { ReactNode } from "react";

/**
 * A list of records with columns. From the lg breakpoint each row is a grid under a header row (at md, six columns of
 * tokens leave the name no room). On a narrower screen
 * a row keeps the main value and the actions on the first line, and the other values wrap to a second line with their
 * labels. Each value carries its label for screen readers, so the visual header row is hidden from them.
 *
 * `columns` is the grid template from the lg breakpoint, such as "lg:grid-cols-[1fr_8rem_auto]": the main value,
 * then one column per cell, then the actions.
 */
export function Table({ label, columns, headers, children }: { label: string; columns: string; headers: string[]; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-surface">
      <div aria-hidden="true" className={`hidden gap-4 border-b border-border bg-surface-2 px-4 py-2 text-xs font-medium text-muted lg:grid ${columns}`}>
        {headers.map((h, i) => (
          <div key={i} className="min-w-0 truncate">
            {h}
          </div>
        ))}
      </div>
      <ul aria-label={label} className="divide-y divide-border">
        {children}
      </ul>
    </div>
  );
}

export interface Cell {
  label: string;
  value: ReactNode;
}

export function Row({ columns, primary, cells = [], actions, muted = false }: { columns: string; primary: ReactNode; cells?: Cell[]; actions?: ReactNode; muted?: boolean }) {
  return (
    // relative: a link in `primary` may cover the whole row (`after:absolute after:inset-0`).
    <li className={`relative flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 lg:grid lg:gap-4 ${columns} ${muted ? "text-muted" : ""}`}>
      <div className="min-w-0 flex-1">{primary}</div>
      {actions !== undefined && <div className="flex shrink-0 items-center justify-end gap-2 lg:order-last">{actions}</div>}
      {cells.length > 0 && (
        <div className="flex w-full flex-wrap gap-x-4 gap-y-1 text-xs leading-5 text-muted lg:contents lg:text-sm">
          {cells.map((cell) => (
            <div key={cell.label} className="min-w-0 lg:truncate">
              <span className="lg:sr-only">{cell.label} </span>
              <span className={muted ? "" : "text-fg"}>{cell.value}</span>
            </div>
          ))}
        </div>
      )}
    </li>
  );
}
