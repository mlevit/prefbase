import { Field as BaseField } from "@base-ui/react/field";
import type { InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { s } from "../strings.js";
import { ChevronDownIcon } from "./icons.js";

/**
 * A labelled form control with help text and an error. Base UI's Field links the label, the help and the error to
 * the control (`for`, `aria-describedby`, `aria-invalid`). `error` is shown at once: the server's answer, or a
 * check the form made before sending.
 */
export interface FieldProps {
  label: string;
  help?: ReactNode;
  error?: ReactNode;
  optional?: boolean;
  /** The label is for a screen reader only, because a visible heading above already says it (a fieldset's legend). */
  hideLabel?: boolean;
  className?: string;
  children: ReactNode;
}

export function Field({ label, help, error, optional = false, hideLabel = false, className = "", children }: FieldProps) {
  const invalid = error !== undefined && error !== null && error !== false && error !== "";
  return (
    <BaseField.Root invalid={invalid} className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      <BaseField.Label className={hideLabel ? "sr-only" : "flex items-baseline gap-2 text-sm font-medium text-fg"}>
        {label}
        {optional && <span className="text-xs font-normal text-muted">{s.common.optional}</span>}
      </BaseField.Label>
      {children}
      {help !== undefined && <BaseField.Description className="text-xs leading-5 text-muted">{help}</BaseField.Description>}
      {invalid && (
        <BaseField.Error match className="text-sm leading-5 text-danger-soft-fg" role="alert">
          {error}
        </BaseField.Error>
      )}
    </BaseField.Root>
  );
}

/**
 * The look of a text box or select. Exported for a control that has no visible label of its own (a row of fields).
 * On a touch screen the text is 16 px, so a phone does not zoom in when the box takes focus.
 */
export const CONTROL =
  "w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-fg placeholder:text-muted pointer-coarse:text-base " +
  "data-invalid:border-danger aria-invalid:border-danger disabled:opacity-60";

/** The height of a one-line control: 44 px on a touch screen, 36 px with a mouse, the same as a Button. */
export const CONTROL_HEIGHT = "h-9 pointer-coarse:h-11";

export function Input({ className = "", ref, ...rest }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <BaseField.Control ref={ref} className={`${CONTROL} ${CONTROL_HEIGHT} ${className}`} {...rest} />;
}

export function Textarea({ className = "", ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <BaseField.Control render={<textarea className={`${CONTROL} min-h-24 py-2 leading-6 ${className}`} {...rest} />} />;
}

/*
 * A select draws its own chevron. The browser's arrow (appearance: auto) sits a few pixels from the border, and padding
 * cannot move it. The chevron is 13 px from the outer edge: the 1 px border plus 12 px, the same inset as the text on
 * the left. pr-9 (36 px) keeps the text 8 px clear of it.
 */
const SELECT = `${CONTROL} ${CONTROL_HEIGHT} appearance-none pr-9`;

function Chevron() {
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-3.25 flex items-center text-muted">
      <ChevronDownIcon />
    </span>
  );
}

type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & { /** Classes of the wrapper, such as a width. */ boxClassName?: string };

/** A native select in a `Field`: the phone's own picker, and nothing to load. */
export function Select({ className = "", boxClassName = "", children, ...rest }: SelectProps) {
  return (
    <div className={`relative min-w-0 ${boxClassName}`}>
      <BaseField.Control
        render={
          <select className={`${SELECT} ${className}`} {...rest}>
            {children}
          </select>
        }
      />
      <Chevron />
    </div>
  );
}

type DateInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value"> & { value: string; ref?: Ref<HTMLInputElement> };

/*
 * A native date input in a `Field`: the browser's picker, `min`, the keyboard and the label link stay. The browser's own
 * indicator is invisible and still catches the tap (`.date-input-field` in styles.css), and the select's chevron is drawn
 * in its place, at the same inset. On a touch screen an empty field shows `s.common.pickDate`, because some phones draw
 * nothing there. A browser without `::-webkit-calendar-picker-indicator` (Firefox) keeps its own control: the CSS hides
 * the chevron and the hint there, so there is never a second icon.
 */
export function DateInput({ className = "", value, ref, ...rest }: DateInputProps) {
  const empty = value === "";
  return (
    <div className="relative min-w-0">
      <BaseField.Control
        ref={ref}
        type="date"
        value={value}
        data-empty={empty ? "" : undefined}
        className={`${CONTROL} ${CONTROL_HEIGHT} date-input-field ${className}`}
        {...rest}
      />
      <span className="date-input-icon">
        <Chevron />
      </span>
      {empty && (
        <span aria-hidden="true" className="date-input-hint pointer-events-none absolute inset-y-0 left-3.25 items-center text-sm text-muted pointer-coarse:text-base">
          {s.common.pickDate}
        </span>
      )}
    </div>
  );
}

/** The same select outside a `Field`, for one labelled by `aria-label`, `htmlFor` or a wrapping label. */
export function PlainSelect({ className = "", boxClassName = "", children, ...rest }: SelectProps) {
  return (
    <div className={`relative min-w-0 ${boxClassName}`}>
      <select className={`${SELECT} ${className}`} {...rest}>
        {children}
      </select>
      <Chevron />
    </div>
  );
}
