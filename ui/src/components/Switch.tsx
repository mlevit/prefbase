import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { useId, type ReactNode } from "react";

/** An on/off switch with its label. The label row is the touch target. The help text describes the switch. */
export function Switch({
  checked,
  onChange,
  label,
  help,
  disabled = false,
  invalid = false,
  hideLabel = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  help?: ReactNode;
  disabled?: boolean;
  /** A form's check refused it, so a failed save moves the focus here (`aria-invalid`). */
  invalid?: boolean;
  /** The label is for a screen reader only, because the row around it says what the switch is (a map entry's key). */
  hideLabel?: boolean;
}) {
  const helpId = useId();
  return (
    <div className="flex flex-col gap-0.5">
      {/* Without a visible label the switch alone is the row, so on a touch screen the row keeps a 44 px width. */}
      <label className={`flex min-h-9 cursor-pointer items-center justify-between gap-4 pointer-coarse:min-h-11 ${hideLabel ? "pointer-coarse:min-w-11" : ""}`}>
        <span className={hideLabel ? "sr-only" : "text-sm font-medium text-fg"}>{label}</span>
        <BaseSwitch.Root
          checked={checked}
          onCheckedChange={(next) => onChange(next)}
          disabled={disabled}
          aria-describedby={help !== undefined ? helpId : undefined}
          aria-invalid={invalid ? true : undefined}
          className="relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border border-input bg-surface-2 p-0.5 transition-colors motion-reduce:transition-none data-checked:border-accent data-checked:bg-accent data-disabled:opacity-60"
        >
          <BaseSwitch.Thumb className="block size-4.5 rounded-full bg-surface transition-transform motion-reduce:transition-none data-checked:translate-x-4" />
        </BaseSwitch.Root>
      </label>
      {help !== undefined && (
        <span id={helpId} className="text-xs leading-5 text-muted">
          {help}
        </span>
      )}
    </div>
  );
}
