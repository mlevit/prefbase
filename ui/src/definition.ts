import {
  sentence,
  type ApiError,
  type Constraints,
  type ElementDescriptor,
  type FieldChange,
  type OptionItem,
  type OptionScalar,
  type OptionValue,
  type PreferenceDefinition,
  type PreferenceFunctions,
  type PreferenceType,
  type RevisionPatch,
  type ScalarType,
} from "./api.js";
import { s } from "./strings.js";

/**
 * The new-preference form, as text the user typed, and the definition it becomes. The server checks the whole
 * definition. This file only turns the text into JSON values, so a typo in a number is caught before the request.
 */

export interface FieldRow {
  id: number;
  name: string;
  type: ScalarType;
  required: boolean;
}

/**
 * One fallback option of an options function, as typed: its value, and a label (empty for none). The value is text for
 * a scalar or a map key, JSON for an object, and `true` or `false` for a bool (`OptionKind`).
 */
export interface OptionRow {
  id: number;
  value: string;
  label: string;
}

/**
 * What one option of the form's type is, as the fallback rows edit it. It follows the server's `optionSlot`
 * (the upstream design notes, "What an option is"):
 * - `text`: an int, double or string, or an item of a list of one. Typed as text.
 * - `bool`: a bool, or an item of a list of bools. Two toggles, True and False.
 * - `key`: a key of a map. Typed as text.
 * - `object`: a whole item of a list of objects. Typed as JSON.
 */
export type OptionKind = "text" | "bool" | "key" | "object";

export function optionKind(form: Pick<PreferenceForm, "type" | "element">): OptionKind {
  if (form.type === "map") return "key";
  const t = form.type === "list" ? form.element : form.type;
  return t === "bool" ? "bool" : t === "object" ? "object" : "text";
}

export interface PreferenceForm {
  segment: string;
  key: string;
  type: PreferenceType;
  element: ScalarType | "object";
  fields: FieldRow[];
  min: string;
  max: string;
  /** One allowed value per line. */
  enumText: string;
  pattern: string;
  maxLength: string;
  maxItems: string;
  nullable: boolean;
  nullDefault: boolean;
  /** The default for int, double and string, or JSON for list and map. */
  defaultText: string;
  defaultBool: boolean;
  description: string;
  /** The options function: on or off, its code, its TTL in seconds as typed (empty: the server's default), its fallback. */
  optionsOn: boolean;
  optionsSource: string;
  optionsTtl: string;
  fallback: OptionRow[];
  /** The default function: on or off, its code and its TTL. Its fallback is the default value above. */
  defaultFnOn: boolean;
  defaultSource: string;
  defaultTtl: string;
}

export type FormField =
  | "segment"
  | "key"
  | "type"
  | "element"
  | "fields"
  | "min"
  | "max"
  | "enum"
  | "pattern"
  | "maxLength"
  | "maxItems"
  | "default"
  | "description"
  | "optionsSource"
  | "optionsTtl"
  | "fallback"
  | "defaultSource"
  | "defaultTtl";

export type FieldErrors = Partial<Record<FormField, string>>;

const emptyOption = (): OptionRow[] => [{ id: 1, value: "", label: "" }];

export function emptyForm(segment: string): PreferenceForm {
  return {
    segment,
    key: "",
    type: "string",
    element: "string",
    fields: [{ id: 1, name: "", type: "string", required: true }],
    min: "",
    max: "",
    enumText: "",
    pattern: "",
    maxLength: "",
    maxItems: "",
    nullable: false,
    nullDefault: false,
    defaultText: "",
    defaultBool: false,
    description: "",
    optionsOn: false,
    optionsSource: "",
    optionsTtl: "",
    fallback: emptyOption(),
    defaultFnOn: false,
    defaultSource: "",
    defaultTtl: "",
  };
}

/** Each fallback item as `{ value, label? }`: the server writes them so, and a bare value means the same. A bare item is a scalar. */
export function optionItems(list: readonly (OptionScalar | OptionItem)[]): OptionItem[] {
  return list.map((i) => (typeof i === "object" ? { value: i.value, ...(i.label !== undefined ? { label: i.label } : {}) } : { value: i }));
}

