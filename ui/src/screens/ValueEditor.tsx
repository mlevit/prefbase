import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { toApiError, type ApiError, type OfferedOptions, type PreferenceDefinition, type SegmentValues, type ValueSource, type ValuesWrite } from "../api.js";
import { Badge } from "../components/Badge.js";
import { Banner } from "../components/Banner.js";
import { Button } from "../components/Button.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ErrorText } from "../components/ErrorState.js";
import { Switch } from "../components/Switch.js";
import { useToast } from "../components/Toast.js";
import { MapEntries, OptionsChecklist, SourceBadge, ValueInput, ValueView, type Choice } from "../components/Value.js";
import { entriesValue, editText, entryRows, errorLines, isCollection, parseValueText, valueText } from "../definition.js";
import { defaultSummary, fieldOrder } from "../format.js";
import { s } from "../strings.js";

/** One preference's value as a read of its segment serves it. */
export interface ValueSlot {
  value: unknown;
  source: ValueSource;
  /** A value is stored but no longer fits the definition, so apps read the default. */
  invalid: boolean;
  /** The stored value fits, but the options function does not offer it now. Apps still read it. */
  notOffered: boolean;
}

/** The slot of `key` in a segment's values, or undefined when the read does not serve it (a draft or a retired preference). */
export function slotOf(values: SegmentValues | undefined, key: string): ValueSlot | undefined {
  const source = values?.sources[key];
  if (values === undefined || source === undefined) return undefined;
  return { value: values.values[key], source, invalid: values.meta[key]?.invalid_override === true, notOffered: values.meta[key]?.not_offered === true };
}

/** The choices of a scalar's select: the allowed values (enum), or the options on offer with their labels. */
function choicesOf(definition: PreferenceDefinition, options: OfferedOptions | undefined, current: string): Choice[] {
  if (isCollection(definition.type)) return [];
  if (options === undefined) return (definition.constraints?.enum ?? []).map((v) => ({ value: String(v) }));
  const offered: Choice[] = options.items.map((i) => ({ value: valueText(definition.type, i.value), ...(i.label !== undefined ? { label: i.label } : {}) }));
  // A stored value that is not on offer stays in the list, marked, so opening the editor never changes it.
  return current === "" || offered.some((c) => c.value === current) ? offered : [{ value: current, note: s.values.notOfferedItem }, ...offered];
}

/**
 * The open state of an inline value editor. Closing it puts focus back on the Edit button, which the row shows again
 * once the editor is gone. `button` is that button's ref. The caller makes it, so the answer holds no ref (the React
 * Compiler's lint would then count each read of `editing` as a read of a ref).
 */
export function useInlineEdit(button: RefObject<HTMLButtonElement | null>): { editing: boolean; open: () => void; close: () => void } {
  const [editing, setEditing] = useState(false);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (editing) wasOpen.current = true;
    else if (wasOpen.current) {
      wasOpen.current = false;
      button.current?.focus();
    }
  }, [editing, button]);
  return { editing, open: () => setEditing(true), close: () => setEditing(false) };
}

/**
 * The value line: the value, Set or Default, the default beside a stored value, and a stored value that no longer fits.
 * `large` is for a card that shows one value, such as the preference page.
 */
