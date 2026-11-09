import type { Constraints, Element, ShippedPreference } from "./types.js";

/** The largest value, as UTF-8 JSON. */
export const MAX_VALUE_BYTES = 64 * 1024;
/** The longest string, in code points, that a pattern runs on when the definition sets no `maxLength`. */
export const PATTERN_INPUT_CAP = 1024;

const SCALARS = ["int", "double", "string", "bool"];
const patterns = new Map<string, RegExp | null>();

/**
 * Checks a value against a preference of the app's `prefbase.json`. It mirrors the server's value rules
 * (`validateValue` in the server), so the SDK accepts what the server accepts and refuses what it refuses:
 *
 * - the seven types, exactly: an `int` refuses 2.5, strings and booleans. A `double` takes any finite number.
 *   A `bool` refuses 0 and 1. `null` fits only a `nullable` preference.
 * - `enum`, `min`, `max`, `pattern` and `maxLength` on a scalar, or on each item of a list or map of scalars.
 *   `maxItems` on a list or a map.
 * - a list or map element that is a scalar, or an object of named scalar fields (no unknown fields, no missing
 *   required fields, an optional field may be absent but never null).
 * - at most 64 KB of UTF-8 JSON, and a pattern without `maxLength` runs on at most 1024 characters.
 *
 * A `function` preference, and a type this SDK does not know, always fit: the SDK cannot check them, and it passes
 * the value on. The checks that need a database are not here.
 *
 * It returns a short reason, or null when the value fits. The reason never repeats the value.
 */
export function checkValue(pref: ShippedPreference, value: unknown): string | null {
  const json = value === undefined ? undefined : JSON.stringify(value);
  if (json === undefined) return "there is no JSON value";
  if (Buffer.byteLength(json, "utf8") > MAX_VALUE_BYTES) return `the value is larger than ${MAX_VALUE_BYTES} bytes of JSON`;
  if (value === null) return pref.nullable === true ? null : "null is not allowed";

  const c = pref.constraints;
  switch (pref.type) {
    case "int":
    case "double":
    case "string":
    case "bool":
      return checkScalar(pref.type, value, c, "");
    case "list": {
      if (!Array.isArray(value)) return "the value is not a list";
      if (c?.maxItems !== undefined && value.length > c.maxItems) return "the list has too many items";
      for (const [i, item] of value.entries()) {
        const problem = checkItem(pref.element, item, c, `item ${i}: `);
        if (problem !== null) return problem;
      }
      return null;
    }
    case "map": {
      if (!isPlainObject(value)) return "the value is not a map";
      const entries = Object.entries(value);
      if (c?.maxItems !== undefined && entries.length > c.maxItems) return "the map has too many entries";
      // The reason names no map key, because a key is data of the user and a reason goes to a log.
      for (const [, item] of entries) {
        const problem = checkItem(pref.element, item, c, "map entry: ");
        if (problem !== null) return problem;
      }
      return null;
    }
    default:
      return null;
  }
}

function checkItem(el: Element | undefined, item: unknown, c: Constraints | undefined, where: string): string | null {
  // An element the SDK cannot read is not checked, as a type it does not know.
  if (el === undefined) return null;
  if (SCALARS.includes(el.type)) return checkScalar(el.type, item, c, where);
  if (el.type !== "object") return null;
  if (!isPlainObject(item)) return `${where}the item is not an object`;
  const fields = el.fields ?? {};
  for (const name of Object.keys(item)) {
    if (!Object.hasOwn(fields, name)) return `${where}the object has a field that the definition does not list`;
  }
  for (const [name, field] of Object.entries(fields)) {
    const place = `${where}field ${JSON.stringify(name)}: `;
    if (!Object.hasOwn(item, name)) {
      if (field.required === true) return `${place}a required field is missing`;
      continue;
    }
    const problem = checkScalar(field.type, item[name], undefined, place);
    if (problem !== null) return problem;
  }
  return null;
}

function checkScalar(type: string, v: unknown, c: Constraints | undefined, where: string): string | null {
  if (!scalarFits(type, v)) return `${where}the value is not ${type === "int" ? "an int" : `a ${type}`}`;
  if (c === undefined) return null;
  if (c.enum !== undefined && !c.enum.includes(v as string | number)) return `${where}the value is not one of the allowed values`;
  if (typeof v === "number" && ((c.min !== undefined && v < c.min) || (c.max !== undefined && v > c.max))) {
    return `${where}the value is out of range`;
  }
  if (typeof v === "string") {
    const length = [...v].length;
    if (c.maxLength !== undefined && length > c.maxLength) return `${where}the string is too long`;
    if (c.pattern !== undefined) {
      if (c.maxLength === undefined && length > PATTERN_INPUT_CAP) return `${where}the string is too long for a pattern check`;
      const re = compile(c.pattern);
      if (re !== null && !re.test(v)) return `${where}the string does not match the pattern`;
    }
  }
  return null;
}

function scalarFits(type: string, v: unknown): boolean {
  switch (type) {
    case "int":
      return Number.isSafeInteger(v);
    case "double":
      return typeof v === "number" && Number.isFinite(v);
    case "string":
      return typeof v === "string";
    case "bool":
      return typeof v === "boolean";
    default:
      // A scalar type the SDK does not know: it cannot say the value is wrong.
      return true;
  }
}

/** Compiles a pattern once. A pattern that does not compile checks nothing: the server refuses to publish one. */
function compile(pattern: string): RegExp | null {
  let re = patterns.get(pattern);
  if (re === undefined) {
    try {
      re = new RegExp(pattern, "u");
    } catch {
      re = null;
    }
    patterns.set(pattern, re);
  }
  return re;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