/** One option's value as the text of its fallback row: a string as it is, anything else as JSON. */
function rowText(value: OptionValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Options as fallback rows, one per item. No items give one empty row, so the list always has a row to type in. */
export function optionRows(items: readonly OptionItem[]): OptionRow[] {
  return items.length === 0 ? emptyOption() : items.map((i, n) => ({ id: n + 1, value: rowText(i.value), label: i.label ?? "" }));
}

/** True when a row's text stands for this option. An object row compares its JSON by canonical JSON, as the server does. */
function rowIs(kind: OptionKind, text: string, value: OptionValue): boolean {
  if (kind !== "object") return text === rowText(value);
  try {
    return canonical(JSON.parse(text)) === canonical(value);
  } catch {
    return false;
  }
}

/** True when no fallback row holds a value or a label. */
export function fallbackEmpty(rows: readonly OptionRow[]): boolean {
  return rows.every((r) => r.value.trim() === "" && r.label.trim() === "");
}

/** The fallback values as typed, blank rows left out. */
function fallbackValues(rows: readonly OptionRow[]): string[] {
  return rows.map((r) => r.value.trim()).filter((v) => v !== "");
}

/** True when the rows hold exactly these options, with the same labels, in the same order. */
export function sameOptions(kind: OptionKind, rows: readonly OptionRow[], items: readonly OptionItem[]): boolean {
  const typed = rows.filter((r) => r.value.trim() !== "" || r.label.trim() !== "");
  return (
    typed.length === items.length &&
    typed.every((r, i) => {
      const item = items[i];
      return item !== undefined && rowIs(kind, r.value, item.value) && r.label === (item.label ?? "");
    })
  );
}

/**
 * Switches the allowed values between the fixed choice and an options function. Where the fixed choice is a list
 * (`fixedIsEnum`), each way starts from the other's values: the fixed list becomes the fallback, and the fallback values
 * become the fixed list (their labels are lost). A fallback that already holds the fixed values keeps its labels.
 * Elsewhere the fixed choice has no list, so nothing moves: a map's enum constrains its values, not its keys. A bool
 * starts with True and False both on, so the default is on offer. Switched on with no code, the function starts from
 * a template.
 */
export function switchOptionsMode(f: PreferenceForm, on: boolean): PreferenceForm {
  if (on === f.optionsOn) return f;
  const listed = fixedIsEnum(f);
  if (!on) {
    const values = listed ? fallbackValues(f.fallback) : [];
    return { ...f, optionsOn: false, enumText: values.length > 0 ? values.join("\n") : f.enumText };
  }
  const kind = optionKind(f);
  const optionsSource = f.optionsSource === "" ? s.functions.template.options(kind) : f.optionsSource;
  if (kind === "bool") return { ...f, optionsOn: true, optionsSource, fallback: fallbackEmpty(f.fallback) ? optionRows([{ value: true }, { value: false }]) : f.fallback };
  const lines = listed ? enumLines(f.enumText) : [];
  const keep = lines.length === 0 || canonical(lines) === canonical(fallbackValues(f.fallback));
  return { ...f, optionsOn: true, optionsSource, fallback: keep ? f.fallback : optionRows(lines.map((value) => ({ value }))) };
}

/**
 * The form with a new type or element. The fallback rows start empty when what an option is changes between text, a
 * bool and an object (`OptionKind`): text rows are not JSON, and the toggles of a bool show no text row. A bool's
 * toggles then start on, as `switchOptionsMode` starts them. Text and map keys are both text, so those rows stay.
 */
export function retype(f: PreferenceForm, patch: Partial<Pick<PreferenceForm, "type" | "element" | "defaultText" | "defaultBool">>): PreferenceForm {
  const next = { ...f, ...patch };
  const editor = (k: OptionKind) => (k === "key" ? "text" : k);
  if (editor(optionKind(f)) === editor(optionKind(next))) return next;
  return { ...next, fallback: optionKind(next) === "bool" && next.optionsOn ? optionRows([{ value: true }, { value: false }]) : emptyOption() };
}

/** Switches the default between a fixed value and a default function. The fixed value stays: it is the function's fallback. */
export function switchDefaultMode(f: PreferenceForm, on: boolean): PreferenceForm {
  if (on === f.defaultFnOn) return f;
  return { ...f, defaultFnOn: on, defaultSource: on && f.defaultSource === "" ? s.functions.template.default : f.defaultSource };
}

/** The form for a definition that exists, for the Edit sheet: the inverse of `buildDefinition`. */
export function formFromDefinition(def: PreferenceDefinition, segment: string, key: string): PreferenceForm {
  const c = def.constraints ?? {};
  const num = (v: number | undefined) => (v === undefined ? "" : String(v));
  const nullable = def.nullable === true;
  const nullDefault = nullable && def.default === null;
  const el = def.element;
  const options = def.functions?.options;
  const fn = def.functions?.default;
  return {
    segment,
    key,
    type: def.type,
    element: el === undefined ? "string" : el.type,
    fields:
      el?.type === "object"
        ? Object.entries(el.fields).map(([name, f], i) => ({ id: i + 1, name, type: f.type, required: f.required === true }))
        : [{ id: 1, name: "", type: "string", required: true }],
    min: num(c.min),
    max: num(c.max),
    enumText: (c.enum ?? []).map(String).join("\n"),
    pattern: c.pattern ?? "",
    maxLength: num(c.maxLength),
    maxItems: num(c.maxItems),
    nullable,
    nullDefault,
    defaultText: editText(def.type, def.default),
    defaultBool: def.default === true,
    description: def.description ?? "",
    optionsOn: options !== undefined,
    optionsSource: options?.source ?? "",
    optionsTtl: num(options?.ttlSeconds),
    fallback: optionRows(optionItems(options?.fallback ?? [])),
    defaultFnOn: fn !== undefined,
    defaultSource: fn?.source ?? "",
    defaultTtl: num(fn?.ttlSeconds),
  };
}

/**
 * Function source with the blank lines at its ends removed: the whitespace-only lines before the first line of code, and
 * all whitespace after the last. The first line keeps its indent, and the lines between stay as they are. The server's
 * `trimSource` does the same, and stores source so (`server/test/fixtures/trim-source.json` tests both).
 */
export function trimSource(source: string): string {
  return source.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
}

/** The server's rule for a key (`validateKey`): 1 to 64 characters, lowercase letters, digits, '.', '_' or '-', starting with a letter. */
const KEY = /^[a-z][a-z0-9._-]{0,63}$/;

/** What to fix in a typed preference key, or undefined when it is valid. A test run of the New sheet needs one. */
export function keyError(key: string): string | undefined {
  if (key.trim() === "") return s.prefSheet.invalid.noKey;
  return KEY.test(key.trim()) ? undefined : s.prefSheet.invalid.key;
}

/** A function as two definitions compare it: with its source trimmed, as the server compares it. */
function comparableFunction<T extends { source: string }>(spec: T | undefined): T | null {
  return spec === undefined ? null : { ...spec, source: trimSource(spec.source) };
}

/** JSON with sorted object keys, so two equal values give the same text. */
export function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * The revision patch from the current definition to the edited one: only the fields that changed. `null` removes the
 * element, the rules or the description. An empty patch means nothing changed.
 */
export function patchOf(current: PreferenceDefinition, next: PreferenceDefinition): RevisionPatch {
  const patch: RevisionPatch = {};
  if (current.type !== next.type) patch.type = next.type;
  if (canonical(current.element ?? null) !== canonical(next.element ?? null)) patch.element = next.element ?? null;
  if ((current.nullable === true) !== (next.nullable === true)) patch.nullable = next.nullable === true;
  if (canonical(current.default) !== canonical(next.default)) patch.default = next.default;
  if (canonical(current.constraints ?? {}) !== canonical(next.constraints ?? {})) patch.constraints = next.constraints ?? null;
  if ((current.description ?? "") !== (next.description ?? "")) patch.description = next.description ?? null;
  // The patch replaces both functions, so it carries both or null. Blank lines at the ends of the source are no change.
  const fns = (d: PreferenceDefinition) =>
    d.functions === undefined ? null : { options: comparableFunction(d.functions.options), default: comparableFunction(d.functions.default) };
  if (canonical(fns(current)) !== canonical(fns(next))) patch.functions = next.functions ?? null;
  return patch;
}

const CONSTRAINT_NAMES = ["enum", "min", "max", "pattern", "maxLength", "maxItems"] as const;

/** The changed fields between two definitions, in the server's order and names (its `diffFields`). */
export function diffDefinitions(a: PreferenceDefinition, b: PreferenceDefinition): FieldChange[] {
  const out: FieldChange[] = [];
  const compare = (field: string, before: unknown, after: unknown) => {
    if (canonical(before ?? null) === canonical(after ?? null) && (before === undefined) === (after === undefined)) return;
    const change: FieldChange = { field };
    if (before !== undefined) change.before = before;
    if (after !== undefined) change.after = after;
    out.push(change);
  };
  compare("type", a.type, b.type);
  compare("element", a.element, b.element);
  compare("nullable", a.nullable === true, b.nullable === true);
  compare("default", a.default, b.default);
  for (const name of CONSTRAINT_NAMES) compare(`constraints.${name}`, a.constraints?.[name], b.constraints?.[name]);
  compare("description", a.description, b.description);
  // As the server's diffFields: a function is compared with its source trimmed, and the entry shows the sides as stored.
  for (const kind of ["options", "default"] as const) {
    const before = a.functions?.[kind];
    const after = b.functions?.[kind];
    if (canonical(comparableFunction(before)) !== canonical(comparableFunction(after))) compare(`functions.${kind}`, before, after);
  }
  return out;
}

/** A date from `<input type="date">` as the last millisecond of that day, local time, so "today" is still in the future. */
export function endOfDay(date: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (m === null) return undefined;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
}

/** Today as `YYYY-MM-DD`, local time: the earliest date a date input offers. */
export function todayInput(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function isCollection(type: PreferenceType): type is "list" | "map" {
  return type === "list" || type === "map";
}

/** The scalar type that the value rules (enum, min, max, pattern, maxLength) check, or null for bool and objects. */
export function ruleTarget(form: Pick<PreferenceForm, "type" | "element">): "int" | "double" | "string" | null {
  const t = isCollection(form.type) ? form.element : form.type;
  return t === "int" || t === "double" || t === "string" ? t : null;
}

/**
 * True when the fixed choice of the allowed values is a list (enum): a scalar other than bool, and a list of one. A
 * bool, a list of bools or objects, and a map's keys have no fixed list, so there the fixed choice means no limit.
 */
export function fixedIsEnum(form: Pick<PreferenceForm, "type" | "element">): boolean {
  return form.type !== "map" && ruleTarget(form) !== null;
}

/**
 * True when the form builds the allowed values (enum): the rules check a scalar (`ruleTarget`), and no options function
 * replaces the list. A map's enum constrains its values and its options its keys, so a map keeps both.
 */
export function enumApplies(form: Pick<PreferenceForm, "type" | "element" | "optionsOn">): boolean {
  return ruleTarget(form) !== null && (form.type === "map" || !form.optionsOn);
}

/** True when a definition holds function source. Publishing, restoring or changing it then needs a signed-in admin. */
export function holdsFunction(def: PreferenceDefinition | undefined | null): boolean {
  return def?.functions?.options !== undefined || def?.functions?.default !== undefined;
}

/** An object typed as JSON, or what to fix. The server checks its fields. */
export function parseObject(text: string): { value: Record<string, unknown> } | { error: string } {
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return { value: value as Record<string, unknown> };
  } catch {
    // Not JSON: the same answer as JSON that is not an object.
  }
  return { error: s.prefSheet.invalid.object };
}

/**
 * One fallback row's value in the type of an option (`OptionKind`), or what to fix. A bool row comes from a toggle, so
 * it is always `true` or `false`. A string may be empty. A key may not: the server's map keys are 1 to 256 characters.
 */
function parseOption(form: Pick<PreferenceForm, "type" | "element">, text: string): { value: OptionValue } | { error: string } {
  const kind = optionKind(form);
  if (kind === "bool") return { value: text === "true" };
  if (kind === "object") return parseObject(text);
  if (kind === "key") return text.trim() === "" ? { error: s.functions.invalid.optionValue } : { value: text };
  const type = (form.type === "list" ? form.element : form.type) as Exclude<ScalarType, "bool">;
  if (type === "string") return { value: text };
  if (text.trim() === "") return { error: s.functions.invalid.optionValue };
  const n = parseNumber(text, type === "int");
  return typeof n === "string" ? { error: n } : { value: n };
}

/** A TTL as typed: empty for the server's default, else a whole number. The server checks the range. */
function parseTtl(text: string): number | undefined | string {
  if (text.trim() === "") return undefined;
  return parseCount(text);
}

/**
 * What the form is built for. `edit` saves it, in the New sheet too: an options function then needs at least one
 * fallback option, and the error says how to get one. A test run of the default function builds it as `edit`, because
 * its result is checked against the options on offer. `test` goes with a test run of the options function, which is
 * how the fallback gets filled, so an empty fallback is no error there.
 */
export type BuildUse = "edit" | "test";

/** The form's functions, or what to fix at each field. Both apply to every type. */
function buildFunctions(form: PreferenceForm, errors: FieldErrors, use: BuildUse): PreferenceFunctions | undefined {
  const out: PreferenceFunctions = {};
  if (form.optionsOn) {
    const ttl = parseTtl(form.optionsTtl);
    if (typeof ttl === "string") errors.optionsTtl = ttl;
    const fallback: OptionItem[] = [];
    for (const row of form.fallback) {
      // A row left empty is not an option.
      if (row.value === "" && row.label.trim() === "") continue;
      const parsed = parseOption(form, row.value);
      if ("error" in parsed) errors.fallback = parsed.error;
      else fallback.push(row.label.trim() !== "" ? { value: parsed.value, label: row.label } : { value: parsed.value });
    }
    if (fallback.length > 0 || use !== "test") {
      if (fallback.length === 0 && errors.fallback === undefined) errors.fallback = s.functions.invalid.noFallback;
      out.options = { source: trimSource(form.optionsSource), ...(typeof ttl === "number" ? { ttlSeconds: ttl } : {}), fallback };
    }
    // A test run of the options function with no fallback yet leaves the function out: the server refuses a definition
    // whose fallback does not hold the default, and it checks an options result against the type and the rules only.
  }
  if (form.defaultFnOn) {
    const ttl = parseTtl(form.defaultTtl);
    if (typeof ttl === "string") errors.defaultTtl = ttl;
    out.default = { source: trimSource(form.defaultSource), ...(typeof ttl === "number" ? { ttlSeconds: ttl } : {}) };
  }
  return out.options !== undefined || out.default !== undefined ? out : undefined;
}

/** The allowed values as typed, one per line, blank lines left out. */
export function enumLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

function parseNumber(text: string, whole: boolean): number | string {
  const t = text.trim();
  const n = Number(t);
  if (t === "" || !Number.isFinite(n)) return whole ? s.prefSheet.invalid.wholeNumber : s.prefSheet.invalid.number;
  if (whole && !Number.isInteger(n)) return s.prefSheet.invalid.wholeNumber;
  return n;
}

function parseCount(text: string): number | string {
  const n = parseNumber(text, true);
  return typeof n === "number" && n < 0 ? s.prefSheet.invalid.count : n;
}

/**
 * A value as the text of its control (`ValueInput`): JSON for a list or map, the text of a string, a number as JSON.
 * A bool has no text (its switch holds it). null gives the empty text of the type: `[]`, `{}` or nothing.
 */
export function valueText(type: PreferenceType, value: unknown): string {
  if (value === null) return type === "list" ? "[]" : type === "map" ? "{}" : "";
  if (type === "bool") return "";
  return typeof value === "string" && !isCollection(type) ? value : JSON.stringify(value);
}

/** `valueText` for an editor: a list or map as indented JSON, so it reads and edits well. The stored form stays compact (the value is parsed and sent as JSON). */
export function editText(type: PreferenceType, value: unknown): string {
  return isCollection(type) && value !== null ? JSON.stringify(value, null, 2) : valueText(type, value);
}

/** The text of a value's control as a JSON value, or what to fix. The server checks the value against its rules. */
export function parseValueText(type: PreferenceType, text: string, bool: boolean): { value: unknown } | { error: string } {
  if (type === "bool") return { value: bool };
  if (type === "string") return { value: text };
  if (type === "int" || type === "double") {
    const n = parseNumber(text, type === "int");
    return typeof n === "string" ? { error: n } : { value: n };
  }
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return { error: s.prefSheet.invalid.json };
  }
}

