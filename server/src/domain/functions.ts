/**
 * Options and default functions: the definition rules, the checks of a result, the audit form, the guard, and the
 * cache of results (`function_result`). The runner and the refresh engine are in `src/functions/`: the domain never
 * runs code. The upstream design notes, "Functions", describes the whole feature.
 */
import { createHash } from "node:crypto";
import type { Queryable } from "../db/types.js";
import { PrefbaseError } from "./errors.js";
import { canonicalJson } from "./etag.js";
import {
  SCALAR_TYPES,
  type ChangeContext,
  type ElementDescriptor,
  type FunctionKind,
  type FunctionSpec,
  type JsonValue,
  type OptionItem,
  type OptionValue,
  type PreferenceDefinition,
  type PreferenceFunctions,
  type ScalarType,
} from "./types.js";
import { validateElement, validateValue } from "./validate.js";

/** The largest function source, as UTF-8. */
export const FUNCTION_SOURCE_MAX_BYTES = 16 * 1024;
/** How long a result stays fresh when the definition does not say: one hour. */
export const FUNCTION_TTL_DEFAULT_SECONDS = 3600;
/** The shortest freshness a definition may ask for. */
export const FUNCTION_TTL_MIN_SECONDS = 60;
/** The longest: 30 days. */
export const FUNCTION_TTL_MAX_SECONDS = 30 * 86_400;
/** After a failed run, the next run is due this many seconds later. The last good result stays served meanwhile. */
export const FUNCTION_RETRY_SECONDS = 60;
/** The most options a fallback or a result may list. */
export const OPTIONS_MAX_ITEMS = 500;
/** The largest fallback or result of an options function, as UTF-8 JSON. */
export const OPTIONS_MAX_BYTES = 64 * 1024;
/** The longest label of an option, in code points. */
export const OPTION_LABEL_MAX = 200;

const SPEC_FIELDS = ["source", "ttlSeconds"];
const OPTIONS_FIELDS = [...SPEC_FIELDS, "fallback"];
const KIND_HINT = 'use { "options": { "source", "ttlSeconds"?, "fallback" }, "default": { "source", "ttlSeconds"? } }, either or both';

/** True when the definition carries function source, or uses the reserved `function` type. The guard reads this. */
export function holdsFunction(def: Pick<PreferenceDefinition, "type" | "functions"> | undefined | null): boolean {
  if (def === undefined || def === null) return false;
  return def.type === "function" || def.functions?.options !== undefined || def.functions?.default !== undefined;
}

/**
 * Removes the blank lines at the start of function source and the whitespace at its end. The indentation of the first
 * code line and every line between stay as written. A source of whitespace only becomes "", which the checks refuse.
 * The CLI has the same function (`cli/src/functions.ts`): keep the two equal.
 */
export function trimSource(source: string): string {
  return source.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
}

/** SHA-256 (hex) of a function's source with its blank lines trimmed: what the audit log and the status show instead of the code. */
export function sourceHash(source: string): string {
  return createHash("sha256").update(trimSource(source), "utf8").digest("hex");
}

/** A function as two definitions compare it: with its source trimmed, so stored source with blank lines at its ends equals the same source without them. */
export function comparableFunction<T extends FunctionSpec>(spec: T | undefined): T | undefined {
  return spec === undefined ? undefined : { ...spec, source: trimSource(spec.source) };
}

/** The source hash of each function of a definition, or undefined when it has none. */
export function functionHashes(def: PreferenceDefinition): { options?: string; default?: string } | undefined {
  const f = def.functions;
  if (f === undefined) return undefined;
  return { ...(f.options ? { options: sourceHash(f.options.source) } : {}), ...(f.default ? { default: sourceHash(f.default.source) } : {}) };
}

