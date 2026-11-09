import { uuidv7 } from "../db/ids.js";
import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { convertValue } from "./converters.js";
import { PrefbaseError } from "./errors.js";
import { canonicalJson } from "./etag.js";
import { isOffered, loadFunctionStates, notOffered, type FunctionRef, type FunctionSource, type FunctionState, type FunctionStates } from "./functions.js";
import { ALL_STATES, getProject, getSegmentOrAlias, liveAliases, loadPreferences, SERVED_STATES, type Deprecation, type LoadedPreference, type SegmentRow } from "./lookup.js";
import { forwardFailed, loadForwards, migrationInProgress, refuseRunning } from "./migrations.js";
import { deleteValue, lockSegmentValues, tryLockSegmentValues, writeValue } from "./steps.js";
import type { ChangeContext, JsonValue, PreferenceDefinition, PreferenceState, PreferenceType } from "./types.js";
import { validateValue } from "./validate.js";

/**
 * Where a value comes from. `user`: a stored value in a `user`-scope segment. `project`: a stored value in a
 * `project`-scope segment. `default`: the definition's default.
 */
export type Source = "user" | "project" | "default";

export interface PreferenceMeta {
  deprecated?: Deprecation;
  /** A stored override exists but no longer fits the current definition, so the default is served instead. */
  invalid_override?: true;
  /**
   * The stored override fits the definition but is not one of the options on offer now. It is still served: a read
   * never drops a stored value because the options changed. A write that keeps it passes. A write that adds a value
   * that is not on offer fails with `not_offered`.
   */
  not_offered?: true;
  /** This key is a live alias left by a rename: the current key of the preference it serves. */
  alias_of?: string;
}

export interface ResolvedSegment {
  values: Record<string, JsonValue>;
  sources: Record<string, Source>;
  /** Only keys that have something to say. */
  meta: Record<string, PreferenceMeta>;
  /** Goes up by one on each write to this segment's values. `If-Match` compares it. 0 before the first write. */
  revision: number;
}

export interface SegmentAddress {
  project: string;
  segment: string;
  /** Required for a `user` segment, refused for a `project` segment. */
  userId?: string;
  now?: () => number;
}

export interface ResolveInput extends SegmentAddress {
  /** True: create the user on first read and keep last_seen_at current. False: never write. */
  register: boolean;
}

export interface WriteInput extends SegmentAddress {
  set?: Record<string, unknown>;
  unset?: string[];
  /** The revision the caller last read. The write fails with `revision_mismatch` when the segment has moved on. */
  ifMatch?: number;
  /**
   * Runs these options functions now and stores their results. A write that would refuse a new value as not on offer
   * calls it once, outside the transaction, for each function that may run now (`refreshWorthy`: at most once a
   * minute), then tries the write once more. Without it, the write refuses at once. The HTTP layer passes the
   * function engine's refresh: the domain runs no code.
   */
  refreshOptions?: (refs: readonly FunctionRef[]) => Promise<void>;
}

/**
 * A write that would refuse a new value as not on offer runs the options function once first, at most once in this
 * many milliseconds per function, counted from the last run (a success or a failure, whoever started it).
 */
export const OPTIONS_REFRESH_AGE_MS = 60_000;

/**
 * True when a refused write may run the options function: it has never run, or its last run (a success or a failure)
 * ended at least `OPTIONS_REFRESH_AGE_MS` ago. So a client that keeps writing a value that is not on offer starts at
 * most one run a minute, also while the function keeps failing.
 */
function refreshWorthy(state: Pick<FunctionState, "lastRunAt">, now: number): boolean {
  return state.lastRunAt === null || now - state.lastRunAt >= OPTIONS_REFRESH_AGE_MS;
}

/** A write refused with `not_offered`. `refresh` lists the options functions that one refresh may change. */
class NotOfferedError extends PrefbaseError {
  constructor(
    key: string,
    readonly refresh: FunctionRef[],
  ) {
    super(notOffered(key));
  }
}

