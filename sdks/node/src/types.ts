/** Every public type of the SDK lives in this file. */

/** Any JSON value. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The values of one segment, by preference key. Pass your own interface as the generic to type them. */
export type Values = Record<string, Json>;

/**
 * Where a value comes from.
 * - `user`, `project`: a value stored on the server.
 * - `default`: the default of the definition. After a failure it is the default of the app's own `prefbase.json`.
 * - `incompatible`: the server sent a value that does not fit the app's `prefbase.json`, so the SDK used the app's
 *   own default for that key.
 */
export type Source = "user" | "project" | "default" | "incompatible";

export interface Deprecation {
  /** When the preference was deprecated, in milliseconds since the epoch. */
  since: number;
  /** When it is planned to retire, in milliseconds since the epoch, or null. */
  sunset: number | null;
  /** The preference that replaces it, as `"<segment>/<key>"`, or null. */
  replacedBy: string | null;
}

export interface PreferenceMeta {
  deprecated?: Deprecation;
  /** The server holds a stored value that no longer fits the current definition, and ignored it. */
  invalid_override?: boolean;
  /**
   * The stored value fits the definition, but the preference's options function no longer offers it. The value is
   * still served. A write that keeps it passes. A write that adds a value the options do not offer fails with
   * `not_offered`.
   */
  not_offered?: boolean;
  /** This key is an old key that a rename left behind. It has the value of the preference's current key, which this names. */
  alias_of?: string;
}

/** One segment, as `get`, `set`, `unset` and `reset` return it. */
export interface SegmentState<V extends object = Values> {
  values: V;
  sources: { [K in keyof V]: Source };
  meta: Record<string, PreferenceMeta>;
  /** The revision of the segment. The ETag covers it, so a 304 means this revision is still the current one. */
  revision: number;
  /** True when the SDK could not reach the server and answers from a stored copy or from `prefbase.json`. */
  stale: boolean;
}

/** The answer of `explain`. */
export interface Explanation {
  key: string;
  state: string;
  type: string;
  default: Json;
  stored: Json | null;
  stored_valid: boolean | null;
  value: Json;
  source: "user" | "project" | "default";
  /** Set when `key` is an old key that a rename left behind: the preference's current key. The rest explains that preference. */
  alias_of?: string;
  /** Only for a preference with functions: where each function's served result comes from, its age and its last error. */
  functions?: { options?: FunctionExplanation; default?: FunctionExplanation };
}

/** One function in an `Explanation`. */
export interface FunctionExplanation {
  source: FunctionSource;
  /** When the served result was made, in milliseconds since the epoch. Null while the fallback is served. */
  fetchedAt: number | null;
  /** How old the served result is, in milliseconds. Null while the fallback is served. */
  ageMs: number | null;
  /** The result is past its TTL, or its last run failed. */
  stale: boolean;
  /** The code of the last failed run, such as `timeout`, or null. */
  error: string | null;
}

// ---- Options -------------------------------------------------------------------------------------------------

/**
 * Where the server's list of options or default comes from.
 * - `function`: the function's result, and its last run succeeded.
 * - `function_error`: the last run failed, so the server serves the last good result, or the fallback when there is none.
 * - `fallback`: no run has finished yet, so the server serves the definition's fallback.
 */
export type FunctionSource = "function" | "fallback" | "function_error";

/**
 * An option value. What it is depends on the preference's type:
 * - `int`, `double`, `string`, `bool`: a whole value.
 * - a `list` of scalars: one item. A `list` of objects: one whole item, an object of the element's fields.
 * - a `map`: one key, a string. Each entry's value still follows the element and the constraints.
 * It is never null, and never a list.
 */
export type OptionValue = string | number | boolean | { [key: string]: Json };

/** One option. `label` is the text to show, when the function gives one. */
export interface OptionItem {
  value: OptionValue;
  label?: string;
}

/**
 * One item of a fallback list in `prefbase.json`: a bare scalar, or `{ value, label? }`. An object option is always
 * written `{ value: { ... } }`: the server refuses a bare object.
 */
export type FallbackItem = string | number | boolean | OptionItem;

