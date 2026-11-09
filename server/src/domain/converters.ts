import { CONVERTER_KINDS, convertersFor, type ConverterKind } from "./classify.js";
import { canonicalJson } from "./etag.js";
import { PrefbaseError } from "./errors.js";
import type { JsonValue, PreferenceDefinition } from "./types.js";
import { MAX_VALUE_BYTES, validateValue } from "./validate.js";

/** What happens to a value that a converter cannot make fit the new definition. */
export const ON_FAIL = ["default", "drop", "abort"] as const;
export type OnFail = (typeof ON_FAIL)[number];

/**
 * A converter: declarative data, never code. It turns a stored value of the old definition into one of the new.
 * the upstream design notes, "Converters", describes each kind.
 */
export interface Converter {
  kind: ConverterKind;
  /** Default `default`. */
  onFail?: OnFail;
  /** `map` only: the old value as text (a string as it is, a number or bool as JSON) to the new value. */
  table?: Record<string, JsonValue>;
}

/**
 * What a converter did to one stored value:
 * - `converted`: the value changed and fits. `unchanged`: it fit as it was.
 * - `defaulted`: it could not fit (onFail `default`), so the override goes and the reader gets the new default.
 * - `dropped`: onFail `drop` removed the failing items of a list or map, or the whole override of a scalar.
 * - `failed`: it could not fit and onFail is `abort`, so the real run refuses.
 */
export type Outcome = "converted" | "unchanged" | "defaulted" | "dropped" | "failed";

export interface Conversion {
  outcome: Outcome;
  /** The value to store. Absent: the override goes, and the reader follows the default. */
  value?: JsonValue;
}

const FIELDS = ["kind", "onFail", "table"];
const FAILED = Symbol("failed");
type Candidate = JsonValue | typeof FAILED;

/** The converter kinds that fit a change: those `convertersFor` names, or `default` alone when nothing migrates. */
export function fittingConverters(from: PreferenceDefinition, to: PreferenceDefinition): ConverterKind[] {
  const kinds = convertersFor(from, to);
  return kinds.length > 0 ? kinds : ["default"];
}

/**
 * Checks a converter against the change it serves and returns it with `onFail` filled in. Fails with
 * `invalid_converter` (422): a shape that is not a converter, an unknown kind, a kind that does not fit the change, or
 * a `map` without its table. The hint names the kinds that fit.
 */
export function parseConverter(raw: unknown, from: PreferenceDefinition, to: PreferenceDefinition, key: string): Converter {
  const fits = fittingConverters(from, to);
  const bad = (message: string) =>
    new PrefbaseError({
      code: "invalid_converter",
      status: 422,
      message: `${key}: ${message}`,
      hint: `use { "kind": "${fits[0] ?? "default"}", "onFail": "default" }. These kinds fit this change: ${fits.join(", ")}`,
      key,
      expected: `a converter of kind ${fits.join(", ")}`,
    });
  if (raw === undefined || raw === null) throw bad("the migration needs a converter, and none was given");
  if (!isPlainObject(raw)) throw bad("a converter is an object such as { kind, onFail }");
  const extra = Object.keys(raw).find((k) => !FIELDS.includes(k));
  if (extra !== undefined) throw bad(`unknown converter field "${extra}"`);
  const { kind, onFail, table } = raw as { kind?: unknown; onFail?: unknown; table?: unknown };
  if (!(CONVERTER_KINDS as readonly unknown[]).includes(kind)) throw bad(`unknown converter kind ${JSON.stringify(kind ?? null)}`);
  if (onFail !== undefined && !(ON_FAIL as readonly unknown[]).includes(onFail)) throw bad("onFail is default, drop or abort");
  const k = kind as ConverterKind;
  if (!fits.includes(k)) throw bad(`the converter kind ${k} does not fit this change`);
  const out: Converter = { kind: k, onFail: (onFail as OnFail | undefined) ?? "default" };
  if (k === "map") {
    if (!isPlainObject(table) || Object.keys(table).length === 0) throw bad('a map converter needs a table of old value to new value, such as { "sepia": "light" }');
    if (Buffer.byteLength(JSON.stringify(table), "utf8") > MAX_VALUE_BYTES) throw bad(`the table is larger than ${MAX_VALUE_BYTES} bytes of JSON`);
    out.table = table;
  } else if (table !== undefined) {
    throw bad("only a map converter has a table");
  }
  return out;
}

/**
 * Converts one stored value (its JSON text) to the definition `to`, then checks the result against `to`. A value that
 * does not fit goes to `onFail`. A stored text that is not valid JSON never fits. Pure: it reads no database.
 */