/**
 * Runs a write. When it refuses a value as not on offer and a refresh may change the options, it refreshes those
 * options functions and tries the write once more. The first try rolled back, so the second one starts clean.
 */
async function withOptionsRefresh(input: WriteInput, write: () => Promise<ResolvedSegment>): Promise<ResolvedSegment> {
  try {
    return await write();
  } catch (err) {
    if (!(err instanceof NotOfferedError) || err.refresh.length === 0 || input.refreshOptions === undefined) throw err;
    await input.refreshOptions(err.refresh);
    return write();
  }
}

/**
 * The part of a written value that must be on offer, by canonical JSON: for a list, the items that the stored list
 * does not hold; for a map, the entries whose key the stored map does not hold; for a scalar, the value unless it is
 * the stored one. Undefined when the write adds nothing. A stored text that is not JSON holds nothing.
 */
function addedPart(def: PreferenceDefinition, value: unknown, storedJson: string | undefined): unknown {
  let stored: unknown;
  try {
    stored = storedJson === undefined ? undefined : JSON.parse(storedJson);
  } catch {
    stored = undefined;
  }
  if (def.type === "list" && Array.isArray(value)) {
    const kept = new Set(Array.isArray(stored) ? stored.map((v) => canonicalJson(v)) : []);
    const added = value.filter((v) => !kept.has(canonicalJson(v)));
    return added.length === 0 ? undefined : added;
  }
  if (def.type === "map" && isPlainObject(value)) {
    // A key that the stored map holds passes with any value: the value follows the element and the constraints only.
    const kept = isPlainObject(stored) ? stored : {};
    const added = Object.fromEntries(Object.entries(value).filter(([k]) => !Object.hasOwn(kept, k)));
    return Object.keys(added).length === 0 ? undefined : added;
  }
  return stored !== undefined && canonicalJson(stored) === canonicalJson(value) ? undefined : value;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** last_seen_at is written at most once in this many milliseconds. */
export const LAST_SEEN_INTERVAL_MS = 60_000;
const MAX_USER_ID = 256;

/** Whose values: one user's, the project's (a project-scope segment), or an unknown user's (defaults only). */
type Owner = { kind: "user"; appUserId: string } | { kind: "project" } | { kind: "unknown" };

/**
 * Reads a segment for a user, or for the project: each `public` or `deprecated` preference's stored override when it
 * still fits the current definition, else its default. It never throws because of a stored value.
 */
export async function resolveSegment(q: Queryable, input: ResolveInput): Promise<ResolvedSegment> {
  return (await resolveSegmentRead(q, input)).resolved;
}

/**
 * `resolveSegment`, and the ids of the preferences it served, for `recordRead`. They come from the read itself, so
 * naming them costs no statement. A preference served under its live alias counts once. `due` lists the functions
 * whose refresh is due: the caller starts them in the background, and the read never waits for one.
 */
export async function resolveSegmentRead(q: Queryable, input: ResolveInput): Promise<{ resolved: ResolvedSegment; preferenceIds: string[]; due: FunctionRef[] }> {
  const t = (input.now ?? Date.now)();
  const { segment, userId } = await locate(q, input, t);
  let owner: Owner = { kind: "project" };
  if (userId !== null) {
    const appUserId = input.register ? await registerUser(q, segment.project_id, userId, t) : await findUser(q, segment.project_id, userId);
    owner = appUserId === null ? { kind: "unknown" } : { kind: "user", appUserId };
  }
  return readSegment(q, segment, owner, t);
}

/** Why a reader sees a value. */
export interface Explanation {
  key: string;
  state: PreferenceState;
  type: PreferenceType;
  default: JsonValue;
  /** The stored override as stored. Null when nothing is stored, or when the stored text is not valid JSON. */
  stored: JsonValue | null;
  /** Whether the stored override fits the current definition. Null when nothing is stored. */
  storedValid: boolean | null;
  /** What a read serves: the same value and source as `resolveSegment`. */
  value: JsonValue;
  source: Source;
  /** Set when `key` is a live alias left by a rename: the current key of the preference that is explained. */
  aliasOf?: string;
  /** Only for a preference with functions: where each function's served result comes from, its age and its error. */
  functions?: { options?: FunctionExplanation; default?: FunctionExplanation };
}

/** One function in an explanation. */
export interface FunctionExplanation {
  source: FunctionSource;
  fetchedAt: number | null;
  /** How old the served result is, in milliseconds. Null when the fallback is served. */
  ageMs: number | null;
  stale: boolean;
  /** The code of the last failed run, or null. */
  error: string | null;
}

/**
 * Explains one served preference of a segment for a user, or for the project: the stored override, whether it still
 * fits the current definition, and the value and source a read gives. It never registers a user and never writes.
 * A live alias key explains the preference it points to, with `key` as asked and `aliasOf` as the current key.
 * A draft, a retired preference, an ended alias and an unknown key fail with `preference_not_found`.
 */
export async function explainValue(q: Queryable, input: SegmentAddress & { key: string }): Promise<Explanation> {
  const t = (input.now ?? Date.now)();
  const { segment, userId } = await locate(q, input, t);
  const served = await loadPreferences(q, { projectId: segment.project_id, segmentId: segment.id, states: SERVED_STATES });
  let pref = served.find((p) => p.key === input.key);
  let aliasOf: string | undefined;
  if (!pref) {
    // A key that is a preference wins over an alias, as in `readSegment`.
    const alias = (await liveAliases(q, segment.id, t)).find((a) => a.old_key === input.key);
    pref = alias === undefined ? undefined : served.find((p) => p.id === alias.preference_id);
    aliasOf = pref?.key;
  }
  if (!pref) {
    throw new PrefbaseError({
      code: "preference_not_found",
      status: 404,
      message: "the segment serves no preference with this key",
      hint: "read the project's definitions for the keys of this segment",
      key: input.key,
    });
  }
  let rows: { value_json: string }[] = [];
  if (userId === null) {
    rows = await q.query("SELECT value_json FROM value WHERE preference_id = ? AND app_user_id IS NULL", [pref.id]);
  } else {
    const appUserId = await findUser(q, segment.project_id, userId);
    if (appUserId !== null) rows = await q.query("SELECT value_json FROM value WHERE preference_id = ? AND app_user_id = ?", [pref.id, appUserId]);
  }

  const fn = (await loadFunctionStates(q, [pref], t)).states.get(pref.id);
  const one = resolveOne(pref, rows[0]?.value_json, fn, segment.scope);
  const explained: Explanation = {
    key: input.key,
    state: pref.state,
    type: pref.definition.type,
    default: pref.definition.default,
    ...(aliasOf !== undefined ? { aliasOf } : {}),
    stored: one.stored,
    storedValid: one.storedValid,
    value: one.value,
    source: one.source,
  };
  if (fn !== undefined) {
    const describe = (s: FunctionState): FunctionExplanation => ({ source: s.source, fetchedAt: s.fetchedAt, ageMs: s.fetchedAt === null ? null : t - s.fetchedAt, stale: s.stale, error: s.error });
    explained.functions = { ...(fn.options ? { options: describe(fn.options) } : {}), ...(fn.default ? { default: describe(fn.default) } : {}) };
  }
  return explained;
}

/** A preference's served value from its stored override, its function results and its definition. */
interface Resolved {
  value: JsonValue;
  source: Source;
  meta: PreferenceMeta;
  /** The stored override, for explain: null when there is none or it is not valid JSON. */
  stored: JsonValue | null;
  storedValid: boolean | null;
}

/**
 * The value a read serves: the stored override when it fits the definition, else the default function's result,
 * else the static default. A stored override that is no longer on offer is still served, marked `not_offered`.
 */
function resolveOne(pref: LoadedPreference, stored: string | undefined, fn: FunctionStates | undefined, scope: SegmentRow["scope"]): Resolved {
  const meta: PreferenceMeta = {};
  if (pref.deprecated) meta.deprecated = pref.deprecated;
  const fallback = defaultOf(pref, fn);
  if (stored === undefined) return { value: fallback, source: "default", meta, stored: null, storedValid: null };
  const parsed = parseStored(stored);
  if (!parsed.ok || validateValue(pref.definition, parsed.value) !== null) {
    meta.invalid_override = true;
    return { value: fallback, source: "default", meta, stored: parsed.ok ? parsed.value : null, storedValid: false };
  }
  if (fn?.options !== undefined && !isOffered(pref.definition, parsed.value, fn.options.items.map((i) => i.value))) meta.not_offered = true;
  return { value: parsed.value, source: scope === "project" ? "project" : "user", meta, stored: parsed.value, storedValid: true };
}

/** The default function's result when there is one that fits the definition, else the static default. */
function defaultOf(pref: LoadedPreference, fn: FunctionStates | undefined): JsonValue {
  const value = fn?.default?.value;
  return value !== undefined && validateValue(pref.definition, value) === null ? value : pref.definition.default;
}

/**
 * Sets and unsets values of a segment in one transaction, bumps the segment's revision, registers the user and
 * returns the segment as it reads after the write. Any refused key fails the whole write.
 */
export async function setValues(db: Db, input: WriteInput): Promise<ResolvedSegment> {
  checkWriteShape(input.set ?? {}, input.unset ?? [], input.ifMatch);
  return withOptionsRefresh(input, () => db.transaction((tx) => setValuesIn(tx, input)));
}

/**
 * An admin's write (`/api/admin`). It is `setValues` with two differences:
 * - It never registers a user. An unknown user fails with `user_not_found`, so a typo creates no user, and
 *   `last_seen_at` stays as it is: an admin is not the app seeing the user.
 * - It writes the audit row `values.update` in the same transaction, with the segment and the keys. For a
 *   project-scope segment the row also holds each key's value before and after. A user's values never reach it.
 */
export async function adminSetValues(db: Db, input: WriteInput, ctx: ChangeContext): Promise<ResolvedSegment> {
  checkWriteShape(input.set ?? {}, input.unset ?? [], input.ifMatch);
  return withOptionsRefresh(input, () => db.transaction((tx) => setValuesIn(tx, { ...input, now: ctx.now ?? input.now }, ctx)));
}

/** The steps of a value write, inside the caller's transaction. `admin` makes it an admin's write (`adminSetValues`). */
async function setValuesIn(tx: Queryable, input: WriteInput, admin?: ChangeContext): Promise<ResolvedSegment> {
  const set = input.set ?? {};
  const unset = input.unset ?? [];
  const t = (input.now ?? Date.now)();
  const { segment, userId } = await locate(tx, input, t);
  // Postgres: a change of this segment's stored values (a migration, an undo, a replace) waits for this write, and this
  // write waits for one that runs. Taken before any definition is read, so the write checks against the current one.
  await lockSegmentValues(tx, [segment.id], "shared");
  let owner: Owner = { kind: "project" };
  if (userId !== null) {
    const appUserId = admin === undefined ? await registerUser(tx, segment.project_id, userId, t) : await findUser(tx, segment.project_id, userId);
    if (appUserId === null) {
      throw new PrefbaseError({
        code: "user_not_found",
        status: 404,
        message: "the project has no user with this id",
        hint: "check the user id: a user appears when an app first reads their values, and an admin write never creates one",
      });
    }
    owner = { kind: "user", appUserId };
  }

  // Bump first: on Postgres the row lock this takes makes every other write to this segment wait until commit.
  const revision = await bumpRevision(tx, segment.id, owner, t);
  if (input.ifMatch !== undefined && input.ifMatch !== revision - 1) {
    throw new PrefbaseError({
      code: "revision_mismatch",
      status: 412,
      message: "the segment changed since the revision the caller read",
      hint: "read the segment again, then retry the write with its revision",
      expected: `revision ${revision - 1}`,
    });
  }
  // The values before the write, for the audit row of an admin's write to a project-scope segment. Read after the
  // bump, so on Postgres no other write lands in between.
  const before = admin !== undefined && owner.kind === "project" ? (await readSegment(tx, segment, owner, t)).resolved : undefined;

  const loaded = await loadPreferences(tx, { projectId: segment.project_id, segmentId: segment.id, states: ALL_STATES });
  const prefs = new Map(loaded.map((p) => [p.key, p]));
  const byId = new Map(loaded.map((p) => [p.id, p]));
  // A live alias left by a rename writes the preference it points to. An ended alias is an unknown key.
  const aliases = new Map((await liveAliases(tx, segment.id, t)).map((a) => [a.old_key, a.preference_id]));
  // Which key of the request named each preference, so a key and its alias cannot both be in one write.
  const named = new Map<string, string>();
  const writable = (key: string) => {
    const aliasOf = aliases.get(key);
    const pref = prefs.get(key) ?? (aliasOf === undefined ? undefined : byId.get(aliasOf));
    if (!pref) {
      throw new PrefbaseError({
        code: "unknown_preference",
        status: 422,
        message: `${key}: the segment has no preference with this key`,
        hint: "read the project's definitions for the keys of this segment",
        key,
      });
    }
    if (pref.state === "draft") {
      throw new PrefbaseError({
        code: "preference_draft",
        status: 409,
        message: `${key}: the preference is a draft, so it cannot be written yet`,
        hint: "publish the preference first",
        key,
      });
    }
    if (pref.state === "retired") {
      throw new PrefbaseError({
        code: "preference_retired",
        status: 410,
        message: `${key}: the preference is retired`,
        hint: "stop writing this key: read the project's definitions for its replacement",
        key,
      });
    }
    const other = named.get(pref.id);
    if (other !== undefined) {
      throw new PrefbaseError({
        code: "invalid_request",
        status: 400,
        message: `${other} and ${key} name the same preference: one is an alias of the other`,
        hint: "send the preference once, under its current key",
        key,
      });
    }
    named.set(pref.id, key);
    return pref;
  };

  // The options on offer now (a fresh or stale result, or the fallback), for each preference with an options function,
  // and the owner's stored value of each: a write must offer only what it adds to the stored value.
  const withOptions = loaded.filter((p) => p.definition.functions?.options !== undefined);
  const offered = (await loadFunctionStates(tx, withOptions, t)).states;
  const stored = await storedValues(
    tx,
    withOptions.map((p) => p.id),
    owner.kind === "user" ? owner.appUserId : null,
  );
  const refused: { key: string; ref: FunctionRef | null }[] = [];
  const writes = Object.entries(set).map(([key, value]) => {
    const pref = writable(key);
    const err = validateValue(pref.definition, value, key);
    if (err !== null) throw err;
    const options = offered.get(pref.id)?.options;
    const added = options === undefined ? undefined : addedPart(pref.definition, value, stored.get(pref.id));
    if (options !== undefined && added !== undefined && !isOffered(pref.definition, added, options.items.map((i) => i.value))) {
      refused.push({ key, ref: refreshWorthy(options, t) ? { preferenceId: pref.id, version: pref.version, kind: "options" } : null });
    }
    return { pref, json: JSON.stringify(value) };
  });
  const first = refused[0];
  if (first !== undefined) {
    throw new NotOfferedError(
      first.key,
      refused.flatMap((r) => (r.ref === null ? [] : [r.ref])),
    );
  }
  const removals = unset.map(writable);

  // A preference that a replace took over forwards each write to its replacement ("Replace" in the upstream design notes).
  const keyOf = new Map(named);
  const forwards = await loadForwards(tx, [...keyOf.keys()]);
  for (const f of forwards.values()) {
    keyOf.set(f.targetId, f.targetKey);
    if (f.targetSegmentId !== segment.id && !(await tryLockSegmentValues(tx, f.targetSegmentId))) throw migrationInProgress(f.targetKey);
  }
  await refuseRunning(tx, keyOf);

  const appUserId = owner.kind === "user" ? owner.appUserId : null;
  for (const { pref, json } of writes) await writeValue(tx, { preferenceId: pref.id, appUserId, json, version: pref.version, at: t });
  for (const pref of removals) await deleteValue(tx, pref.id, appUserId);
  for (const { pref, json } of writes) {
    const f = forwards.get(pref.id);
    // A write that names the replacement itself wins over the forwarded one.
    if (f === undefined || named.has(f.targetId)) continue;
    const converted = convertValue(f.converter, json, f.definition);
    if (converted.outcome === "failed") throw forwardFailed(named.get(pref.id) ?? pref.key, f.targetKey);
    if (converted.value === undefined) await deleteValue(tx, f.targetId, appUserId);
    else await writeValue(tx, { preferenceId: f.targetId, appUserId, json: JSON.stringify(converted.value), version: f.version, at: t });
  }
  for (const pref of removals) {
    const f = forwards.get(pref.id);
    if (f !== undefined && !named.has(f.targetId)) await deleteValue(tx, f.targetId, appUserId);
  }

  const after = (await readSegment(tx, segment, owner, t)).resolved;
  if (admin !== undefined) {
    // The keys as the request named them (an alias key included): `values` of a read holds alias keys too.
    const keys = [...Object.keys(set), ...unset];
    const pick = (values: Record<string, JsonValue>) => Object.fromEntries(keys.map((k) => [k, values[k] ?? null]));
    await writeAudit(tx, {
      actor: admin.actor,
      action: "values.update",
      projectId: segment.project_id,
      targetKind: "segment",
      targetId: segment.id,
      ...(before !== undefined ? { before: { segment: segment.key, values: pick(before.values) } } : {}),
      after: { segment: segment.key, scope: segment.scope, set: Object.keys(set), unset, ...(before !== undefined ? { values: pick(after.values) } : {}) },
      at: t,
    });
  }
  return after;
}

/** The stored text of each of these preferences for one owner: a user, or the project (null). One statement, none without ids. */
async function storedValues(q: Queryable, preferenceIds: string[], appUserId: string | null): Promise<Map<string, string>> {
  if (preferenceIds.length === 0) return new Map();
  const ids = preferenceIds.map(() => "?").join(", ");
  const rows =
    appUserId === null
      ? await q.query<{ preference_id: string; value_json: string }>(`SELECT preference_id, value_json FROM value WHERE preference_id IN (${ids}) AND app_user_id IS NULL`, preferenceIds)
      : await q.query<{ preference_id: string; value_json: string }>(`SELECT preference_id, value_json FROM value WHERE preference_id IN (${ids}) AND app_user_id = ?`, [...preferenceIds, appUserId]);
  return new Map(rows.map((r) => [r.preference_id, r.value_json]));
}

/**
 * Finds the project and segment (a live segment alias finds the renamed segment), and checks that a user is given
 * exactly when the segment is per user.
 */
async function locate(
  q: Queryable,
  address: SegmentAddress,
  now: number = (address.now ?? Date.now)(),
): Promise<{ segment: SegmentRow; userId: string | null }> {
  const project = await getProject(q, address.project);
  const segment = await getSegmentOrAlias(q, project.id, address.segment, now);
  if (segment.scope === "project") {
    if (address.userId !== undefined) {
      throw new PrefbaseError({
        code: "user_not_allowed",
        status: 400,
        message: "this segment has one set of values for the whole project, so it takes no user",
        hint: "leave out the user id for a project-scope segment",
      });
    }
    return { segment, userId: null };
  }
  if (address.userId === undefined) {
    throw new PrefbaseError({
      code: "user_required",
      status: 400,
      message: "this segment has values per user, so it needs a user id",
      hint: "send the id of the user whose values to read or write",
    });
  }
  // Postgres cannot store a NUL character in text, so both databases refuse it.
  if (typeof address.userId !== "string" || address.userId.length === 0 || address.userId.length > MAX_USER_ID || address.userId.includes("\u0000")) {
    throw new PrefbaseError({
      code: "invalid_user_id",
      status: 422,
      message: `a user id is a string of 1 to ${MAX_USER_ID} characters, with no NUL character`,
      hint: "send the calling app's own id for the user",
      expected: `a string of 1 to ${MAX_USER_ID} characters, with no NUL character`,
    });
  }
  return { segment, userId: address.userId };
}

function checkWriteShape(set: unknown, unset: unknown, ifMatch: unknown): void {
  const bad = (message: string, hint: string) => new PrefbaseError({ code: "invalid_request", status: 400, message, hint });
  if (typeof set !== "object" || set === null || Array.isArray(set)) throw bad("set is an object of key to value", "send set as { <key>: <value> }");
  if (!Array.isArray(unset) || !unset.every((k) => typeof k === "string")) throw bad("unset is a list of keys", 'send unset as ["<key>", ...]');
  if (Object.keys(set).length === 0 && unset.length === 0) throw bad("the write changes nothing", "send at least one key in set or unset");
  const both = unset.find((k) => Object.hasOwn(set, k));
  if (both !== undefined) throw bad(`${both} is in both set and unset`, "put each key in set or in unset, not both");
  if (new Set(unset).size !== unset.length) throw bad("unset lists a key twice", "list each key once");
  if (ifMatch !== undefined && !Number.isSafeInteger(ifMatch)) throw bad("ifMatch is a whole number", "send the revision from the last read");
}

/** The user's row id, or null when the project has never seen this user. */
async function findUser(q: Queryable, projectId: string, userId: string): Promise<string | null> {
  const [row] = await q.query<{ id: string }>("SELECT id FROM app_user WHERE project_id = ? AND user_id = ?", [projectId, userId]);
  return row?.id ?? null;
}

/**
 * Creates the user on first sight and moves last_seen_at forward when it is at least a minute old.
 * Both writes are conditional, so two calls at the same time make one row and one update.
 */
async function registerUser(q: Queryable, projectId: string, userId: string, now: number): Promise<string> {
  const select = () =>
    q.query<{ id: string; last_seen_at: number }>("SELECT id, last_seen_at FROM app_user WHERE project_id = ? AND user_id = ?", [projectId, userId]);
  let [row] = await select();
  if (!row) {
    await q.run(
      "INSERT INTO app_user (id, project_id, user_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, user_id) DO NOTHING",
      [uuidv7(now), projectId, userId, now, now],
    );
    [row] = await select();
    if (!row) throw new Error("app_user row missing right after its insert");
    return row.id;
  }
  const stale = now - LAST_SEEN_INTERVAL_MS;
  if (row.last_seen_at <= stale) {
    await q.run("UPDATE app_user SET last_seen_at = ? WHERE id = ? AND last_seen_at <= ?", [now, row.id, stale]);
  }
  return row.id;
}

/** Adds one to the segment's revision, creating the row at 1, and returns the new revision. */
async function bumpRevision(q: Queryable, segmentId: string, owner: Owner, now: number): Promise<number> {
  const rows =
    owner.kind === "user"
      ? await q.query<{ revision: number }>(
          `INSERT INTO segment_revision (id, segment_id, app_user_id, revision, updated_at) VALUES (?, ?, ?, 1, ?)
           ON CONFLICT (app_user_id, segment_id) WHERE app_user_id IS NOT NULL
           DO UPDATE SET revision = segment_revision.revision + 1, updated_at = excluded.updated_at
           RETURNING revision`,
          [uuidv7(now), segmentId, owner.appUserId, now],
        )
      : await q.query<{ revision: number }>(
          `INSERT INTO segment_revision (id, segment_id, app_user_id, revision, updated_at) VALUES (?, ?, NULL, 1, ?)
           ON CONFLICT (segment_id) WHERE app_user_id IS NULL
           DO UPDATE SET revision = segment_revision.revision + 1, updated_at = excluded.updated_at
           RETURNING revision`,
          [uuidv7(now), segmentId, now],
        );
  const revision = rows[0]?.revision;
  if (revision === undefined) throw new Error("segment_revision upsert returned no row");
  return revision;
}

async function readSegment(q: Queryable, segment: SegmentRow, owner: Owner, now: number): Promise<{ resolved: ResolvedSegment; preferenceIds: string[]; due: FunctionRef[] }> {
  // The revision is read before the values. A write that lands in between makes the revision older than the
  // values, so an If-Match with it fails safely instead of passing on values the caller never saw.
  let revision = 0;
  const overrides = new Map<string, string>();
  if (owner.kind !== "unknown") {
    const [rev] =
      owner.kind === "user"
        ? await q.query<{ revision: number }>("SELECT revision FROM segment_revision WHERE segment_id = ? AND app_user_id = ?", [segment.id, owner.appUserId])
        : await q.query<{ revision: number }>("SELECT revision FROM segment_revision WHERE segment_id = ? AND app_user_id IS NULL", [segment.id]);
    revision = rev?.revision ?? 0;
    const rows =
      owner.kind === "user"
        ? await q.query<{ preference_id: string; value_json: string }>(
            "SELECT v.preference_id, v.value_json FROM value v JOIN preference p ON p.id = v.preference_id WHERE p.segment_id = ? AND v.app_user_id = ?",
            [segment.id, owner.appUserId],
          )
        : await q.query<{ preference_id: string; value_json: string }>(
            "SELECT v.preference_id, v.value_json FROM value v JOIN preference p ON p.id = v.preference_id WHERE p.segment_id = ? AND v.app_user_id IS NULL",
            [segment.id],
          );
    for (const row of rows) overrides.set(row.preference_id, row.value_json);
  }

  const result: ResolvedSegment = { values: {}, sources: {}, meta: {}, revision };
  const served = await loadPreferences(q, { projectId: segment.project_id, segmentId: segment.id, states: SERVED_STATES });
  const { states, due } = await loadFunctionStates(q, served, now);
  for (const pref of served) {
    const { value, source, meta } = resolveOne(pref, overrides.get(pref.id), states.get(pref.id), segment.scope);
    result.values[pref.key] = value;
    result.sources[pref.key] = source;
    if (Object.keys(meta).length > 0) result.meta[pref.key] = meta;
  }

  // Each live alias of a served preference repeats its value, source and meta, and names the current key.
  const keyById = new Map(served.map((p) => [p.id, p.key]));
  for (const alias of await liveAliases(q, segment.id, now)) {
    const target = keyById.get(alias.preference_id);
    // A key that is a preference wins over an alias. The create and rename checks keep the two apart anyway.
    if (target === undefined || Object.hasOwn(result.values, alias.old_key)) continue;
    result.values[alias.old_key] = result.values[target] ?? null;
    result.sources[alias.old_key] = result.sources[target] ?? "default";
    result.meta[alias.old_key] = { ...result.meta[target], alias_of: target };
  }
  return { resolved: result, preferenceIds: served.map((p) => p.id), due };
}

function parseStored(json: string): { ok: true; value: JsonValue } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(json) as JsonValue };
  } catch {
    return { ok: false };
  }
}
