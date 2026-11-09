import { PrefbaseError, type ErrorCode } from "./errors.js";
import { checkFunctions } from "./functions.js";
import {
  PREFERENCE_TYPES,
  SCALAR_TYPES,
  type Constraints,
  type ElementDescriptor,
  type ObjectField,
  type PreferenceDefinition,
  type ScalarType,
} from "./types.js";

/** The largest value, as UTF-8 JSON. The default counts too. */
export const MAX_VALUE_BYTES = 64 * 1024;
/** The longest `pattern`. A short pattern limits how slow a match can get. */
export const MAX_PATTERN_LENGTH = 256;
/**
 * The longest string, in code points, that a `pattern` runs on when the definition sets no `maxLength`.
 * A definition can raise it by setting `maxLength`, up to the value cap, and so chooses the risk of a slow match.
 */
export const PATTERN_INPUT_CAP = 1024;

const KEY = /^[a-z][a-z0-9._-]{0,63}$/;
const KEY_RULE = "1 to 64 characters: lowercase letters, digits, '.', '_' or '-', starting with a letter";
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DEFINITION_FIELDS = ["type", "element", "nullable", "default", "constraints", "description", "functions"];
const CONSTRAINT_FIELDS = ["enum", "min", "max", "pattern", "maxLength", "maxItems"];

/** Checks a project, segment or preference key. Returns the error, or null when the key is valid. */
export function validateKey(key: unknown, what: "project" | "segment" | "preference"): PrefbaseError | null {
  if (typeof key === "string" && KEY.test(key)) return null;
  return new PrefbaseError({
    code: "invalid_key",
    status: 422,
    message: `the ${what} key is not valid`,
    hint: `use ${KEY_RULE}`,
    expected: KEY_RULE,
  });
}

/**
 * Checks a preference definition: its type, element descriptor, constraints, default and functions.
 * Returns the first problem, or null when the definition is valid. The reserved type `function` is refused.
 */
export function validateDefinition(def: PreferenceDefinition, key?: string): PrefbaseError | null {
  const bad = (message: string, hint: string, expected?: string) =>
    new PrefbaseError({ code: "invalid_definition", status: 422, message: `${at(key)}: ${message}`, hint, key, expected });

  if (!isPlainObject(def)) return bad("a definition is an object", "send an object such as { type, default }");
  const extra = Object.keys(def).find((k) => !DEFINITION_FIELDS.includes(k));
  if (extra !== undefined) return bad(`unknown definition field "${extra}"`, `use only: ${DEFINITION_FIELDS.join(", ")}`);

  if (def.type === "function") {
    return new PrefbaseError({
      code: "function_not_available",
      status: 422,
      message: `${at(key)}: the function type is reserved and cannot be defined`,
      hint: "use int, double, string, bool, list or map, and give it an options function or a default function (functions.options, functions.default)",
      key,
    });
  }
  if (!(PREFERENCE_TYPES as readonly unknown[]).includes(def.type)) {
    return bad("unknown type", "use int, double, string, bool, list or map", "int, double, string, bool, list or map");
  }
  if (def.nullable !== undefined && typeof def.nullable !== "boolean") return bad("nullable is true or false", "set nullable to true or false");
  if (def.description !== undefined && typeof def.description !== "string") return bad("description is a string", "set description to a string");

  if (def.type === "list" || def.type === "map") {
    if (def.element === undefined) {
      return bad(`a ${def.type} needs an element descriptor`, 'add element, such as { "type": "string" } or { "type": "object", "fields": {...} }');
    }
    const problem = elementProblem(def.element);
    if (problem !== null) return bad(problem, 'use { "type": <int|double|string|bool> } or { "type": "object", "fields": { <name>: { "type": <scalar>, "required": true } } }');
  } else if (def.element !== undefined) {
    return bad(`a ${def.type} has no element descriptor`, "remove element: only list and map have one");
  }

  const constraintError = checkConstraints(def, key);
  if (constraintError !== null) return constraintError;

  if (!("default" in def) || def.default === undefined) return bad("a preference needs a default", "add default: the value a user sees until they change it");
  const defaultError = validateValue(def, def.default, key);
  if (defaultError !== null) {
    return new PrefbaseError({
      code: "invalid_default",
      status: 422,
      message: `the default does not fit the definition (${defaultError.code}): ${defaultError.message}`,
      hint: "change the default, or the type and rules, so that the default fits",
      key,
      expected: defaultError.expected,
    });
  }
  return checkFunctions(def, key);
}