/** A definition as an audit row holds it: each function's source replaced by its hash. */
export function forAudit(def: PreferenceDefinition): PreferenceDefinition | Record<string, unknown> {
  const f = def.functions;
  if (f === undefined) return def;
  const strip = (spec: FunctionSpec) => {
    const { source, ...rest } = spec;
    return { ...rest, sourceHash: sourceHash(source) };
  };
  return { ...def, functions: { ...(f.options ? { options: strip(f.options) } : {}), ...(f.default ? { default: strip(f.default) } : {}) } };
}

/**
 * Refuses a change that defines, publishes or restores function source unless the caller may publish functions
 * (403 `function_needs_session`): a person who signed in, or an admin token with the functions scope. Function source
 * runs on the server with the network and the env, so a token without the scope must not be able to put it in service.
 */
export function requireInteractive(ctx: ChangeContext, def: PreferenceDefinition, key: string): void {
  if (ctx.interactive === true || !holdsFunction(def)) return;
  throw functionNeedsSession(key);
}

/** The message and hint of `function_needs_session`, in the domain and in HTTP alike. */
export const FUNCTION_NEEDS_SESSION = {
  message: "function source can be defined, tested, published or restored only by a signed-in admin or an admin token with the functions scope",
  hint: "sign in to the admin UI, or make an admin token with the functions scope in the admin UI (Admin tokens) and use that token",
} as const;

export function functionNeedsSession(key?: string): PrefbaseError {
  return new PrefbaseError({
    code: "function_needs_session",
    status: 403,
    message: `${key === undefined ? "the change" : key}: ${FUNCTION_NEEDS_SESSION.message}`,
    hint: FUNCTION_NEEDS_SESSION.hint,
    ...(key !== undefined ? { key } : {}),
  });
}

/** The functions with their defaults filled in: `ttlSeconds`, and each fallback item as `{ value, label? }`. The source is trimmed (`trimSource`). */
export function normaliseFunctions(f: PreferenceFunctions): PreferenceFunctions {
  const out: PreferenceFunctions = {};
  if (f.options !== undefined) {
    out.options = { source: trimSource(f.options.source), ttlSeconds: f.options.ttlSeconds ?? FUNCTION_TTL_DEFAULT_SECONDS, fallback: itemsOf(f.options.fallback) };
  }
  if (f.default !== undefined) out.default = { source: trimSource(f.default.source), ttlSeconds: f.default.ttlSeconds ?? FUNCTION_TTL_DEFAULT_SECONDS };
  return out;
}

/** Each item as `{ value, label? }`. The items are checked already: an object is always `{ value, label? }`. */
export function itemsOf(list: readonly (string | number | boolean | OptionItem)[]): OptionItem[] {
  return list.map((i) => (typeof i === "object" ? { value: i.value, ...(i.label !== undefined ? { label: i.label } : {}) } : { value: i }));
}

/**
 * The part of a value that options constrain (the upstream design notes, "Functions", "What an option is"):
 * - `value`: an int, double, string or bool. An option is a whole value.
 * - `item`: a list. An option is one item: a scalar, or a whole object of the element's fields.
 * - `key`: a map. An option is one key. Each entry's value still follows the element and the constraints.
 */
type OptionSlot = { kind: "value"; type: ScalarType } | { kind: "item"; element: ElementDescriptor } | { kind: "key" };

/** The longest map key that an option may offer, in code points. */
export const OPTION_KEY_MAX = 256;

/** The slot of a definition's options. Null only for the reserved type `function`, which `validateDefinition` refuses first. */
function optionSlot(def: PreferenceDefinition): OptionSlot | null {
  if ((SCALAR_TYPES as readonly string[]).includes(def.type)) return { kind: "value", type: def.type as ScalarType };
  if (def.type === "list" && def.element !== undefined) return { kind: "item", element: def.element };
  if (def.type === "map") return { kind: "key" };
  return null;
}

/** What one option of this slot is, for messages: `string`, `objects`, `map keys`. */
function slotName(slot: OptionSlot | null): string {
  if (slot === null) return "values";
  if (slot.kind === "key") return "map keys";
  if (slot.kind === "value") return slot.type;
  return slot.element.type === "object" ? "objects" : slot.element.type;
}