/** One entry of a map in the rows editor of its value: its key, and its value as its control's text, or a switch's state. */
export interface EntryRow {
  id: number;
  key: string;
  text: string;
  bool: boolean;
}

/** The text of one entry's value: JSON for an object, as `valueText` for a scalar. */
export function entryText(element: ElementDescriptor, value: unknown): string {
  return element.type === "object" ? JSON.stringify(value ?? {}, null, 2) : editText(element.type, value);
}

/** A stored map as rows, one per entry, in its order. Anything else gives no rows. */
export function entryRows(element: ElementDescriptor, value: unknown): EntryRow[] {
  const map = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return Object.entries(map).map(([key, v], i) => ({ id: i + 1, key, text: entryText(element, v), bool: v === true }));
}

/**
 * The rows as the map that a save sends, in their order, or what to fix at each row (by its id). The server checks
 * each value against the element and the rules.
 */
export function entriesValue(element: ElementDescriptor, rows: readonly EntryRow[]): { value: Record<string, unknown> } | { errors: Record<number, string> } {
  const value: Record<string, unknown> = {};
  const errors: Record<number, string> = {};
  for (const r of rows) {
    const parsed = element.type === "object" ? parseObject(r.text) : parseValueText(element.type, r.text, r.bool);
    if ("error" in parsed) errors[r.id] = parsed.error;
    else value[r.key] = parsed.value;
  }
  return Object.keys(errors).length > 0 ? { errors } : { value };
}