/**
 * Checks a value against a definition: the exact type, the constraints and the size cap.
 * Returns the first problem, or null when the value fits. It never throws for a JSON value.
 * The error message names the key and where the problem is, never the value itself.
 */
export function validateValue(def: PreferenceDefinition, value: unknown, key?: string): PrefbaseError | null {
  const json = value === undefined ? undefined : JSON.stringify(value);
  if (json === undefined) return valueError("invalid_type", key, "", "there is no JSON value", describeDefinition(def));
  if (Buffer.byteLength(json, "utf8") > MAX_VALUE_BYTES) {
    return valueError("too_large", key, "", `the value is larger than ${MAX_VALUE_BYTES} bytes of JSON`, `at most ${MAX_VALUE_BYTES} bytes of JSON`);
  }
  if (value === null) {
    return def.nullable === true ? null : valueError("invalid_type", key, "", "null is not allowed", describeDefinition(def));
  }

  const c = def.constraints;
  switch (def.type) {
    case "int":
    case "double":
    case "string":
    case "bool":
      return checkScalar(def.type, value, c, key, "");
    case "list": {
      if (!Array.isArray(value)) return valueError("invalid_type", key, "", "the value is not a list", describeDefinition(def));
      if (c?.maxItems !== undefined && value.length > c.maxItems) {
        return valueError("too_many_items", key, "", "the list has too many items", `at most ${c.maxItems} items`);
      }
      for (const [i, item] of value.entries()) {
        const err = checkItem(def.element, item, c, key, `item ${i}`);
        if (err !== null) return err;
      }
      return null;
    }
    case "map": {
      if (!isPlainObject(value)) return valueError("invalid_type", key, "", "the value is not a map", describeDefinition(def));
      const entries = Object.entries(value);
      if (c?.maxItems !== undefined && entries.length > c.maxItems) {
        return valueError("too_many_items", key, "", "the map has too many entries", `at most ${c.maxItems} entries`);
      }
      for (const [name, item] of entries) {
        const err = checkItem(def.element, item, c, key, `entry ${JSON.stringify(name)}`);
        if (err !== null) return err;
      }
      return null;
    }
    case "function":
      return valueError("invalid_type", key, "", "a function preference holds no value", "no value");
  }
}

/**
 * Checks one list item or map value against its element descriptor, without constraints: an option of a list of
 * objects. `where` names the item in the message. Returns the first problem, or null.
 */
export function validateElement(el: ElementDescriptor, value: unknown, key: string | undefined, where: string): PrefbaseError | null {
  return checkItem(el, value, undefined, key, where);
}

/** A short description of what a definition accepts, for `expected`. */
export function describeDefinition(def: PreferenceDefinition): string {
  const c = def.constraints;
  let text: string;
  if (def.type === "list" || def.type === "map") {
    const of = def.element ? describeElement(def.element, c) : "values";
    text = def.type === "list" ? `list of ${of}` : `map of string to ${of}`;
    if (c?.maxItems !== undefined) text += `, at most ${c.maxItems} ${def.type === "list" ? "items" : "entries"}`;
  } else if (def.type === "function") {
    text = "function";
  } else {
    text = describeScalar(def.type, c);
  }
  return def.nullable === true ? `${text}, or null` : text;
}

/**
 * True when a group that holds a repeating quantifier is itself repeated, such as `(a+)+`, `(a*)*` or `((ab)+)+`.
 * Those patterns can take exponential time on a string that almost matches. It reads a pattern that already
 * compiles with the `u` flag, where `{` is always a quantifier and character classes do not nest.
 */
