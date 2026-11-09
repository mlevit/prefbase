import { readCopy, readCopySync, readDefinitionsCopy, writeCopy, writeDefinitionsCopy, type CopyKey } from "./disk.js";
import { PrefbaseError, PrefbaseUnavailableError } from "./errors.js";
import { createTransport, NetworkError, redact, type HttpResult } from "./http.js";
import { isObject, parseDefinitions, parseState, type RawState } from "./state.js";
import type {
  Definitions,
  Deprecation,
  Explanation,
  Logger,
  OptionItem,
  Options,
  OptionValue,
  PrefbaseClient,
  PrefbaseOptions,
  SegmentHandle,
  SegmentState,
  ShippedDefinition,
  ShippedPreference,
  Source,
  UserHandle,
  Values,
  WriteOptions,
} from "./types.js";
import { checkValue } from "./validate.js";
import { warn, warnOnce } from "./warn.js";

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 2_000;
/** The most segments the SDK keeps in memory. The copies on disk are not limited. */
const MAX_MEMORY_ENTRIES = 1_000;

/** One segment of one user, or one project-scope segment: what the SDK caches and requests. */
interface Slot {
  segment: string;
  user: string | null;
  /** The request path. */
  path: string;
  /** The key of the memory cache. */
  id: string;
}

interface Entry {
  state: RawState;
  etag: string | null;
  /** When the server last confirmed this state (a 200 or a 304), in milliseconds since the epoch. */
  checkedAt: number;
}

/** A read answers with a state and whether it came from a fallback. */
interface Outcome {
  state: RawState;
  stale: boolean;
}

/**
 * Creates a Prefbase client. It does no I/O until the first call.
 * Reads fall back instead of failing: see `SegmentHandle.get`. Writes reject when the server cannot be reached.
 */
