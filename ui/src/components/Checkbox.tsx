import { useId, type ReactNode } from "react";

/** A native checkbox with its label and a help text that describes it. The whole row is the touch target. */
export function Checkbox({ checked, onChange, label, help }: { checked: boolean; onChange: (checked: boolean) => void; label: ReactNode; help?: ReactNode }) {
  const helpId = useId();
  return (
    <div className="flex flex-col gap-0.5">
      <label className="flex min-h-9 cursor-pointer items-center gap-3 pointer-coarse:min-h-11">
        <input
          type="checkbox"
          className="size-4 shrink-0 accent-accent"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          aria-describedby={help !== undefined ? helpId : undefined}
        />
        <span className="text-sm font-medium text-fg">{label}</span>
      </label>
      {help !== undefined && (
        <span id={helpId} className="pl-7 text-xs leading-5 text-muted">
          {help}
        </span>
      )}
    </div>
  );
}