export function hasNestedQuantifier(pattern: string): boolean {
  // One entry per open group: true when the group holds a repeating quantifier.
  const groups: boolean[] = [];
  // True when the atom just read is a group that holds a repeating quantifier.
  let lastGroupRepeats = false;
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 2;
      lastGroupRepeats = false;
    } else if (ch === "[") {
      i += 1;
      while (i < pattern.length && pattern[i] !== "]") i += pattern[i] === "\\" ? 2 : 1;
      i += 1;
      lastGroupRepeats = false;
    } else if (ch === "(") {
      groups.push(false);
      i += 1 + groupPrefixLength(pattern, i + 1);
      lastGroupRepeats = false;
    } else if (ch === ")") {
      const repeats = groups.pop() ?? false;
      if (repeats && groups.length > 0) groups[groups.length - 1] = true;
      lastGroupRepeats = repeats;
      i += 1;
    } else if (ch === "*" || ch === "+" || ch === "{" || ch === "?") {
      const repeating = ch !== "?";
      if (repeating && lastGroupRepeats) return true;
      if (repeating && groups.length > 0) groups[groups.length - 1] = true;
      if (ch === "{") while (i < pattern.length && pattern[i] !== "}") i += 1;
      i += 1;
      if (pattern[i] === "?") i += 1; // a lazy quantifier
      lastGroupRepeats = false;
    } else {
      i += 1;
      lastGroupRepeats = false;
    }
  }
  return false;
}

/** The length of `?:`, `?=`, `?!`, `?<=`, `?<!` or `?<name>` after an opening parenthesis. */
function groupPrefixLength(pattern: string, start: number): number {
  if (pattern[start] !== "?") return 0;
  const next = pattern[start + 1];
  if (next === ":" || next === "=" || next === "!") return 2;
  if (next === "<") {
    const after = pattern[start + 2];
    if (after === "=" || after === "!") return 3;
    const close = pattern.indexOf(">", start);
    return close === -1 ? 1 : close - start + 1;
  }
  return 1;
}

function checkConstraints(def: PreferenceDefinition, key: string | undefined): PrefbaseError | null {
  const c: unknown = def.constraints;
  if (c === undefined) return null;
  const bad = (message: string, hint: string, code: ErrorCode = "invalid_definition") =>
    new PrefbaseError({ code, status: 422, message: `${at(key)}: ${message}`, hint, key });
  if (!isPlainObject(c)) return bad("constraints is an object", "send constraints as an object, such as { min: 1 }");
  const extra = Object.keys(c).find((k) => !CONSTRAINT_FIELDS.includes(k));
  if (extra !== undefined) return bad(`unknown constraint "${extra}"`, `use only: ${CONSTRAINT_FIELDS.join(", ")}`);

  const { enum: members, min, max, pattern, maxLength, maxItems } = c as Constraints;
  const target = scalarTarget(def);
  const isCollection = def.type === "list" || def.type === "map";
  const appliesTo = (rule: string, types: string) =>
    bad(`${rule} does not apply to ${describeDefinition(def)}`, `use ${rule} on ${types}, or on a list or map of them`);

  if (members !== undefined) {
    if (target !== "int" && target !== "double" && target !== "string") return appliesTo("enum", "an int, double or string");
    if (!Array.isArray(members) || members.length === 0) return bad("enum is a list of at least one value", "list the allowed values");
    if (!members.every((m) => scalarFits(target, m))) return bad(`every enum member must be a ${target}`, `list only ${target} values`);
    if (new Set(members).size !== members.length) return bad("enum lists a value twice", "list each allowed value once");
  }
  for (const [rule, bound] of [["min", min], ["max", max]] as const) {
    if (bound === undefined) continue;
    if (target !== "int" && target !== "double") return appliesTo(rule, "an int or double");
    if (typeof bound !== "number" || !Number.isFinite(bound)) return bad(`${rule} is a number`, `set ${rule} to a number`);
  }
  if (min !== undefined && max !== undefined && min > max) return bad("min is greater than max", "set min to a value no greater than max");
  if (pattern !== undefined) {
    if (target !== "string") return appliesTo("pattern", "a string");
    if (typeof pattern !== "string" || pattern.length === 0) return bad("pattern is a non-empty string", "set pattern to a regular expression", "invalid_pattern");
    if (pattern.length > MAX_PATTERN_LENGTH) {
      return bad(`pattern is longer than ${MAX_PATTERN_LENGTH} characters`, "shorten the pattern", "invalid_pattern");
    }
    try {
      new RegExp(pattern, "u");
    } catch {
      return bad("pattern is not a valid regular expression (JavaScript, u flag)", "fix the pattern so that it compiles", "invalid_pattern");
    }
    if (hasNestedQuantifier(pattern)) {
      return bad(
        "pattern repeats a group that itself repeats, such as (a+)+, which can take exponential time",
        "rewrite the pattern without a quantifier on a group that holds a quantifier",
        "invalid_pattern",
      );
    }
  }
  if (maxLength !== undefined) {
    if (target !== "string") return appliesTo("maxLength", "a string");
    if (!isCount(maxLength)) return bad("maxLength is a whole number of 0 or more", "set maxLength to a whole number");
  }
  if (maxItems !== undefined) {
    if (!isCollection) return bad(`maxItems does not apply to ${describeDefinition(def)}`, "use maxItems on a list or a map");
    if (!isCount(maxItems)) return bad("maxItems is a whole number of 0 or more", "set maxItems to a whole number");
  }
  return null;
}

