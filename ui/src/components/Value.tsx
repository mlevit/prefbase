import { useId, type ReactNode } from "react";
import type { ElementDescriptor, OptionItem, PreferenceType, ValueSource } from "../api.js";
import { canonical, type EntryRow } from "../definition.js";
import { defaultSummary, optionPreview } from "../format.js";
import { s } from "../strings.js";
import { Badge } from "./Badge.js";
import { Button } from "./Button.js";
import { Checkbox } from "./Checkbox.js";
import { Field, Input, PlainSelect, Select, Textarea } from "./Field.js";
import { PlusIcon, TrashIcon } from "./icons.js";
import { Switch } from "./Switch.js";

/** One choice of a select: the value as the control's text, its label, and a note such as "not on offer". */
export interface Choice {
  value: string;
  label?: string;
  note?: string;
}

/**
 * The control for one value of a preference type: a switch for a bool, a select when the rules or an options function
 * list the allowed values, JSON text for a list or a map, and a text box for a number or a string. The New and Edit
 * preference form uses it for the default, and the value editor for a stored value. `definition.ts` turns its text
 * into a value (`parseValueText`) and back (`valueText`).
 */
export function ValueInput({
  type,
  choices,
  choose,
  label,
  help,
  error,
  text,
  onText,
  bool,
  onBool,
  hideLabel = false,
}: {
  type: PreferenceType;
  /** The allowed values, each as its control's text. A select shows them when there are any. */
  choices: Choice[];
  /** The text of an empty first option of the select, for when no value is chosen yet. */
  choose?: string;
  label: string;
  help?: ReactNode;
  error?: string | undefined;
  text: string;
  onText: (text: string) => void;
  bool: boolean;
  onBool: (value: boolean) => void;
  /** A visible heading above says the label (`Field`'s `hideLabel`). A switch keeps its label: it is its text. */
  hideLabel?: boolean;
}) {
  if (type === "bool") {
    return (
      <div className="flex flex-col gap-1.5">
        <Switch checked={bool} onChange={onBool} label={label} help={help} />
        {error !== undefined && (
          <p className="text-sm leading-5 text-danger-soft-fg" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }
  if (choices.length > 0) {
    return (
      <Field label={label} hideLabel={hideLabel} help={help} error={error}>
        <Select value={text} onChange={(e) => onText(e.target.value)} className="font-mono">
          {choose !== undefined && <option value="">{choose}</option>}
          {choices.map((c) => (
            <option key={c.value} value={c.value}>
              {`${s.values.optionText(c.label, c.value)}${c.note !== undefined ? ` (${c.note})` : ""}`}
            </option>
          ))}
        </Select>
      </Field>
    );
  }
  if (type === "list" || type === "map") {
    return (
      <Field label={label} hideLabel={hideLabel} help={help} error={error}>
        <Textarea rows={4} className="font-mono" autoCapitalize="none" spellCheck={false} value={text} onChange={(e) => onText(e.target.value)} />
      </Field>
    );
  }
  return (
    <Field label={label} hideLabel={hideLabel} help={help} error={error}>
      <Input
        className={type === "string" ? "" : "font-mono"}
        inputMode={type === "string" ? "text" : "decimal"}
        autoComplete="off"
        value={text}
        onChange={(e) => onText(e.target.value)}
      />
    </Field>
  );
}

/**
 * The same key for equal JSON values, such as 28 in a stored list and 28 in the options. Canonical JSON, as the server
 * compares them: an object with its fields in another order is the same item.
 */
const idOf = (v: unknown) => canonical(v);

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** An option as a picker or a chip shows it: a scalar's label and value, an object's label and then its fields. */
function optionLabel(item: { value: unknown; label?: string | undefined }, order: readonly string[], chip = false): string {
  if (isObject(item.value)) return s.values.objectText(item.label, optionPreview(item.value, order));
  return chip ? s.values.optionChip(item.label, String(item.value)) : s.values.optionText(item.label, String(item.value));
}

/**
 * The options of a list as a set of checkboxes, each with its label. An object item shows its label, or else its
 * fields on one line, in `order`. An item that is stored but not on offer stays checked at the top, marked, so opening
 * the editor never drops it: the admin unticks it. `text` is the list as JSON, the text of a list's control, so the
 * editor reads and sends it as for any list.
 */
export function OptionsChecklist({
  label,
  help,
  error,
  items,
  order = [],
  text,
  onText,
}: {
  label: string;
  help?: ReactNode;
  error?: string | undefined;
  items: OptionItem[];
  order?: readonly string[];
  text: string;
  onText: (text: string) => void;
}) {
  const helpId = useId();
  const errorId = useId();
  let chosen: unknown[] = [];
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) chosen = parsed;
  } catch {
    chosen = [];
  }
  const offered = new Set(items.map((i) => idOf(i.value)));
  const extra = chosen.filter((v) => !offered.has(idOf(v)));
  const on = new Set(chosen.map(idOf));
  const toggle = (value: unknown, checked: boolean) => {
    const next = new Set(on);
    if (checked) next.add(idOf(value));
    else next.delete(idOf(value));
    // The list keeps the order of the options, and the stored items that are not on offer come last.
    onText(JSON.stringify([...items.map((i) => i.value), ...extra].filter((v) => next.has(idOf(v)))));
  };
  const describedBy = [help !== undefined ? helpId : "", error !== undefined ? errorId : ""].filter(Boolean).join(" ") || undefined;
  return (
    // No aria-invalid here: a group does not take it (ARIA 1.2). The error is an alert, so it is announced.
    <fieldset className="flex min-w-0 flex-col gap-1.5" aria-describedby={describedBy}>
      <legend className="mb-1.5 text-sm font-medium text-fg">{label}</legend>
      <div data-scroll className="flex max-h-72 flex-col overflow-y-auto rounded-md border border-border bg-surface px-3 py-1">
        {extra.map((v) => (
          <Checkbox
            key={`x${idOf(v)}`}
            checked
            onChange={(checked) => toggle(v, checked)}
            label={
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-mono break-all">{optionPreview(v, order)}</span>
                <Badge tone="warning">{s.values.notOfferedItem}</Badge>
              </span>
            }
          />
        ))}
        {items.map((i) => (
          <Checkbox key={idOf(i.value)} checked={on.has(idOf(i.value))} onChange={(checked) => toggle(i.value, checked)} label={<span className="break-words">{optionLabel(i, order)}</span>} />
        ))}
      </div>
      {help !== undefined && (
        <p id={helpId} className="text-xs leading-5 text-muted">
          {help}
        </p>
      )}
      {error !== undefined && (
        <p id={errorId} className="text-sm leading-5 text-danger-soft-fg" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

/**
 * The entries of a map whose options are its keys: a row per entry with its key, chosen from the keys on offer, and its
 * value in the control of the element type (a switch, a select of the allowed values, a text box, or JSON for an
 * object). A key's select offers the keys that no other row uses. A stored key that is not on offer stays in its row,
 * marked, so opening the editor never drops it. Add entry shows while a key on offer is unused. `rowErrors` holds what
 * to fix at a row, by its id. The editor builds the map from the rows when it saves (`entriesValue`).
 */
export function MapEntries({
  label,
  help,
  error,
  rowErrors,
  element,
  choices,
  items,
  rows,
  setRows,
}: {
  label: string;
  help?: ReactNode;
  error?: string | undefined;
  rowErrors: Record<number, string>;
  element: ElementDescriptor;
  /** The allowed values of each entry's value (the map's enum), each as its control's text. */
  choices: Choice[];
  /** The keys on offer. */
  items: OptionItem[];
  rows: EntryRow[];
  setRows: (rows: EntryRow[]) => void;
}) {
  const helpId = useId();
  const errorId = useId();
  const keys = items.filter((i): i is OptionItem & { value: string } => typeof i.value === "string");
  const offered = new Set(keys.map((i) => i.value));
  const used = new Set(rows.map((r) => r.key));
  const unused = keys.filter((i) => !used.has(i.value));
  const change = (id: number, patch: Partial<EntryRow>) => setRows(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const add = () => {
    const key = unused[0]?.value;
    if (key === undefined) return;
    const id = Math.max(0, ...rows.map((r) => r.id)) + 1;
    setRows([...rows, { id, key, text: element.type === "object" ? "{}" : "", bool: false }]);
  };
  const describedBy = [help !== undefined ? helpId : "", error !== undefined ? errorId : ""].filter(Boolean).join(" ") || undefined;
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" aria-describedby={describedBy}>
      <legend className="mb-1.5 text-sm font-medium text-fg">{label}</legend>
      <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-surface px-3">
        {rows.length === 0 && <li className="py-2 text-sm text-muted">{s.values.noEntries}</li>}
        {rows.map((r, i) => {
          const own = offered.has(r.key);
          // The row's own key first when it is not on offer, then the keys on offer that no other row uses.
          const selectable = keys.filter((k) => k.value === r.key || !used.has(k.value));
          const valueLabel = s.values.entryValue(r.key);
          const rowError = rowErrors[r.id];
          const value =
            element.type === "bool" ? (
              <Switch hideLabel checked={r.bool} onChange={(v) => change(r.id, { bool: v })} label={valueLabel} />
            ) : element.type === "object" ? (
              <Field label={valueLabel} hideLabel error={rowError}>
                <Textarea rows={3} className="font-mono" autoCapitalize="none" spellCheck={false} value={r.text} onChange={(e) => change(r.id, { text: e.target.value })} />
              </Field>
            ) : (
              <ValueInput
                type={element.type}
                choices={choices}
                {...(choices.some((c) => c.value === r.text) ? {} : { choose: s.prefSheet.defaultChoose })}
                label={valueLabel}
                hideLabel
                error={rowError}
                text={r.text}
                onText={(text) => change(r.id, { text })}
                bool={r.bool}
                onBool={(v) => change(r.id, { bool: v })}
              />
            );
          // The key gets the room a switch does not need. An object's JSON box goes under its key.
          const columns =
            element.type === "object" ? "grid-cols-[minmax(0,1fr)_auto]" : element.type === "bool" ? "grid-cols-[minmax(0,1fr)_auto_auto]" : "grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]";
          return (
            <li key={r.id} className="flex min-w-0 flex-col gap-2 py-2">
              <div className={`grid min-w-0 items-start gap-2 ${columns}`}>
                <PlainSelect aria-label={s.values.entryKey(i + 1)} className="font-mono" value={r.key} onChange={(e) => change(r.id, { key: e.target.value })}>
                  {!own && <option value={r.key}>{`${r.key} (${s.values.notOfferedItem})`}</option>}
                  {selectable.map((k) => (
                    <option key={k.value} value={k.value}>
                      {s.values.optionText(k.label, k.value)}
                    </option>
                  ))}
                </PlainSelect>
                {element.type !== "object" && value}
                <Button variant="ghost" size="icon" aria-label={s.values.removeEntry(r.key)} onClick={() => setRows(rows.filter((x) => x.id !== r.id))}>
                  <TrashIcon />
                </Button>
              </div>
              {element.type === "object" && value}
              {!own && (
                <span>
                  <Badge tone="warning">{s.values.notOfferedItem}</Badge>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {unused.length > 0 && (
        <div>
          <Button size="sm" onClick={add}>
            <PlusIcon />
            {s.values.addEntry}
          </Button>
        </div>
      )}
      {help !== undefined && (
        <p id={helpId} className="text-xs leading-5 text-muted">
          {help}
        </p>
      )}
      {error !== undefined && (
        <p id={errorId} className="text-sm leading-5 text-danger-soft-fg" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

/**
 * Options as chips: each one's value, then its label when the label differs. An object shows its label first, then its
 * fields on one line in `order`. A long chip is cut at its end, and its title holds the whole text.
 */
export function OptionChips({ items, order = [] }: { items: OptionItem[]; order?: readonly string[] }) {
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
      {items.map((i) => {
        const text = optionLabel(i, order, true);
        return (
          <span key={idOf(i.value)} title={text} className="inline-flex h-5 max-w-full items-center rounded border border-border-strong bg-surface px-1.5 font-mono text-xs text-fg">
            <span className="min-w-0 truncate">{text}</span>
          </span>
        );
      })}
    </span>
  );
}

function isScalar(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

/** A non-empty list or map: shown as indented JSON in a block, not squeezed onto one line. */
export function isJsonBlock(value: unknown): boolean {
  return value !== null && typeof value === "object" && Object.keys(value).length > 0;
}

/** Indented JSON in a block that wraps long lines. Storage stays compact: this is only how it reads. */
export function JsonBlock({ value }: { value: unknown }) {
  return <pre className="min-w-0 basis-full font-mono text-xs leading-5 break-all whitespace-pre-wrap text-fg">{JSON.stringify(value, null, 2)}</pre>;
}

/**
 * A stored or default value, readable: a list or map of plain values as chips, anything else as one line of JSON.
 * An empty list or map shows `[]` or `{}`.
 */
export function ValueView({ value }: { value: unknown }) {
  const code = isJsonBlock(value) ? <JsonBlock value={value} /> : <code className="min-w-0 font-mono break-all text-fg">{defaultSummary(value)}</code>;
  let chips: string[] | undefined;
  if (Array.isArray(value) && value.length > 0 && value.every(isScalar)) chips = value.map(String);
  else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 0 && entries.every(([, v]) => isScalar(v))) chips = entries.map(([k, v]) => s.values.entry(k, String(v)));
  }
  if (chips === undefined) return code;
  // A chip is a value, so it reads in the text colour, unlike the muted Default badge beside it. A long one is cut.
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
      {chips.map((chip, i) => (
        <span key={i} title={chip} className="inline-flex h-5 max-w-full items-center rounded border border-border-strong bg-surface px-1.5 font-mono text-xs text-fg">
          <span className="min-w-0 truncate">{chip}</span>
        </span>
      ))}
    </span>
  );
}

/** "Set" for a stored value, "Default" when the definition's default is served. */
export function SourceBadge({ source }: { source: ValueSource }) {
  return source === "default" ? (
    <Badge title={s.values.defaultTitle}>{s.values.sourceDefault}</Badge>
  ) : (
    <Badge tone="accent" title={source === "user" ? s.values.setUserTitle : s.values.setProjectTitle}>
      {s.values.sourceSet}
    </Badge>
  );
}