/** How to write a list of options of this slot, for a hint. */
function slotHint(slot: OptionSlot | null): string {
  if (slot?.kind === "item" && slot.element.type === "object") return "return a list of { value: <the object>, label }: a bare object is not an option";
  if (slot?.kind === "key") return `return a list of map keys (strings of 1 to ${OPTION_KEY_MAX} characters), or of { value, label }`;
  return `return a list of ${slotName(slot)} values, or of { value, label }`;
}

/**
 * Checks a definition's `functions`, after the rest of the definition passed `validateDefinition`.
 * Returns the first problem, or null.
 */
export function checkFunctions(def: PreferenceDefinition, key: string | undefined): PrefbaseError | null {
  const f: unknown = def.functions;
  if (f === undefined) return null;
  const at = key ?? "the definition";
  const bad = (message: string, hint: string) => new PrefbaseError({ code: "invalid_definition", status: 422, message: `${at}: ${message}`, hint, key });
  if (!isPlainObject(f)) return bad("functions is an object", KIND_HINT);
  const extra = Object.keys(f).find((k) => k !== "options" && k !== "default");
  if (extra !== undefined) return bad(`unknown function kind "${extra}"`, KIND_HINT);
  if (f.options === undefined && f.default === undefined) return bad("functions names no function", KIND_HINT);

  for (const kind of ["options", "default"] as const) {
    const spec = f[kind];
    if (spec === undefined) continue;
    if (!isPlainObject(spec)) return bad(`functions.${kind} is an object`, KIND_HINT);
    const fields = kind === "options" ? OPTIONS_FIELDS : SPEC_FIELDS;
    const unknown = Object.keys(spec).find((k) => !fields.includes(k));
    if (unknown !== undefined) return bad(`functions.${kind} has an unknown field "${unknown}"`, `use only: ${fields.join(", ")}`);
    if (typeof spec.source !== "string" || spec.source.trim() === "") return bad(`functions.${kind}.source is the function's code`, "write JavaScript that defines async function run(ctx)");
    if (Buffer.byteLength(trimSource(spec.source), "utf8") > FUNCTION_SOURCE_MAX_BYTES) {
      return bad(`functions.${kind}.source is larger than ${FUNCTION_SOURCE_MAX_BYTES} bytes`, "shorten the code");
    }
    const ttl = spec.ttlSeconds;
    if (ttl !== undefined && (!Number.isSafeInteger(ttl) || (ttl as number) < FUNCTION_TTL_MIN_SECONDS || (ttl as number) > FUNCTION_TTL_MAX_SECONDS)) {
      return bad(`functions.${kind}.ttlSeconds is a whole number from ${FUNCTION_TTL_MIN_SECONDS} to ${FUNCTION_TTL_MAX_SECONDS}`, `set ttlSeconds, or leave it out for ${FUNCTION_TTL_DEFAULT_SECONDS}`);
    }
  }
  if (f.options !== undefined) {
    // Both would constrain the same values. A map's enum constrains its values and its options its keys, so a map may have both.
    if (def.constraints?.enum !== undefined && def.type !== "map") {
      return bad("options and enum exclude each other", "keep the options function and remove enum, or keep enum and remove the options function");
    }
    const spec = f.options as Record<string, unknown>;
    if (spec.fallback === undefined) return bad("an options function needs a fallback list", "add fallback: the options a read offers while no result exists, and what the SDKs ship");
    const checked = checkOptionsList(def, spec.fallback, key);
    if (checked instanceof PrefbaseError) {
      return bad(`functions.options.fallback: ${checked.message}`, checked.hint);
    }
    // The static default is what a read serves while no default result exists, so the fallback must offer it.
    if (!isOffered(def, def.default, checked.map((i) => i.value))) {
      return new PrefbaseError({
        code: "invalid_default",
        status: 422,
        message: `${at}: the default is not one of the fallback options`,
        hint: "add the default to functions.options.fallback, or change the default",
        key,
      });
    }
  }
  return null;
}