export function convertValue(c: Converter, stored: string, to: PreferenceDefinition): Conversion {
  let old: JsonValue;
  try {
    old = JSON.parse(stored) as JsonValue;
  } catch {
    return onFail(c, undefined, to);
  }
  const next = transform(c, old, to);
  if (next !== FAILED && validateValue(to, next) === null) {
    return canonicalJson(next) === canonicalJson(old) ? { outcome: "unchanged", value: old } : { outcome: "converted", value: next };
  }
  return onFail(c, next === FAILED ? old : next, to);
}

function onFail(c: Converter, value: JsonValue | undefined, to: PreferenceDefinition): Conversion {
  switch (c.onFail ?? "default") {
    case "default":
      return { outcome: "defaulted" };
    case "abort":
      return { outcome: "failed" };
    case "drop": {
      const kept = value === undefined ? undefined : keepFitting(value, to);
      return kept === undefined ? { outcome: "dropped" } : { outcome: "dropped", value: kept };
    }
  }
}

/** The items of a list or map that fit `to` one by one, when the rest fits as a whole. Else undefined. */
function keepFitting(value: JsonValue, to: PreferenceDefinition): JsonValue | undefined {
  let kept: JsonValue | undefined;
  if (to.type === "list" && Array.isArray(value)) kept = value.filter((item) => validateValue(to, [item]) === null);
  else if (to.type === "map" && isPlainObject(value)) kept = Object.fromEntries(Object.entries(value).filter(([k, item]) => validateValue(to, { [k]: item }) === null));
  return kept !== undefined && validateValue(to, kept) === null ? kept : undefined;
}

/** The converter's change to one value, before the check. FAILED: the kind cannot apply (`first` of an empty list, a string that does not parse). */
function transform(c: Converter, v: JsonValue, to: PreferenceDefinition): Candidate {
  switch (c.kind) {
    case "default":
      return v;
    case "parse":
      return typeof v === "string" ? parseScalar(v, to.type) : v;
    case "format":
      if (v === null || typeof v === "string") return v;
      return typeof v === "object" ? JSON.stringify(v) : String(v);
    case "wrap":
      return v === null || Array.isArray(v) ? v : [v];
    case "first":
      if (!Array.isArray(v)) return v;
      return v.length > 0 ? (v[0] ?? null) : FAILED;
    case "map": {
      const table = c.table ?? {};
      return eachItem(v, to, (s) => {
        if (typeof s !== "string" && typeof s !== "number" && typeof s !== "boolean") return s;
        const text = typeof s === "string" ? s : String(s);
        return Object.hasOwn(table, text) ? (table[text] ?? null) : s;
      });
    }
    case "clamp": {
      const { min, max } = to.constraints ?? {};
      return eachItem(v, to, (s) => (typeof s === "number" ? Math.min(Math.max(s, min ?? s), max ?? s) : s));
    }
    case "truncate": {
      const { maxLength, maxItems } = to.constraints ?? {};
      const cut = (s: JsonValue): JsonValue => (typeof s === "string" && maxLength !== undefined ? [...s].slice(0, maxLength).join("") : s);
      if (to.type === "list" && Array.isArray(v)) return (maxItems === undefined ? v : v.slice(0, maxItems)).map(cut);
      if (to.type === "map" && isPlainObject(v)) {
        const entries = Object.entries(v);
        return Object.fromEntries((maxItems === undefined ? entries : entries.slice(0, maxItems)).map(([k, item]) => [k, cut(item)]));
      }
      return cut(v);
    }
  }
}

/** Applies `f` to each item of a list or each value of a map when `to` is one, else to the value itself. */
function eachItem(v: JsonValue, to: PreferenceDefinition, f: (s: JsonValue) => JsonValue): JsonValue {
  if (to.type === "list" && Array.isArray(v)) return v.map(f);
  if (to.type === "map" && isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, f(item)]));
  return f(v);
}

/** A string as an int, a double or a bool. Anything that is not exactly one is FAILED. */
function parseScalar(s: string, type: PreferenceDefinition["type"]): Candidate {
  const t = s.trim();
  if (type === "int") {
    if (!/^[+-]?\d+$/.test(t)) return FAILED;
    const n = Number(t);
    return Number.isSafeInteger(n) ? n : FAILED;
  }
  if (type === "double") {
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return FAILED;
    const n = Number(t);
    return Number.isFinite(n) ? n : FAILED;
  }
  if (type === "bool") {
    const lower = t.toLowerCase();
    return lower === "true" ? true : lower === "false" ? false : FAILED;
  }
  return s;
}

function isPlainObject(v: unknown): v is Record<string, JsonValue> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