export function createPrefbase(options: PrefbaseOptions): PrefbaseClient {
  const { token, project } = options;
  if (typeof token !== "string" || token === "") throw new TypeError("prefbase: token must be a non-empty string");
  if (typeof project !== "string" || project === "") throw new TypeError("prefbase: project must be a non-empty string");
  const baseUrl = parseBaseUrl(options.url);
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new TypeError("prefbase: ttlMs must be a number of 0 or more");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("prefbase: timeoutMs must be a number above 0");
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") throw new TypeError("prefbase: there is no global fetch: pass the fetch option");
  // Every line passes through `redact`, so the token cannot reach a log, even when a server or a custom fetch repeats it.
  const sink: Logger = options.logger ?? console;
  const logger: Logger = { warn: (message) => sink.warn(redact(message, token)) };
  const cacheDir = options.cacheDir;
  const shipped = options.definition;
  const shippedSegments = compileDefinition(shipped);

  const transport = createTransport({ baseUrl, token, timeoutMs, fetch: fetchFn });
  const memory = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Outcome>>();
  /** Slots whose last read failed, so a long outage logs one warning, not one per read. */
  const failing = new Set<string>();
  /** The last disk write of each slot, so two writes of one copy cannot finish out of order. */
  const diskQueue = new Map<string, Promise<void>>();
  /** Goes up on every write and every invalidate. A read that began earlier does not fill the cache. */
  let generation = 0;
  /** The last definitions the server sent, for `options(key)`. `checkedAt` 0: a copy from disk, never fresh. */
  let definitionsEntry: { body: Definitions; checkedAt: number } | undefined;
  /** The definitions request in flight, so callers that ask at the same time share it. */
  let definitionsFlight: Promise<Definitions> | undefined;
  /** The last definitions request failed, so a long outage logs one warning. */
  let definitionsFailing = false;

  const projectPath = `/api/v1/projects/${encodeURIComponent(project)}`;

  // ---- Slots and handles -----------------------------------------------------------------------------------

  function slot(segment: string, user: string | null): Slot {
    if (typeof segment !== "string" || segment === "") throw new TypeError("prefbase: the segment name must be a non-empty string");
    const seg = encodeURIComponent(segment);
    return {
      segment,
      user,
      path: user === null ? `${projectPath}/segments/${seg}` : `${projectPath}/users/${encodeURIComponent(user)}/segments/${seg}`,
      id: JSON.stringify([user, segment]),
    };
  }

  function handle<V extends object>(s: Slot): SegmentHandle<V> {
    const as = (state: SegmentState): SegmentState<V> => state as unknown as SegmentState<V>;
    return {
      get: async () => as(await read(s, false)),
      refresh: async () => {
        try {
          const state = await read(s, true);
          return state.stale ? null : as(state);
        } catch {
          return null;
        }
      },
      set: async (patch, opts) => as(await write(s, { set: patch }, opts)),
      unset: async (...keys) => as(await write(s, { unset: keys })),
      reset: async (key) => as(await write(s, { unset: [key] })),
      update: async (change, opts) => as(await write(s, change, opts)),
      explain: (key) => explain(s, key),
      options: (key) => readOptions(s, key),
      getSync: () => {
        const state = readSync(s);
        return state === null ? null : as(state);
      },
    };
  }

  // ---- Reads -----------------------------------------------------------------------------------------------

  /** True when the entry is younger than the TTL. A negative age means the clock went back: not fresh. */
  function isFresh(entry: { checkedAt: number }): boolean {
    const age = Date.now() - entry.checkedAt;
    return age >= 0 && age < ttlMs;
  }

  /** `force` skips the TTL check and asks the server now (with the stored ETag, so an unchanged state costs a 304). */
  async function read(s: Slot, force: boolean): Promise<SegmentState> {
    const entry = memory.get(s.id);
    if (!force && entry !== undefined && isFresh(entry)) return finalize(s, entry.state, false);
    // Callers that ask at the same time share one request.
    let flight = inflight.get(s.id);
    if (flight === undefined) {
      flight = fetchSegment(s, entry).finally(() => inflight.delete(s.id));
      inflight.set(s.id, flight);
    }
    const outcome = await flight;
    return finalize(s, outcome.state, outcome.stale);
  }

  async function fetchSegment(s: Slot, entry: Entry | undefined): Promise<Outcome> {
    const started = generation;
    let result: HttpResult;
    try {
      // With a stored ETag the request is conditional. The server hashes what the reader gets, so a 304 means the
      // stored state is still right, even when only a default changed.
      result = await transport.request("GET", s.path, entry?.etag ? { headers: { "If-None-Match": entry.etag } } : {});
    } catch (error) {
      return fallback(s, entry, error instanceof NetworkError ? error.reason : "the request failed");
    }

    if (result.status === 304 && entry !== undefined) {
      entry.checkedAt = Date.now();
      failing.delete(s.id);
      return { state: entry.state, stale: false };
    }
    const state = result.status === 200 ? parseState(result.json) : null;
    if (state === null) return fallback(s, entry, describeStatus(result, token));

    failing.delete(s.id);
    if (generation === started) {
      remember(s, { state, etag: result.etag, checkedAt: Date.now() });
      await persist(s, state);
    }
    return { state, stale: false };
  }

  /** Puts an entry in memory. The oldest entry goes when there are more than MAX_MEMORY_ENTRIES, so many users cannot fill the memory. */
  function remember(s: Slot, entry: Entry): void {
    memory.delete(s.id);
    memory.set(s.id, entry);
    if (memory.size > MAX_MEMORY_ENTRIES) {
      const oldest = memory.keys().next();
      if (oldest.done !== true) memory.delete(oldest.value);
    }
  }

  /** The server gave no usable answer. Use the copy in memory (even expired), then the disk, then the shipped defaults. */
  async function fallback(s: Slot, entry: Entry | undefined, reason: string): Promise<Outcome> {
    if (!failing.has(s.id)) {
      failing.add(s.id);
      warn(logger, `prefbase: cannot read segment "${s.segment}" (${reason}); using a stored copy or the defaults of prefbase.json`);
    }
    if (entry !== undefined) return { state: entry.state, stale: true };
    const copy = cacheDir === undefined ? null : await readCopy(cacheDir, copyKey(s));
    if (copy !== null) return { state: copy, stale: true };
    const defaults = defaultsOf(s.segment);
    if (defaults !== null) return { state: defaults, stale: true };
    throw new PrefbaseUnavailableError(`prefbase: cannot read segment "${s.segment}" and there is no stored copy or default (${reason})`, {
      reason,
    });
  }

  /**
   * The best copy the SDK has, without waiting and without a request: the copy in memory (what `get`, `set` and
   * `refresh` stored), else the copy on disk, else the defaults of `prefbase.json`. A disk copy goes into memory as
   * an expired entry, so the next call does not read the file again. `stale` is true unless the memory copy is
   * younger than the TTL.
   */
  function readSync(s: Slot): SegmentState | null {
    try {
      let entry = memory.get(s.id);
      if (entry === undefined && cacheDir !== undefined) {
        const copy = readCopySync(cacheDir, copyKey(s));
        if (copy !== null) {
          entry = { state: copy, etag: null, checkedAt: 0 };
          remember(s, entry);
        }
      }
      if (entry !== undefined) return finalize(s, entry.state, !isFresh(entry));
      const defaults = defaultsOf(s.segment);
      return defaults === null ? null : finalize(s, defaults, true);
    } catch {
      return null;
    }
  }

  // ---- Writes ----------------------------------------------------------------------------------------------

  async function write(
    s: Slot,
    change: { set?: object; unset?: string[] },
    opts?: WriteOptions,
  ): Promise<SegmentState> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (opts?.ifRevision !== undefined) headers["If-Match"] = `"${opts.ifRevision}"`;
    let result: HttpResult;
    try {
      result = await call("PATCH", s.path, { headers, body: JSON.stringify(change) });
    } catch (error) {
      // The segment moved on, so the caller reads it again. The stored copy expires now, so that read asks the server
      // (a changed revision changes the ETag, so the answer is a 200) instead of returning the old revision.
      if (error instanceof PrefbaseError && error.status === 412) {
        generation++;
        const entry = memory.get(s.id);
        if (entry !== undefined) entry.checkedAt = 0;
      }
      throw error;
    }
    const state = parseState(result.json);
    if (state === null) {
      throw new PrefbaseUnavailableError("prefbase: the server answered a write with a body the SDK cannot read", {
        reason: "unexpected response body",
        status: result.status,
      });
    }
    generation++;
    failing.delete(s.id);
    remember(s, { state, etag: result.etag, checkedAt: Date.now() });
    await persist(s, state);
    return finalize(s, state, false);
  }

  /** A request that must succeed: a 4xx throws `PrefbaseError`, anything else but a 200 throws `PrefbaseUnavailableError`. */
  async function call(
    method: "GET" | "PATCH",
    path: string,
    init?: { headers?: Record<string, string>; body?: string },
  ): Promise<HttpResult> {
    let result: HttpResult;
    try {
      result = await transport.request(method, path, init);
    } catch (error) {
      const reason = error instanceof NetworkError ? error.reason : "the request failed";
      throw new PrefbaseUnavailableError(`prefbase: cannot reach the server (${reason})`, { reason });
    }
    if (result.status === 200) return result;
    if (result.status >= 400 && result.status < 500) throw toError(result, token);
    const reason = `the server answered ${result.status}`;
    throw new PrefbaseUnavailableError(`prefbase: ${reason}`, { reason, status: result.status });
  }

  async function explain(s: Slot, key: string): Promise<Explanation> {
    if (typeof key !== "string" || key === "") throw new TypeError("prefbase: the key must be a non-empty string");
    const result = await call("GET", `${s.path}/explain/${encodeURIComponent(key)}`);
    if (!isObject(result.json) || typeof result.json.key !== "string") {
      throw new PrefbaseUnavailableError("prefbase: the server answered explain with a body the SDK cannot read", {
        reason: "unexpected response body",
        status: result.status,
      });
    }
    return result.json as unknown as Explanation;
  }

  /**
   * Asks the server for the definitions, and keeps the answer in memory and on disk for `options`. Callers that ask
   * at the same time share one request. It rejects like `explain`.
   */
  function definitions(): Promise<Definitions> {
    definitionsFlight ??= fetchDefinitions().finally(() => (definitionsFlight = undefined));
    return definitionsFlight;
  }

  async function fetchDefinitions(): Promise<Definitions> {
    const result = await call("GET", `${projectPath}/definitions`);
    const body = parseDefinitions(result.json);
    if (body === null) {
      throw new PrefbaseUnavailableError("prefbase: the server answered definitions with a body the SDK cannot read", {
        reason: "unexpected response body",
        status: result.status,
      });
    }
    if (shipped !== undefined && body.definition_version > shipped.definition_version) {
      warnOnce(
        logger,
        `behind:${project}`,
        `prefbase: the server is at definition version ${body.definition_version} and prefbase.json is at ${shipped.definition_version}: export prefbase.json again and ship it`,
      );
    }
    definitionsFailing = false;
    definitionsEntry = { body, checkedAt: Date.now() };
    const dir = cacheDir;
    if (dir !== undefined) await queueDisk("#definitions", () => writeDefinitionsCopy(dir, project, body));
    return body;
  }

  // ---- Options ---------------------------------------------------------------------------------------------

  /**
   * The options of one preference: from definitions younger than the TTL, else from the server. When the server
   * gives no usable answer: the definitions in memory (even expired), then the copy on disk, then the fallback list of
   * `prefbase.json`. Null when the preference has no options function.
   */
  async function readOptions(s: Slot, key: string): Promise<Options | null> {
    if (typeof key !== "string" || key === "") throw new TypeError("prefbase: the key must be a non-empty string");
    if (definitionsEntry !== undefined && isFresh(definitionsEntry)) return optionsIn(definitionsEntry.body, s.segment, key, false) ?? null;
    let body: Definitions;
    try {
      body = await definitions();
    } catch (error) {
      return offlineOptions(s.segment, key, reasonOf(error));
    }
    return optionsIn(body, s.segment, key, false) ?? null;
  }

  async function offlineOptions(segment: string, key: string, reason: string): Promise<Options | null> {
    if (!definitionsFailing) {
      definitionsFailing = true;
      warn(logger, `prefbase: cannot read the definitions (${reason}); using a stored copy of the options or the fallback of prefbase.json`);
    }
    let stored = definitionsEntry?.body ?? null;
    if (stored === null && cacheDir !== undefined) {
      stored = await readDefinitionsCopy(cacheDir, project);
      // Kept in memory as an expired entry, so the next call does not read the file again.
      if (stored !== null) definitionsEntry ??= { body: stored, checkedAt: 0 };
    }
    const found = stored === null ? undefined : optionsIn(stored, segment, key, true);
    if (found !== undefined) return found;
    const fallback = shippedOptions(segment, key);
    if (fallback !== undefined) return fallback;
    throw new PrefbaseUnavailableError(`prefbase: cannot read the options of ${segment}.${key} and there is no stored copy or fallback (${reason})`, { reason });
  }

  /**
   * The fallback list of `prefbase.json`: `functions.options.fallback`, else `options.items`. Null when the file lists
   * the preference without options, undefined when it does not list the preference.
   */
  function shippedOptions(segment: string, key: string): Options | null | undefined {
    const pref = shippedSegments.get(segment)?.find((p) => p.key === key);
    if (pref === undefined) return undefined;
    const list = pref.functions?.options?.fallback ?? pref.options?.items;
    if (!Array.isArray(list)) return null;
    return { items: itemsOf(list), source: "shipped", fetchedAt: null, fallback: true, stale: true };
  }

  // ---- The copy on disk ------------------------------------------------------------------------------------

  function copyKey(s: Slot): CopyKey {
    return { project, user: s.user, segment: s.segment };
  }

  /** Saves the state as the last-known-good copy. A disk error is logged once and never fails the call. */
  async function persist(s: Slot, state: RawState): Promise<void> {
    const dir = cacheDir;
    if (dir === undefined) return;
    await queueDisk(s.id, () => writeCopy(dir, copyKey(s), state));
  }

  /** Runs one disk write after the last one of the same copy, so two writes cannot finish out of order. */
  async function queueDisk(id: string, write: () => Promise<void>): Promise<void> {
    const previous = diskQueue.get(id) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await write();
      } catch (error) {
        const code = isObject(error) && typeof error.code === "string" ? error.code : "error";
        warnOnce(logger, `disk:${project}`, `prefbase: cannot save the copy on disk in cacheDir (${code}); reads still work, but a restart will not find this copy`);
      }
    });
    diskQueue.set(id, next);
    await next;
    if (diskQueue.get(id) === next) diskQueue.delete(id);
  }

  // ---- The shipped definition ------------------------------------------------------------------------------

  /** The segment with the app's own defaults, or null when `prefbase.json` does not list the segment. */
  function defaultsOf(segment: string): RawState | null {
    const prefs = shippedSegments.get(segment);
    if (prefs === undefined) return null;
    const state: RawState = { values: {}, sources: {}, meta: {}, revision: 0 };
    for (const pref of prefs) {
      if (pref.default === undefined) continue;
      state.values[pref.key] = structuredClone(pref.default);
      state.sources[pref.key] = "default";
    }
    return state;
  }

  /**
   * Builds what the caller gets from the state the server sent (or a stored copy of it), and checks every value
   * against the app's `prefbase.json`. A value that does not fit becomes the app's default with the source
   * `incompatible`. A key the server did not send gets the app's default. A key the app does not list stays as it is.
   * A preference with an options function gets the type and constraint checks only: the options on offer change on the
   * server, so the SDK never checks a value against a list. `meta[key].not_offered` comes from the server as it is.
   */
  function finalize(s: Slot, raw: RawState, stale: boolean): SegmentState {
    const values = structuredClone(raw.values);
    const sources = { ...raw.sources } as Record<string, Source>;
    const meta = structuredClone(raw.meta);
    for (const pref of shippedSegments.get(s.segment) ?? []) {
      if (!Object.hasOwn(values, pref.key)) {
        if (pref.default !== undefined) {
          values[pref.key] = structuredClone(pref.default);
          sources[pref.key] = "default";
        }
        continue;
      }
      const problem = checkValue(pref, values[pref.key]);
      if (problem === null) continue;
      values[pref.key] = structuredClone(pref.default);
      sources[pref.key] = "incompatible";
      warnOnce(
        logger,
        `incompatible:${project}/${s.segment}/${pref.key}`,
        `prefbase: the server's value for ${s.segment}.${pref.key} does not fit prefbase.json (${problem}); using the default of prefbase.json`,
      );
    }
    for (const [key, info] of Object.entries(meta)) {
      if (info.deprecated === undefined) continue;
      warnOnce(logger, `deprecated:${project}/${s.segment}/${key}`, deprecationMessage(s.segment, key, info.deprecated));
    }
    return { values, sources, meta, revision: raw.revision, stale };
  }

  // ---- The client ------------------------------------------------------------------------------------------

  return {
    user(id: string): UserHandle {
      if (typeof id !== "string" || id === "") throw new TypeError("prefbase: the user id must be a non-empty string");
      return { segment: <V extends object = Values>(name: string) => handle<V>(slot(name, id)) };
    },
    segment: <V extends object = Values>(name: string) => handle<V>(slot(name, null)),
    definitions,
    invalidate() {
      generation++;
      memory.clear();
      definitionsEntry = undefined;
    },
  };
}