/**
 * Checks the source of a test run. Every type may have both functions, so the definition only checks the result.
 * Returns the error, or null.
 */
export function checkTestRun(source: string, key: string): PrefbaseError | null {
  const bad = (message: string, hint: string) => new PrefbaseError({ code: "invalid_definition", status: 422, message: `${key}: ${message}`, hint, key });
  if (source.trim() === "") return bad("the source is empty", "write JavaScript that defines async function run(ctx)");
  if (Buffer.byteLength(source, "utf8") > FUNCTION_SOURCE_MAX_BYTES) return bad(`the source is larger than ${FUNCTION_SOURCE_MAX_BYTES} bytes`, "shorten the code");
  return null;
}

/**
 * Checks a list of options: a fallback, or the result of an options function. Each item is a value of the
 * preference's option slot (`optionSlot`), or `{ value, label? }`. An object is always `{ value, label? }`. The values
 * are unique by canonical JSON, fit the slot, and the list is at most `OPTIONS_MAX_ITEMS` items and `OPTIONS_MAX_BYTES`
 * of JSON. The options of a bool list at least one value. Returns the items as `{ value, label? }`, or the error.
 */
export function checkOptionsList(def: PreferenceDefinition, list: unknown, key: string | undefined): OptionItem[] | PrefbaseError {
  const slot = optionSlot(def);
  const name = slotName(slot);
  const bad = (message: string, hint: string) => new PrefbaseError({ code: "invalid_type", status: 422, message, hint, key, expected: `a list of ${name}` });
  if (slot === null) return bad("the function type has no options", "use int, double, string, bool, list or map");
  if (!Array.isArray(list)) return bad("the options are not a list", slotHint(slot));
  if (list.length > OPTIONS_MAX_ITEMS) return bad(`the options list more than ${OPTIONS_MAX_ITEMS} items`, `return at most ${OPTIONS_MAX_ITEMS} options`);
  if (Buffer.byteLength(JSON.stringify(list), "utf8") > OPTIONS_MAX_BYTES) return bad(`the options are larger than ${OPTIONS_MAX_BYTES} bytes of JSON`, "return fewer or shorter options");
  const objects = slot.kind === "item" && slot.element.type === "object";
  const seen = new Set<string>();
  const out: OptionItem[] = [];
  for (const [i, raw] of list.entries()) {
    let value: unknown = raw;
    let label: string | undefined;
    if (isPlainObject(raw)) {
      const extra = Object.keys(raw).find((k) => k !== "value" && k !== "label");
      if (extra !== undefined || !("value" in raw)) {
        return bad(`option ${i} is not a value or { value, label }`, objects ? "write each option as { value: <the object>, label }: a bare object is not an option" : "write each option as a value, or as { value, label }");
      }
      value = raw.value;
      if (raw.label !== undefined) {
        if (typeof raw.label !== "string" || [...raw.label].length > OPTION_LABEL_MAX) return bad(`option ${i}: the label is not a string of at most ${OPTION_LABEL_MAX} characters`, "shorten the label");
        label = raw.label;
      }
    }
    const err = optionProblem(def, slot, value, key, i);
    if (err !== null) return err;
    const id = canonicalJson(value);
    if (seen.has(id)) return bad(`option ${i} repeats a value`, "list each value once");
    seen.add(id);
    out.push({ value: value as OptionValue, ...(label !== undefined ? { label } : {}) });
  }
  if (slot.kind === "value" && slot.type === "bool" && out.length === 0) return bad("the options of a bool list no value", "return [true], [false] or [true, false]");
  return out;
}

