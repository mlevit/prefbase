import type { ChangeClass, FieldChange } from "../api.js";
import { functionSummary } from "../format.js";
import { s } from "../strings.js";
import { Badge, type BadgeTone } from "./Badge.js";

const CLASS_TONE: Record<ChangeClass, BadgeTone> = { safe: "success", widening: "warning", migrating: "danger" };

/** The class of a change: safe, widening or migrating. Its title says what the class means. */
export function ClassBadge({ value }: { value: ChangeClass }) {
  return (
    <Badge tone={CLASS_TONE[value]} title={s.detail.classHelp[value]}>
      {s.detail.classes[value]}
    </Badge>
  );
}

function Value({ field, present, value }: { field: string; present: boolean; value: unknown }) {
  if (!present) return <span className="text-muted italic">{s.detail.diff.absent}</span>;
  // A function's code can be 16 KB: its size says enough here. The pending revision's card shows the new code.
  if (field.startsWith("functions.")) return <span className="text-fg">{functionSummary(value)}</span>;
  return <code className="font-mono text-fg wrap-anywhere">{JSON.stringify(value)}</code>;
}

/**
 * The changed fields of a definition, each with its value before and after. Three columns from the sm breakpoint,
 * and one field per block on a phone, each value with its label.
 */
export function DiffList({ changes }: { changes: FieldChange[] }) {
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div aria-hidden="true" className="hidden grid-cols-[9rem_1fr_1fr] gap-3 border-b border-border bg-surface-2 px-3 py-1.5 text-xs font-medium text-muted sm:grid">
        <span>{s.detail.diff.field}</span>
        <span>{s.detail.diff.before}</span>
        <span>{s.detail.diff.after}</span>
      </div>
      <ul aria-label={s.detail.diff.label} className="divide-y divide-border">
        {changes.map((c) => (
          <li key={c.field} className="flex flex-col gap-1.5 px-3 py-2.5 text-sm sm:grid sm:grid-cols-[9rem_1fr_1fr] sm:gap-3">
            <span className="font-medium">{s.detail.diffField[c.field] ?? c.field}</span>
            <span className="flex min-w-0 gap-2 text-xs leading-5 sm:text-sm">
              <span className="w-12 shrink-0 text-muted sm:sr-only">{s.detail.diff.before}</span>
              <Value field={c.field} present={"before" in c} value={c.before} />
            </span>
            <span className="flex min-w-0 gap-2 text-xs leading-5 sm:text-sm">
              <span className="w-12 shrink-0 text-muted sm:sr-only">{s.detail.diff.after}</span>
              <Value field={c.field} present={"after" in c} value={c.after} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