/** The scalar type that enum, min, max, pattern and maxLength check: the type itself, or a list or map's scalar element. */
function scalarTarget(def: PreferenceDefinition): ScalarType | null {
  if (isScalarType(def.type)) return def.type;
  if ((def.type === "list" || def.type === "map") && def.element !== undefined && isScalarType(def.element.type)) return def.element.type;
  return null;
}

function elementProblem(el: unknown): string | null {
  if (!isPlainObject(el)) return "element is an object";
  if (el.type === "object") {
    const extra = Object.keys(el).find((k) => k !== "type" && k !== "fields");
    if (extra !== undefined) return `unknown element field "${extra}"`;
    const fields = el.fields;
    if (!isPlainObject(fields) || Object.keys(fields).length === 0) return "an object element needs at least one field";
    for (const [name, field] of Object.entries(fields)) {
      if (!FIELD.test(name)) return `field name ${JSON.stringify(name)} is not valid: use 1 to 64 letters, digits or '_', not starting with a digit`;
      if (!isPlainObject(field) || !isScalarType(field.type)) return `field "${name}" needs a scalar type: int, double, string or bool`;
      const fieldExtra = Object.keys(field).find((k) => k !== "type" && k !== "required");
      if (fieldExtra !== undefined) return `field "${name}" has an unknown property "${fieldExtra}"`;
      if (field.required !== undefined && typeof field.required !== "boolean") return `field "${name}": required is true or false`;
    }
    return null;
  }
  if (!isScalarType(el.type)) return "element type is int, double, string, bool or object";
  const extra = Object.keys(el).find((k) => k !== "type");
  return extra === undefined ? null : `unknown element field "${extra}"`;
}

function checkItem(
  el: ElementDescriptor | undefined,
  item: unknown,
  c: Constraints | undefined,
  key: string | undefined,
  where: string,
): PrefbaseError | null {
  if (el === undefined) return valueError("invalid_type", key, where, "the definition has no element descriptor", "no value");
  if (el.type !== "object") return checkScalar(el.type, item, c, key, where);
  if (!isPlainObject(item)) return valueError("invalid_type", key, where, "the item is not an object", describeElement(el, undefined));
  const fields = el.fields;
  for (const name of Object.keys(item)) {
    if (!Object.hasOwn(fields, name)) {
      return valueError("unknown_field", key, where, `the object has an unknown field ${JSON.stringify(name)}`, `only the fields ${Object.keys(fields).join(", ")}`);
    }
  }
  for (const [name, field] of Object.entries(fields)) {
    const place = `${where}, field "${name}"`;
    if (!Object.hasOwn(item, name)) {
      if (field.required === true) return valueError("missing_field", key, place, "a required field is missing", describeField(name, field));
      continue;
    }
    const err = checkScalar(field.type, item[name], undefined, key, place);
    if (err !== null) return err;
  }
  return null;
}