/** Why one option does not fit its slot, or null. The message starts with `option <i>`. */
function optionProblem(def: PreferenceDefinition, slot: OptionSlot, value: unknown, key: string | undefined, i: number): PrefbaseError | null {
  // Null is never an option: each check below refuses it.
  if (slot.kind === "key") {
    if (typeof value === "string" && value.length > 0 && [...value].length <= OPTION_KEY_MAX) return null;
    const expected = `a string of 1 to ${OPTION_KEY_MAX} characters`;
    return new PrefbaseError({ code: "invalid_type", status: 422, message: `option ${i}: ${key ?? "the value"}: the option is not a map key`, hint: `use ${expected}`, key, expected });
  }
  let err: PrefbaseError | null;
  let type: string;
  if (slot.kind === "item" && slot.element.type === "object") {
    // A whole object of the element's fields. No constraint applies to an object.
    err = validateElement(slot.element, value, key, "the object");
    type = "object";
  } else {
    // A scalar fits its type and the constraints min, max, pattern and maxLength. Not enum (excluded) or maxItems.
    const c = def.constraints;
    const itemDef: PreferenceDefinition = {
      type: slot.kind === "value" ? slot.type : (slot.element.type as ScalarType),
      default: null,
      constraints: {
        ...(c?.min !== undefined ? { min: c.min } : {}),
        ...(c?.max !== undefined ? { max: c.max } : {}),
        ...(c?.pattern !== undefined ? { pattern: c.pattern } : {}),
        ...(c?.maxLength !== undefined ? { maxLength: c.maxLength } : {}),
      },
    };
    err = validateValue(itemDef, value, key);
    type = itemDef.type;
  }
  return err === null ? null : new PrefbaseError({ code: err.code, status: 422, message: `option ${i}: ${err.message}`, hint: err.hint, key, expected: err.expected ?? type });
}

/**
 * True when a value is on offer, by canonical JSON: a scalar is one of the options, each item of a list is, and each
 * key of a map is. Null passes when the preference is nullable.
 */
export function isOffered(def: PreferenceDefinition, value: unknown, offered: readonly OptionValue[]): boolean {
  if (value === null) return def.nullable === true;
  const set = new Set(offered.map((v) => canonicalJson(v)));
  if (def.type === "list") return Array.isArray(value) && value.every((v) => set.has(canonicalJson(v)));
  if (def.type === "map") return isPlainObject(value) && Object.keys(value).every((k) => set.has(canonicalJson(k)));
  return set.has(canonicalJson(value));
}

/** The refusal of a write of a value that the options do not offer now. */
export function notOffered(key: string): PrefbaseError {
  return new PrefbaseError({
    code: "not_offered",
    status: 422,
    message: `${key}: the value is not one of the options on offer`,
    hint: "read the project's definitions for the options of this preference, and send one of them",
    key,
    expected: "one of the options in the definitions",
  });
}

/**
 * What a run says when a default function returns null for a preference that does not allow null. The hint names the
 * switch of the admin UI, because the admin UI is where a test run happens.
 */
export const NULL_RESULT_REFUSED = {
  message: "the function returned null, but this preference does not allow null",
  hint: "turn on Can be empty (null) for this preference and save, or return a value",
} as const;

/**
 * Checks the result of a default function: it fits the whole definition, and when the preference has options, it is
 * on offer (`isOffered`: each item of a list, each key of a map). Returns the error, or null.
 */
export function checkDefaultResult(def: PreferenceDefinition, value: unknown, offered: readonly OptionValue[] | null, key: string | undefined): PrefbaseError | null {
  const err = validateValue(def, value, key);
  if (err !== null) return err;
  if (offered !== null && !isOffered(def, value, offered)) return notOffered(key ?? "the value");
  return null;
}

// ---- The cache of results ----------------------------------------------------------------------------------------

/** Where a served list of options or default comes from. */
export type FunctionSource = "function" | "fallback" | "function_error";

/** The state of one function, as a read serves it. */
export interface FunctionState {
  /**
   * `function`: a good result, and the last run succeeded. `function_error`: the last run failed, so the previous good
   * result is served, or the fallback when there is none. `fallback`: no run has finished yet.
   */
  source: FunctionSource;
  /** When the served result was made. Null when the fallback is served. */
  fetchedAt: number | null;
  /** The served result is past its TTL, or its last refresh failed. A refresh is due or running. */
  stale: boolean;
  /** The code of the last failed run, or null after a success. */
  error: string | null;
  /** When the last run ended, a success or a failure. Null before the first run. */
  lastRunAt: number | null;
}