/** The options of a preference with an options function, as `GET /definitions` sends them. */
export interface ServerOptions {
  items: OptionItem[];
  source: FunctionSource;
  fetchedAt: number | null;
  stale: boolean;
}

/** The answer of `options(key)`. */
export interface Options {
  /**
   * The values a write may set now, with their labels. For a list, each new item must be one of them. For a map, each
   * new key must be one of them. Each item is the caller's own copy.
   */
  items: OptionItem[];
  /** Where the list comes from: the server's `FunctionSource`, or `shipped` for the fallback of the app's `prefbase.json`. */
  source: FunctionSource | "shipped";
  /** When the function made the list, in milliseconds since the epoch. Null for a fallback list. */
  fetchedAt: number | null;
  /** True when `items` is a fallback list (the server's or `prefbase.json`'s), not a function's result. */
  fallback: boolean;
  /**
   * True when the list may be out of date: the server marked it stale (past its TTL, or its last run failed), or the
   * SDK could not reach the server and answers from a stored copy or from `prefbase.json`.
   */
  stale: boolean;
}

// ---- The definition ------------------------------------------------------------------------------------------

/** The rules of a value. `enum`, `min`, `max`, `pattern` and `maxLength` apply to a scalar, or to each item of a list or map of scalars. */
export interface Constraints {
  enum?: (string | number)[];
  min?: number;
  max?: number;
  /** A JavaScript regular expression, run with the `u` flag. It is not anchored: write `^...$` to match the whole string. */
  pattern?: string;
  /** The longest string, in Unicode code points. */
  maxLength?: number;
  maxItems?: number;
}

/**
 * What a list item or a map value is: `{ type: "int" | "double" | "string" | "bool" }`, or
 * `{ type: "object", fields: { <name>: { type: <scalar>, required?: boolean } } }`.
 * The types are wide (`string`) on purpose, so a `prefbase.json` read by `import` or `JSON.parse` fits.
 */
export interface Element {
  type: string;
  fields?: Record<string, { type: string; required?: boolean }>;
}

/** One preference in the `prefbase.json` the app ships. */
export interface ShippedPreference {
  key: string;
  /** `int`, `double`, `string`, `bool`, `list`, `map` or `function`. The SDK does not check a type it does not know. */
  type: string;
  element?: Element;
  nullable: boolean;
  /** The value the app uses when it cannot reach the server, and when the server sends a value that does not fit. */
  default: Json;
  constraints?: Constraints;
  /**
   * A preference with an options function: the list `options(key)` gives when the server and the copy on disk are both
   * gone. The SDK reads `functions.options.fallback` (what `prefbase export` writes), else `options.items` (a saved
   * `GET /definitions`). It never reads the source. It never checks a value against this list: the server's options
   * change, so only the server checks a value against them.
   */
  functions?: { options?: { fallback?: FallbackItem[] } };
  options?: { items?: FallbackItem[] };
}

export interface ShippedSegment {
  key: string;
  scope: "user" | "project";
  preferences: ShippedPreference[];
}

/**
 * The `prefbase.json` an app ships. It has the shape of `GET /definitions` plus the project key, so the CLI export
 * can write it. The SDK reads only the fields listed here.
 */
export interface ShippedDefinition {
  project: string;
  definition_version: number;
  segments: ShippedSegment[];
}

/** The answer of `definitions()`: `GET /definitions`. */
export interface Definitions {
  definition_version: number;
  segments: {
    key: string;
    scope: "user" | "project";
    preferences: (Omit<ShippedPreference, "functions" | "options"> & {
      state: "public" | "deprecated";
      version: number;
      description?: string;
      deprecated?: Deprecation;
      /** Only for a preference with an options function: the options on offer now. */
      options?: ServerOptions;
    })[];
  }[];
}

// ---- The client ----------------------------------------------------------------------------------------------