function parseBaseUrl(url: unknown): string {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    // The message does not repeat the URL, because it can hold a password.
    throw new TypeError("prefbase: url must be an http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new TypeError("prefbase: url must be an http or https URL");
  return parsed.toString().replace(/\/+$/, "");
}

/** Indexes the shipped definition by segment key, and refuses a file that is not shaped like one. */
function compileDefinition(def: ShippedDefinition | undefined): Map<string, ShippedPreference[]> {
  const segments = new Map<string, ShippedPreference[]>();
  if (def === undefined) return segments;
  const file: unknown = def;
  if (!isObject(file) || !Array.isArray(file.segments)) return badDefinition("it needs a segments list");
  if (typeof file.definition_version !== "number") return badDefinition("it needs a definition_version number");
  for (const [i, segment] of (file.segments as unknown[]).entries()) {
    if (!isObject(segment) || typeof segment.key !== "string" || !Array.isArray(segment.preferences)) {
      return badDefinition(`segments[${i}] needs a key and a preferences list`);
    }
    for (const [j, pref] of (segment.preferences as unknown[]).entries()) {
      if (!isObject(pref) || typeof pref.key !== "string" || typeof pref.type !== "string") {
        return badDefinition(`segments[${i}].preferences[${j}] needs a key and a type`);
      }
    }
    segments.set(segment.key, segment.preferences as ShippedPreference[]);
  }
  return segments;
}

function badDefinition(problem: string): never {
  throw new TypeError(`prefbase: the definition is not a prefbase.json: ${problem}`);
}

/** Turns a 4xx answer into a `PrefbaseError`. Every text from the server loses the token, in case the server repeats it. */
function toError(result: HttpResult, token: string): PrefbaseError {
  const body = isObject(result.json) ? result.json : {};
  const text = (v: unknown): string | undefined => (typeof v === "string" ? redact(v, token) : undefined);
  const code = text(body.code) ?? `http_${result.status}`;
  const key = text(body.key);
  const expected = text(body.expected);
  const hint = text(body.hint);
  return new PrefbaseError({
    message: text(body.error) ?? `the server answered ${result.status}`,
    status: result.status,
    code,
    ...(key !== undefined ? { key } : {}),
    ...(expected !== undefined ? { expected } : {}),
    ...(hint !== undefined ? { hint } : {}),
  });
}

/**
 * The options of one preference in a definitions body. Undefined when the body does not list the preference, null
 * when it lists it without options. `offline`: the body is a stored copy, so the list may be out of date.
 */
function optionsIn(body: Definitions, segment: string, key: string, offline: boolean): Options | null | undefined {
  // A copy from disk may be damaged, so each level is checked before it is read.
  const seg: unknown = (body.segments as unknown[]).find((s) => isObject(s) && s.key === segment);
  const prefs: unknown[] = isObject(seg) && Array.isArray(seg.preferences) ? (seg.preferences as unknown[]) : [];
  const pref = prefs.find((p) => isObject(p) && p.key === key);
  if (!isObject(pref)) return undefined;
  const o: unknown = pref.options;
  if (!isObject(o) || !Array.isArray(o.items) || typeof o.source !== "string") return null;
  const fetchedAt = typeof o.fetchedAt === "number" ? o.fetchedAt : null;
  return {
    items: itemsOf(o.items),
    source: o.source as Options["source"],
    fetchedAt,
    // The server sends a fetch time only with a function's result. Without one, the list is the fallback.
    fallback: fetchedAt === null,
    stale: o.stale === true || offline,
  };
}

/**
 * Each option as `{ value, label? }`. A bare scalar becomes `{ value }`. An object is always `{ value, label? }`, and its
 * `value` is a scalar or an object (an item of a list of objects). An item of another shape is left out. An object
 * value is a copy, so a caller that changes it changes nothing in the cache.
 */
function itemsOf(list: readonly unknown[]): OptionItem[] {
  const out: OptionItem[] = [];
  for (const item of list) {
    const raw: unknown = isObject(item) ? item.value : item;
    let value: OptionValue;
    if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") value = raw;
    else if (isObject(raw)) value = structuredClone(raw) as OptionValue;
    else continue;
    const label = isObject(item) && typeof item.label === "string" ? item.label : undefined;
    out.push(label === undefined ? { value } : { value, label });
  }
  return out;
}

/** Why a request gave no usable answer, in one line without the token (the errors hold none). */
function reasonOf(error: unknown): string {
  if (error instanceof PrefbaseUnavailableError) return error.reason;
  if (error instanceof PrefbaseError) return `the server answered ${error.status} ${error.code}`;
  return "the request failed";
}

function describeStatus(result: HttpResult, token: string): string {
  if (result.status === 200) return "the server answered with a body the SDK cannot read";
  const code = isObject(result.json) && typeof result.json.code === "string" ? ` ${redact(result.json.code, token)}` : "";
  return `the server answered ${result.status}${code}`;
}

function deprecationMessage(segment: string, key: string, d: Deprecation): string {
  const parts: string[] = [];
  if (typeof d.sunset === "number") parts.push(`sunset ${new Date(d.sunset).toISOString().slice(0, 10)}`);
  // The server writes the replacement as "<segment>/<key>". It is text from the server, so the logger redacts it.
  if (typeof d.replacedBy === "string") parts.push(`use ${d.replacedBy}`);
  return `prefbase: ${segment}.${key} is deprecated${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
}