export interface OptionsState extends FunctionState {
  items: OptionItem[];
}

export interface DefaultState extends FunctionState {
  /** The result, or undefined when the static default is served. */
  value?: JsonValue;
}

/** One function of one published version. */
export interface FunctionRef {
  preferenceId: string;
  version: number;
  kind: FunctionKind;
}

export interface FunctionStates {
  options?: OptionsState;
  default?: DefaultState;
}

interface ResultRow {
  preference_id: string;
  version: number;
  kind: FunctionKind;
  source_hash: string;
  value_json: string | null;
  fetched_at: number | null;
  expires_at: number;
  error_code: string | null;
  error_at: number | null;
  error_count: number;
  duration_ms: number;
  updated_at: number;
}

/** The stored result of each function of these preferences, at their version. One statement, none without a function. */
async function resultRows(q: Queryable, prefs: readonly { id: string; definition: PreferenceDefinition }[]): Promise<ResultRow[]> {
  const ids = prefs.filter((p) => p.definition.functions !== undefined).map((p) => p.id);
  if (ids.length === 0) return [];
  return q.query<ResultRow>(
    `SELECT preference_id, version, kind, source_hash, value_json, fetched_at, expires_at, error_code, error_at, error_count, duration_ms, updated_at
       FROM function_result WHERE preference_id IN (${ids.map(() => "?").join(", ")})`,
    ids,
  );
}

/**
 * What a read serves for each function of these preferences (at the version each one is read at), and the functions
 * whose refresh is due: no result yet, or past `expires_at`. It writes nothing: the caller starts the refreshes.
 */
export async function loadFunctionStates(
  q: Queryable,
  prefs: readonly { id: string; version: number; definition: PreferenceDefinition }[],
  now: number,
): Promise<{ states: Map<string, FunctionStates>; due: FunctionRef[] }> {
  const rows = await resultRows(q, prefs);
  const byKey = new Map(rows.map((r) => [`${r.preference_id}:${r.version}:${r.kind}`, r]));
  const states = new Map<string, FunctionStates>();
  const due: FunctionRef[] = [];
  for (const p of prefs) {
    const f = p.definition.functions;
    if (f === undefined) continue;
    const out: FunctionStates = {};
    for (const kind of ["options", "default"] as const) {
      const spec = f[kind];
      if (spec === undefined) continue;
      const row = byKey.get(`${p.id}:${p.version}:${kind}`);
      if (row === undefined || now >= row.expires_at) due.push({ preferenceId: p.id, version: p.version, kind });
      const value = row?.value_json === null || row === undefined ? undefined : parseJson(row.value_json);
      const ttlMs = (spec.ttlSeconds ?? FUNCTION_TTL_DEFAULT_SECONDS) * 1000;
      const base: FunctionState = {
        source: value === undefined ? (row?.error_code ? "function_error" : "fallback") : row?.error_code ? "function_error" : "function",
        fetchedAt: value === undefined ? null : (row?.fetched_at ?? null),
        stale: value !== undefined && (row?.error_code !== null || now >= (row?.fetched_at ?? 0) + ttlMs),
        error: row?.error_code ?? null,
        lastRunAt: row?.updated_at ?? null,
      };
      if (kind === "options") {
        const items = Array.isArray(value) ? (value as unknown as OptionItem[]) : itemsOf(f.options?.fallback ?? []);
        out.options = { ...base, items };
      } else {
        out.default = { ...base, ...(value !== undefined ? { value } : {}) };
      }
    }
    states.set(p.id, out);
  }
  return { states, due };
}

/** The status of one function for the admin: the state a read serves, with the run details. */
export interface FunctionStatus extends FunctionState {
  sourceHash: string;
  ttlSeconds: number;
  durationMs: number | null;
  /** Failed runs since the last success. */
  errorCount: number;
  /** When the next run is due. Null before the first run. */
  nextRunAt: number | null;
}

