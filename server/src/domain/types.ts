export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const SCALAR_TYPES = ["int", "double", "string", "bool"] as const;
export type ScalarType = (typeof SCALAR_TYPES)[number];

/**
 * `function` is a reserved name: defining one fails with `function_not_available`. A preference of any other type can
 * carry an options function and a default function instead (`functions` below).
 */
export const PREFERENCE_TYPES = [...SCALAR_TYPES, "list", "map", "function"] as const;
export type PreferenceType = (typeof PREFERENCE_TYPES)[number];

export interface ObjectField {
  type: ScalarType;
  /** A required field must be present. An optional field may be absent, but never null. */
  required?: boolean;
}

/** What a list item or a map value is: a scalar, or an object of named scalar fields. */
export type ElementDescriptor = { type: ScalarType } | { type: "object"; fields: Record<string, ObjectField> };

/**
 * Rules on a value. `enum`, `min`, `max`, `pattern` and `maxLength` apply to a scalar preference,
 * or to each item of a list or map of scalars. `maxItems` applies to a list or a map.
 */
export interface Constraints {
  enum?: (string | number)[];
  min?: number;
  max?: number;
  /** A JavaScript regular expression, run with the `u` flag. It is not anchored: add `^` and `$` to match the whole string. */
  pattern?: string;
  /** The longest string, in Unicode code points. */
  maxLength?: number;
  maxItems?: number;
}

/** The definition of one preference version. */
export interface PreferenceDefinition {
  type: PreferenceType;
  /** Required for `list` and `map`, absent otherwise. */
  element?: ElementDescriptor;
  nullable?: boolean;
  default: JsonValue;
  constraints?: Constraints;
  description?: string;
  /** Code that computes the allowed values and the default (the upstream design notes, "Functions"). */
  functions?: PreferenceFunctions;
}

/**
 * A value an options function offers, by type (the upstream design notes, "Functions", "What an option is"): a whole scalar
 * value, one item of a list (a scalar, or an object of the element's fields), or one key of a map (a string).
 */
export type OptionValue = string | number | boolean | { [key: string]: JsonValue };

/**
 * One offered value, with an optional label for a person. A definition may write a bare scalar: it means `{ value }`.
 * An object in a list of options is always `{ value, label? }`, so an object option is written `{ "value": { ... } }`.
 */
export interface OptionItem {
  value: OptionValue;
  label?: string;
}

/** JavaScript that defines `async function run(ctx)`, and how long its result stays fresh. */
export interface FunctionSpec {
  source: string;
  /** Default 3600, at least 60. */
  ttlSeconds?: number;
}

/** An options function needs a literal fallback: what a read offers while no result exists. */
export interface OptionsFunction extends FunctionSpec {
  fallback: (string | number | boolean | OptionItem)[];
}

/** A preference's functions. A default function falls back to the definition's static `default`. */
export interface PreferenceFunctions {
  options?: OptionsFunction;
  default?: FunctionSpec;
}

export const FUNCTION_KINDS = ["options", "default"] as const;
export type FunctionKind = (typeof FUNCTION_KINDS)[number];

export const SEGMENT_SCOPES = ["user", "project"] as const;
export type SegmentScope = (typeof SEGMENT_SCOPES)[number];

export type PreferenceState = "draft" | "public" | "deprecated" | "retired";

/** Who made a definition change, and the clock. Tests pass `now`. */
export interface ChangeContext {
  actor: string;
  now?: () => number;
  /** Set by a definition apply: each audit row of the apply carries the hash of the plan it ran. */
  planHash?: string;
  /**
   * True when the caller may publish functions: a person who signed in (a session or a trusted-proxy admin), or an
   * admin token with the functions scope. Only then may a change define, publish or restore function source
   * (`function_needs_session`). Left out, it is false.
   */
  interactive?: boolean;
}