export function ValueSummary({ slot, definition, large = false }: { slot: ValueSlot; definition: PreferenceDefinition; large?: boolean }) {
  return (
    <div className={`flex min-w-0 flex-col gap-0.5 text-muted ${large ? "text-sm leading-6" : "text-xs leading-5"}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span>{s.values.label}</span>
        <ValueView value={slot.value} />
        <SourceBadge source={slot.source} />
        {slot.notOffered && (
          <Badge tone="warning" title={s.values.notOfferedTitle}>
            {s.values.notOffered}
          </Badge>
        )}
        {slot.source !== "default" && (
          // No separator: when the line wraps, the default starts the next line cleanly.
          <span className="min-w-0 break-all">
            {s.values.defaultLabel} <code className="font-mono text-fg">{defaultSummary(definition.default)}</code>
          </span>
        )}
      </div>
      {slot.invalid && <p className="text-danger-soft-fg">{s.values.invalidOverride}</p>}
      {slot.notOffered && <p>{s.values.notOfferedBody}</p>}
    </div>
  );
}

/**
 * Edits one stored value in place: the control of its type, Save, Cancel and Reset to default. `write` sends the
 * change with the revision of the values on screen. A 412 means another write came first: a banner offers Reload, and
 * it goes away once the values on screen have a new revision.
 */
export function ValueEditor({
  prefKey,
  definition,
  options,
  slot,
  revision,
  write,
  onReload,
  onClose,
}: {
  prefKey: string;
  definition: PreferenceDefinition;
  /** The options on offer, for a preference with an options function: the picker shows them with their labels. */
  options?: OfferedOptions | undefined;
  slot: ValueSlot;
  revision: number;
  write: (body: ValuesWrite) => Promise<void>;
  onReload: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const nullable = definition.nullable === true;
  const [text, setText] = useState(() => editText(definition.type, slot.value));
  const [bool, setBool] = useState(slot.value === true);
  const [isNull, setIsNull] = useState(nullable && slot.value === null);
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [staleAt, setStaleAt] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const element = definition.element;
  // A map whose options are its keys is a rows editor: a key on offer and a value per row (`MapEntries`).
  const mapEditor = options !== undefined && definition.type === "map" && element !== undefined;
  const [entries, setEntries] = useState(() => (element !== undefined ? entryRows(element, slot.value) : []));
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  const form = useRef<HTMLFormElement>(null);
  const choices = choicesOf(definition, options, text);
  const stale = staleAt === revision;
  // A list with an options function is a set of checkboxes: plain items, or whole objects.
  const checklist = options !== undefined && definition.type === "list";
  // A bool whose options offer one value shows it fixed. A stored value that is not on offer keeps the switch, so
  // opening the editor and saving never changes it.
  const offeredBools = definition.type === "bool" && options !== undefined ? options.items.map((i) => i.value) : [];
  const only = offeredBools.length === 1 && typeof offeredBools[0] === "boolean" ? offeredBools[0] : undefined;
  const storedOther = only !== undefined && slot.source !== "default" && slot.value === !only;
  const fixedBool = only !== undefined && !storedOther ? only : undefined;
  const boolName = (v: boolean) => options?.items.find((i) => i.value === v)?.label ?? s.functions.boolOption(v);

  // Focus moves into the editor when it opens, and to a field the server refused. Its row (the key and the editor)
  // scrolls into view: the page's scroll padding (styles.css) keeps the Save button clear of the sticky header and of
  // the toasts. A row taller than the screen shows its top, so the key does not slide under the header.
  useEffect(() => {
    // A switch has a hidden checkbox beside it: skip that one. A fixed (disabled) switch takes no focus, so Save does.
    form.current
      ?.querySelector<HTMLElement>('[role="switch"]:not([data-disabled]), input:not([aria-hidden="true"]):not([type="hidden"]), select, textarea, button[type="submit"]')
      ?.focus({ preventScroll: true });
    const row = form.current?.closest<HTMLElement>("li, section") ?? form.current;
    // 176 px: the page's scroll padding at the top (5rem) and the bottom (6rem).
    const fits = (row?.getBoundingClientRect().height ?? 0) <= window.innerHeight - 176;
    row?.scrollIntoView?.({ block: fits ? "nearest" : "start" });
  }, []);
  useEffect(() => {
    if (fieldError !== undefined || Object.keys(rowErrors).length > 0) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [fieldError, rowErrors]);

  /** Sends a write. A 412 shows the banner and is not an error. Any other refusal is thrown to the caller. */
  const send = async (body: ValuesWrite, done: string) => {
    try {
      await write(body);
    } catch (err) {
      const e = toApiError(err);
      if (e.status === 412) {
        setStaleAt(revision);
        return;
      }
      throw e;
    }
    toast(done);
    onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setFieldError(undefined);
    setRowErrors({});
    let next: unknown = null;
    if (!isNull && mapEditor && element !== undefined) {
      // The rows editor sends the whole map.
      const built = entriesValue(element, entries);
      if ("errors" in built) {
        setRowErrors(built.errors);
        return;
      }
      next = built.value;
    } else if (!isNull) {
      const parsed = parseValueText(definition.type, text, fixedBool ?? bool);
      if ("error" in parsed) {
        setFieldError(parsed.error);
        return;
      }
      next = parsed.value;
    }
    setBusy(true);
    try {
      await send({ set: { [prefKey]: next } }, s.values.saved(prefKey));
    } catch (err) {
      const e = toApiError(err);
      // A value the rules refuse is about the field. Anything else shows above the buttons.
      if (e.status === 422 && e.key !== undefined) setFieldError(errorLines(e));
      else setError(e);
    } finally {
      setBusy(false);
    }
  };

  const optionsHelp = options === undefined ? "" : `${s.values.optionsFrom[options.source]}${options.stale ? ` ${s.values.optionsStale}` : ""} `;
  const jsonHelp = isCollection(definition.type) && !checklist && !mapEditor ? `${s.prefSheet.defaultJsonHelp(definition.type)} ` : "";
  const help = `${optionsHelp}${jsonHelp}${s.values.cacheHelp}`;
  const resettable = slot.source !== "default" || slot.invalid;
  // A fixed bool says which value is on offer, and a stored value that is not on offer says what Save does.
  const boolHelp =
    fixedBool !== undefined ? `${s.values.boolOnly(boolName(fixedBool))} ${help}` : storedOther && only !== undefined ? `${s.values.boolOnlyStored(boolName(!only), boolName(only))} ${help}` : help;

  return (
    <form ref={form} data-value-editor className="flex max-w-lg flex-col gap-3 rounded-lg border border-border bg-surface-2 p-3 sm:p-4" onSubmit={(e) => void submit(e)} noValidate>
      {nullable && <Switch checked={isNull} onChange={setIsNull} label={s.values.nullValue} />}
      {!isNull &&
        (mapEditor && element !== undefined ? (
          <MapEntries
            label={s.values.field(prefKey)}
            help={`${s.values.entriesHelp} ${help}`}
            error={fieldError}
            rowErrors={rowErrors}
            element={element}
            choices={(definition.constraints?.enum ?? []).map((v) => ({ value: String(v) }))}
            items={options?.items ?? []}
            rows={entries}
            setRows={setEntries}
          />
        ) : checklist ? (
          <OptionsChecklist label={s.values.field(prefKey)} help={help} error={fieldError} items={options?.items ?? []} order={fieldOrder(definition)} text={text} onText={setText} />
        ) : definition.type === "bool" && fixedBool !== undefined ? (
          <Switch checked={fixedBool} disabled onChange={() => undefined} label={s.values.field(prefKey)} help={boolHelp} />
        ) : (
          <ValueInput
            type={definition.type}
            choices={choices}
            {...(choices.some((c) => c.value === text) ? {} : { choose: s.prefSheet.defaultChoose })}
            label={s.values.field(prefKey)}
            help={boolHelp}
            error={fieldError}
            text={text}
            onText={setText}
            bool={bool}
            onBool={setBool}
          />
        ))}
      {stale && (
        <Banner tone="warning" title={s.values.staleTitle} alert action={<Button size="sm" onClick={onReload}>{s.values.reload}</Button>}>
          {s.values.staleBody}
        </Banner>
      )}
      {error !== undefined && <ErrorText error={error} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" size="sm" busy={busy}>
          {s.common.save}
        </Button>
        <Button size="sm" onClick={onClose}>
          {s.common.cancel}
        </Button>
        {resettable && (
          <ConfirmDialog
            trigger={<Button size="sm">{s.values.reset}</Button>}
            title={s.values.resetTitle(prefKey)}
            body={s.values.resetBody(defaultSummary(definition.default))}
            confirmLabel={s.values.reset}
            onConfirm={() => send({ unset: [prefKey] }, s.values.resetDone(prefKey))}
          />
        )}
      </div>
    </form>
  );
}