/** The status of each function of one preference version, for the preference detail. */
export async function functionStatus(q: Queryable, pref: { id: string; version: number; definition: PreferenceDefinition }, now: number): Promise<{ options?: FunctionStatus; default?: FunctionStatus } | null> {
  const f = pref.definition.functions;
  if (f === undefined) return null;
  const { states } = await loadFunctionStates(q, [pref], now);
  const rows = (await resultRows(q, [pref])).filter((r) => r.version === pref.version);
  const out: { options?: FunctionStatus; default?: FunctionStatus } = {};
  for (const kind of ["options", "default"] as const) {
    const spec = f[kind];
    const state = states.get(pref.id)?.[kind];
    if (spec === undefined || state === undefined) continue;
    const row = rows.find((r) => r.kind === kind);
    out[kind] = {
      source: state.source,
      fetchedAt: state.fetchedAt,
      stale: state.stale,
      error: state.error,
      sourceHash: sourceHash(spec.source),
      ttlSeconds: spec.ttlSeconds ?? FUNCTION_TTL_DEFAULT_SECONDS,
      lastRunAt: row?.updated_at ?? null,
      durationMs: row?.duration_ms ?? null,
      errorCount: row?.error_count ?? 0,
      nextRunAt: row?.expires_at ?? null,
    };
  }
  return out;
}

/** Saves a good result. The next run is due when the TTL ends. */
export async function saveFunctionSuccess(
  q: Queryable,
  ref: FunctionRef,
  run: { sourceHash: string; value: JsonValue; ttlSeconds: number; durationMs: number; now: number },
): Promise<void> {
  await q.run(
    `INSERT INTO function_result (preference_id, version, kind, source_hash, value_json, fetched_at, expires_at, error_code, error_at, error_count, duration_ms, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?)
     ON CONFLICT (preference_id, version, kind) DO UPDATE SET source_hash = excluded.source_hash, value_json = excluded.value_json,
       fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, error_code = NULL, error_at = NULL, error_count = 0,
       duration_ms = excluded.duration_ms, updated_at = excluded.updated_at`,
    [ref.preferenceId, ref.version, ref.kind, run.sourceHash, JSON.stringify(run.value), run.now, run.now + run.ttlSeconds * 1000, run.durationMs, run.now],
  );
  // A result of an older version is never served again.
  await q.run("DELETE FROM function_result WHERE preference_id = ? AND kind = ? AND version < ?", [ref.preferenceId, ref.kind, ref.version]);
}

/**
 * Records a failed run. The last good result stays. The next run is due `FUNCTION_RETRY_SECONDS` later. Returns the
 * error code of the run before, so the caller writes an audit row only when the error changes.
 */
export async function saveFunctionFailure(q: Queryable, ref: FunctionRef, run: { sourceHash: string; code: string; durationMs: number; now: number }): Promise<{ previousError: string | null }> {
  const [before] = await q.query<{ error_code: string | null }>("SELECT error_code FROM function_result WHERE preference_id = ? AND version = ? AND kind = ?", [ref.preferenceId, ref.version, ref.kind]);
  await q.run(
    `INSERT INTO function_result (preference_id, version, kind, source_hash, value_json, fetched_at, expires_at, error_code, error_at, error_count, duration_ms, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (preference_id, version, kind) DO UPDATE SET source_hash = excluded.source_hash, expires_at = excluded.expires_at,
       error_code = excluded.error_code, error_at = excluded.error_at, error_count = function_result.error_count + 1,
       duration_ms = excluded.duration_ms, updated_at = excluded.updated_at`,
    [ref.preferenceId, ref.version, ref.kind, run.sourceHash, run.now + FUNCTION_RETRY_SECONDS * 1000, run.code, run.now, run.durationMs, run.now],
  );
  return { previousError: before === undefined ? null : before.error_code };
}

function parseJson(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