/** Turns the form into a definition, or names each field that does not parse. `use` is what it is for (`BuildUse`). */
export function buildDefinition(form: PreferenceForm, use: BuildUse = "edit"): { definition?: PreferenceDefinition; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const target = ruleTarget(form);
  const constraints: Constraints = {};

  if (target === "int" || target === "double") {
    for (const name of ["min", "max"] as const) {
      if (form[name].trim() === "") continue;
      const n = parseNumber(form[name], false);
      if (typeof n === "string") errors[name] = n;
      else constraints[name] = n;
    }
  }
  // An options function replaces the allowed values: the server refuses both, except on a map (`enumApplies`).
  if (target !== null && enumApplies(form)) {
    const lines = enumLines(form.enumText);
    if (lines.length > 0) {
      if (target === "string") constraints.enum = lines;
      else {
        const nums = lines.map(Number);
        if (nums.some((n) => !Number.isFinite(n))) errors.enum = s.prefSheet.invalid.enumNumbers;
        else constraints.enum = nums;
      }
    }
  }
  if (target === "string") {
    if (form.pattern !== "") constraints.pattern = form.pattern;
    if (form.maxLength.trim() !== "") {
      const n = parseCount(form.maxLength);
      if (typeof n === "string") errors.maxLength = n;
      else constraints.maxLength = n;
    }
  }
  if (isCollection(form.type) && form.maxItems.trim() !== "") {
    const n = parseCount(form.maxItems);
    if (typeof n === "string") errors.maxItems = n;
    else constraints.maxItems = n;
  }

  let element: ElementDescriptor | undefined;
  if (isCollection(form.type)) {
    if (form.element === "object") {
      const fields: Record<string, { type: ScalarType; required?: boolean }> = {};
      if (form.fields.length === 0) errors.fields = s.prefSheet.invalid.noFields;
      for (const f of form.fields) {
        const name = f.name.trim();
        if (name === "") errors.fields = s.prefSheet.invalid.fieldName;
        else if (Object.hasOwn(fields, name)) errors.fields = s.prefSheet.invalid.fieldTwice(name);
        else fields[name] = f.required ? { type: f.type, required: true } : { type: f.type };
      }
      element = { type: "object", fields };
    } else {
      element = { type: form.element };
    }
  }

  let value: unknown = null;
  if (!(form.nullable && form.nullDefault)) {
    const parsed = parseValueText(form.type, form.defaultText, form.defaultBool);
    if ("error" in parsed) errors.default = parsed.error;
    else value = parsed.value;
  }
  const functions = buildFunctions(form, errors, use);

  if (Object.keys(errors).length > 0) return { errors };
  const definition: PreferenceDefinition = { type: form.type, default: value };
  if (element !== undefined) definition.element = element;
  if (form.nullable) definition.nullable = true;
  if (Object.keys(constraints).length > 0) definition.constraints = constraints;
  if (form.description.trim() !== "") definition.description = form.description.trim();
  if (functions !== undefined) definition.functions = functions;
  return { definition, errors };
}