/** What the SDK needs from a logger. `console` and a pino logger both fit. */
export interface Logger {
  warn(message: string): void;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PrefbaseOptions {
  /** The base URL of the Prefbase server, such as `http://127.0.0.1:8841`. */
  url: string;
  /** A project token (`pbp_...`). The SDK sends it in the `Authorization` header and nowhere else. */
  token: string;
  /** The project key. */
  project: string;
  /** The parsed `prefbase.json` the app ships. It is the last fallback, and the SDK checks every value against it. */
  definition?: ShippedDefinition;
  /** A folder for the last-known-good copy of each segment. Without it the SDK keeps no copy on disk. */
  cacheDir?: string;
  /** How long a value counts as fresh, in milliseconds. Default 30000. */
  ttlMs?: number;
  /** How long one request may take, in milliseconds. Default 2000. */
  timeoutMs?: number;
  /** Where warnings go. Default `console`. */
  logger?: Logger;
  /** A `fetch` function. Default: the global one. */
  fetch?: FetchLike;
}

export interface WriteOptions {
  /** Refuse the write unless the segment is still at this revision (the server answers 412 `revision_mismatch`). */
  ifRevision?: number;
}

/** One segment of one user, or one project-scope segment. */
export interface SegmentHandle<V extends object = Values> {
  /**
   * Reads the segment. It does not throw while any fallback exists: the fresh value, else the copy in memory (even
   * when expired), else the copy on disk, else the defaults of `prefbase.json`. A fallback sets `stale: true`.
   * It rejects with `PrefbaseUnavailableError` when there is none.
   */
  get(): Promise<SegmentState<V>>;
  /**
   * Asks the server now, whatever the TTL says, and stores the answer in memory and on disk. It never rejects:
   * it resolves with the fresh state, or with `null` when the server gave no usable answer. Call it from a timer to
   * keep `getSync()` current.
   */
  refresh(): Promise<SegmentState<V> | null>;
  /** Writes values. It resolves with the new state, or rejects with `PrefbaseError` or `PrefbaseUnavailableError`. */
  set(patch: Partial<V>, options?: WriteOptions): Promise<SegmentState<V>>;
  /** Removes the user's values for these keys, so the default applies again. */
  unset(...keys: (keyof V & string)[]): Promise<SegmentState<V>>;
  /** The same as `unset(key)`. */
  reset(key: keyof V & string): Promise<SegmentState<V>>;
  /** Sets and unsets in one request, so the server applies both or neither. A key may not be in both. */
  update(change: { set?: Partial<V>; unset?: (keyof V & string)[] }, options?: WriteOptions): Promise<SegmentState<V>>;
  /** Shows why the user sees a key's value. It never registers a user. */
  explain(key: keyof V & string): Promise<Explanation>;
  /**
   * The options of a preference with an options function: the values a write may set now, with their labels. It
   * reads the project's definitions and keeps them like a segment: fresh within `ttlMs`, else the server, else the
   * copy in memory (even expired), else the copy on disk, else the fallback list of `prefbase.json`. It resolves with
   * `null` when the preference has no options function, and rejects with `PrefbaseUnavailableError` when it has
   * nothing to give.
   */
  options(key: keyof V & string): Promise<Options | null>;
  /**
   * Returns the best copy the SDK has, without waiting and without a request: the copy in memory (what `get`, `set`
   * and `refresh` stored), else the copy on disk, else the defaults of `prefbase.json`. `stale` is true unless the
   * copy in memory is younger than `ttlMs`. It returns `null` when the SDK has none of these. It never throws.
   * Use it for the settings of an app at boot, and for an app that reads settings synchronously while a timer calls
   * `refresh()`.
   */
  getSync(): SegmentState<V> | null;
}

export interface UserHandle {
  segment<V extends object = Values>(name: string): SegmentHandle<V>;
}

export interface PrefbaseClient {
  /** A user of the project. The app has already identified this user. The id is 1 to 256 characters. */
  user(id: string): UserHandle;
  /** A project-scope segment. It has no user. */
  segment<V extends object = Values>(name: string): SegmentHandle<V>;
  /**
   * The published definitions of the project, from the server. It always asks the server and rejects on a failure. It
   * keeps the answer in memory and on disk for `options(key)`.
   */
  definitions(): Promise<Definitions>;
  /** Drops every value and the definitions in memory, so the next read asks the server. The copies on disk stay. */
  invalidate(): void;
}