function checkScalar(type: ScalarType, v: unknown, c: Constraints | undefined, key: string | undefined, where: string): PrefbaseError | null {
  if (!scalarFits(type, v)) return valueError("invalid_type", key, where, `the value is not ${article(type)}`, describeScalar(type, c));
  if (c === undefined) return null;
  if (c.enum !== undefined && !c.enum.includes(v as string | number)) {
    return valueError("not_in_enum", key, where, "the value is not one of the allowed values", `one of ${c.enum.map((m) => JSON.stringify(m)).join(", ")}`);
  }
  if (typeof v === "number" && ((c.min !== undefined && v < c.min) || (c.max !== undefined && v > c.max))) {
    return valueError("out_of_range", key, where, "the value is out of range", describeScalar(type, c));
  }
  if (typeof v === "string") {
    if (c.maxLength !== undefined && [...v].length > c.maxLength) {
      return valueError("too_long", key, where, "the string is too long", `at most ${c.maxLength} characters`);
    }
    // Without maxLength, a pattern runs on at most PATTERN_INPUT_CAP characters.
    if (c.pattern !== undefined && c.maxLength === undefined && [...v].length > PATTERN_INPUT_CAP) {
      return valueError(
        "too_long",
        key,
        where,
        "the string is too long for a pattern check",
        `at most ${PATTERN_INPUT_CAP} characters (the cap for a pattern without maxLength)`,
      );
    }
    if (c.pattern !== undefined && !new RegExp(c.pattern, "u").test(v)) {
      return valueError("pattern_mismatch", key, where, "the string does not match the pattern", `a string matching /${c.pattern}/`);
    }
  }
  return null;
}

function scalarFits(type: ScalarType, v: unknown): boolean {
  switch (type) {
    case "int":
      return Number.isSafeInteger(v);
    case "double":
      return typeof v === "number" && Number.isFinite(v);
    case "string":
      return typeof v === "string";
    case "bool":
      return typeof v === "boolean";
  }
}

function describeScalar(type: ScalarType, c: Constraints | undefined): string {
  const parts: string[] = [type];
  if (c?.enum !== undefined) parts.push(`one of ${c.enum.map((m) => JSON.stringify(m)).join(", ")}`);
  if (c?.min !== undefined && c.max !== undefined) parts.push(`from ${c.min} to ${c.max}`);
  else if (c?.min !== undefined) parts.push(`at least ${c.min}`);
  else if (c?.max !== undefined) parts.push(`at most ${c.max}`);
  if (c?.maxLength !== undefined) parts.push(`at most ${c.maxLength} characters`);
  if (c?.pattern !== undefined) parts.push(`matching /${c.pattern}/`);
  return parts.join(", ");
}

function describeElement(el: ElementDescriptor, c: Constraints | undefined): string {
  if (el.type !== "object") return describeScalar(el.type, c);
  return `object with fields ${Object.entries(el.fields)
    .map(([name, f]) => describeField(name, f))
    .join(", ")}`;
}

function describeField(name: string, field: ObjectField): string {
  return `${name} (${field.type}${field.required === true ? ", required" : ""})`;
}

function valueError(code: ErrorCode, key: string | undefined, where: string, problem: string, expected: string): PrefbaseError {
  const place = [key, where].filter((p) => p !== undefined && p !== "").join(", ");
  return new PrefbaseError({
    code,
    status: 422,
    message: `${place === "" ? "the value" : place}: ${problem}`,
    hint: `send ${expected}`,
    key,
    expected,
  });
}

function at(key: string | undefined): string {
  return key ?? "the definition";
}

function article(type: ScalarType): string {
  return type === "int" ? "an int" : `a ${type}`;
}

function isScalarType(t: unknown): t is ScalarType {
  return (SCALAR_TYPES as readonly unknown[]).includes(t);
}

function isCount(n: unknown): boolean {
  return Number.isSafeInteger(n) && (n as number) >= 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