/**
 * The form field that a server error is about. The code says it for most errors. An `invalid_definition` names the
 * rule in its message, such as "min is greater than max". Anything else is shown above the buttons.
 */
export function fieldOfError(err: ApiError): FormField | "form" {
  switch (err.code) {
    case "invalid_key":
    case "already_exists":
      return "key";
    case "segment_not_found":
      return "segment";
    case "invalid_default":
      return "default";
    case "invalid_pattern":
      return "pattern";
    case "function_not_available":
      return "type";
    case "invalid_definition": {
      const m = err.message;
      // The functions first: "functions.default.source" names the default function, not the default value. The
      // message starts with a capital once it is a sentence ("Functions.options...").
      if (/\bfallback\b/i.test(m)) return "fallback";
      if (/functions\.options\.ttlSeconds/i.test(m)) return "optionsTtl";
      if (/functions\.default\.ttlSeconds/i.test(m)) return "defaultTtl";
      if (/functions\.options|options function/i.test(m)) return "optionsSource";
      if (/functions\.default|default function/i.test(m)) return "defaultSource";
      if (/\benum\b/i.test(m)) return "enum";
      if (/\bmaxLength\b/i.test(m)) return "maxLength";
      if (/\bmaxItems\b/i.test(m)) return "maxItems";
      if (/\bmin\b/i.test(m)) return "min";
      if (/\bmax\b/i.test(m)) return "max";
      if (/\bpattern\b/i.test(m)) return "pattern";
      if (/\bfields?\b/i.test(m)) return "fields";
      if (/\belement\b/i.test(m)) return "element";
      if (/\bdefault\b/i.test(m)) return "default";
      if (/\bdescription\b/i.test(m)) return "description";
      return "form";
    }
    default:
      return "form";
  }
}

/** The text shown at a field for a server error: its message, what fits, and its hint. */
export function errorLines(err: ApiError): string {
  // "The default does not fit the definition (out_of_range): <key>: the value is out of range." The field already
  // says it is the default, so keep the problem only.
  const inner = err.code === "invalid_default" ? /\([a-z_]+\): (?:[a-z][a-z0-9._-]*: )?(.+)$/.exec(err.message)?.[1] : undefined;
  const parts = [inner !== undefined ? sentence(inner) : err.message];
  if (err.expected !== undefined && err.code !== "invalid_key") parts.push(`${s.prefSheet.expected}: ${err.expected}.`);
  if (err.hint !== undefined && err.hint !== "") parts.push(err.hint);
  if (err.status > 0 && err.status < 500) parts.push(s.errors.code(err.code));
  return parts.join(" ");
}
