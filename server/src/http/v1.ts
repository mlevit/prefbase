import { z } from "zod";
import type { Db } from "../db/types.js";
import {
  etagOfJson,
  explainValue,
  listDefinitions,
  loadFunctionStates,
  recordRead,
  resolveSegmentRead,
  setValues,
  type DefinitionListing,
  type Deprecation,
  type ElementDescriptor,
  type Explanation,
  type FunctionRef,
  type FunctionSource,
  type FunctionStates,
  type JsonValue,
  type OptionItem,
  type PreferenceState,
  type PreferenceType,
  type ResolvedSegment,
  type SegmentScope,
  type Source,
} from "../domain/index.js";
import type { Logger } from "../logger.js";
import { apiError } from "./errors.js";
import { param, type AppContext, type Routes } from "./routes.js";

export interface V1Deps {
  db: Db;
  now: () => number;
  logger: Logger;
  /** Starts the refreshes that a read finds due, in the background. */
  functions: { kick(due: readonly FunctionRef[]): void };
  /** Runs options functions now, for a write that would refuse a new value as not on offer (`WriteInput.refreshOptions`). */
  refreshOptions?: (refs: readonly FunctionRef[]) => Promise<void>;
  /** Records that a token read preferences. Tests replace it to make it fail or wait. */
  recordRead?: typeof recordRead;
  /** Gets each task that runs after its answer was built (the record of a read). Tests wait for them. */
  onBackground?: (task: Promise<void>) => void;
}

// ---- Schemas: Write checks the PATCH body. The others describe the answers in the OpenAPI document. ----

const Deprecated = z.object({
  since: z.number().describe("When it was deprecated, in milliseconds since the epoch"),
  sunset: z.number().nullable().describe("When it is due to be retired, in milliseconds since the epoch, or null"),
  replacedBy: z.string().nullable().describe('The preference that replaces it, as "<segment>/<key>", or null'),
});
const ValueSource = z.enum(["user", "project", "default"]);
/** A segment's values: the `/api/v1` answer, also used by the admin's value routes. */
export const SegmentValues = z.object({
  values: z.record(z.string(), z.unknown()).describe("The value of each served preference"),
  sources: z.record(z.string(), ValueSource).describe("Where each value comes from"),
  meta: z
    .record(
      z.string(),
      z.object({
        deprecated: Deprecated.optional(),
        invalid_override: z.literal(true).optional(),
        not_offered: z
          .literal(true)
          .optional()
          .describe("The stored value fits the definition but is not one of the options on offer now. It is still served. A write that keeps it passes, and a write that adds a value that is not on offer fails"),
        alias_of: z.string().optional().describe("Set on an old key that a rename left behind: the preference's current key"),
      }),
    )
    .describe("Only the keys that have something to say"),
  revision: z.number().int().describe('Goes up by one on each write. Send it back as If-Match: "<revision>".'),
});
const FunctionSourceEnum = z
  .enum(["function", "fallback", "function_error"])
  .describe("function: the function's result. function_error: its last run failed, so the last good result or the fallback is served. fallback: no run has finished yet");
const FunctionExplain = z.object({
  source: FunctionSourceEnum,
  fetchedAt: z.number().nullable().describe("When the served result was made, in milliseconds since the epoch. Null while the fallback is served"),
  ageMs: z.number().nullable().describe("How old the served result is"),
  stale: z.boolean().describe("The result is past its TTL, or its last run failed. A refresh is due or running"),
  error: z.string().nullable().describe("The code of the last failed run, or null"),
});
/** One option's value: a whole scalar, a list's item (a scalar or an object) or a map's key. */
const OptionValue = z
  .union([z.string(), z.number(), z.boolean(), z.record(z.string(), z.unknown())])
  .describe("int, double, string or bool: a whole value. A list: one item, a scalar or an object. A map: one key");
/** The options on offer for a preference with an options function. The admin definitions carry it too. */
export const Options = z
  .object({
    items: z.array(z.object({ value: OptionValue, label: z.string().optional() })),
    source: FunctionSourceEnum,
    fetchedAt: z.number().nullable(),
    stale: z.boolean(),
  })
  .describe(
    "Only for a preference with an options function: what a write may add now. A scalar is one of them. Each item that a write adds to a list is one of them, and so is each key that a write adds to a map",
  );
const Write = z.strictObject({
  set: z.record(z.string(), z.unknown()).optional().describe("Each key to set, with its new value"),
  unset: z.array(z.string()).optional().describe("Each key whose stored value to remove, so the default comes back"),
});
const Explain = z.object({
  key: z.string(),
  state: z.enum(["public", "deprecated"]),
  type: z.string(),
  default: z.unknown(),
  stored: z.unknown().describe("The stored value, or null when nothing is stored"),
  stored_valid: z.boolean().nullable().describe("Whether the stored value fits the current definition. Null when nothing is stored."),
  value: z.unknown().describe("What a read serves"),
  source: ValueSource,
  alias_of: z.string().optional().describe("Set when key is an old key that a rename left behind: the preference's current key"),
  functions: z
    .object({ options: FunctionExplain.optional(), default: FunctionExplain.optional() })
    .optional()
    .describe("Only for a preference with functions: where each function's served result comes from, its age and its last error"),
});
const Definitions = z.object({
  definition_version: z.number().int().describe("Goes up by one on each published definition change"),
  segments: z.array(
    z.object({
      key: z.string(),
      scope: z.enum(["user", "project"]),
      preferences: z.array(
        z.object({
          key: z.string(),
          state: z.enum(["public", "deprecated"]),
          version: z.number().int(),
          type: z.string(),
          element: z.unknown().optional(),
          nullable: z.boolean(),
          default: z.unknown(),
          constraints: z.record(z.string(), z.unknown()).optional(),
          description: z.string().optional(),
          deprecated: Deprecated.optional(),
          options: Options.optional(),
        }),
      ),
    }),
  ),
});

const IF_MATCH = {
  name: "If-Match",
  description: 'The revision from the last read, quoted: "3". The write answers 412 when the segment has moved on. * means no check.',
};

// ---- Answer bodies ----

interface DeprecatedBody {
  since: number | null;
  sunset: number | null;
  replacedBy: string | null;
}

export interface SegmentBody {
  values: Record<string, JsonValue>;
  sources: Record<string, Source>;
  meta: Record<string, { deprecated?: DeprecatedBody; invalid_override?: true; not_offered?: true; alias_of?: string }>;
  revision: number;
}

interface OptionsBody {
  items: OptionItem[];
  source: FunctionSource;
  fetchedAt: number | null;
  stale: boolean;
}

interface PreferenceBody {
  key: string;
  state: PreferenceState;
  version: number;
  type: PreferenceType;
  element?: ElementDescriptor;
  nullable: boolean;
  default: JsonValue;
  constraints?: Record<string, unknown>;
  description?: string;
  deprecated?: DeprecatedBody;
  options?: OptionsBody;
}

interface DefinitionsBody {
  definition_version: number;
  segments: { key: string; scope: SegmentScope; preferences: PreferenceBody[] }[];
}

// ---- Routes ----

/**
 * Adds every `/api/v1` route. Each one needs a project token of the project in its path (`auth: "project"`).
 * Only the two segment GETs and the PATCH register a user. `explain` and `definitions` never write.
 * The two segment GETs also record the read ("Usage" in the upstream design notes), after the answer is built and off the
 * response path. `explain`, `definitions` and the PATCH are not reads.
 */
export function addV1Routes(routes: Routes, { db, now, logger, functions, refreshOptions, recordRead: record = recordRead, onBackground = () => undefined }: V1Deps): void {
  /**
   * Records that the calling token read these preferences. It does not wait for the write and it cannot fail the
   * read: a failure logs one line with the error text only, never a value, a user id or a token.
   */
  const noteRead = (c: AppContext, preferenceIds: string[]): void => {
    const tokenId = c.get("caller")?.tokenId;
    if (tokenId === undefined || preferenceIds.length === 0) return;
    const at = now();
    const task = Promise.resolve()
      .then(() => record(db, { preferenceIds, tokenId, now: () => at }))
      .then(
        () => undefined,
        (err: unknown) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, "could not record a read, so usage lags"),
      );
    onBackground(task);
  };

  const shapes = [
    { path: "/api/v1/projects/:project/users/:user/segments/:segment", perUser: true, whose: "a user's" },
    { path: "/api/v1/projects/:project/segments/:segment", perUser: false, whose: "the project's" },
  ];
  for (const { path, perUser, whose } of shapes) {
    const kind = perUser ? "a user-scope segment" : "a project-scope segment";
    routes.add(
      {
        method: "get",
        path,
        summary: `Read ${whose} values of ${kind}.${perUser ? " Registers the user on first sight." : ""}`,
        auth: "project",
        status: 200,
        response: SegmentValues,
        etag: true,
        errors: [400, 404, 422],
      },
      async (c) => {
        const { resolved, preferenceIds, due } = await resolveSegmentRead(db, { ...address(c, perUser), register: true, now });
        // A 304 counts too: a client that asks again with If-None-Match still uses the preferences.
        noteRead(c, preferenceIds);
        // The read never waits for a function: it serves the last result or the fallback, and starts the refresh.
        functions.kick(due);
        return tagged(c, segmentBody(resolved));
      },
    );
    routes.add(
      {
        method: "patch",
        path,
        summary: `Set and unset ${whose} values of ${kind} in one write. Answers with the segment as it reads after the write.`,
        auth: "project",
        body: Write,
        status: 200,
        response: SegmentValues,
        etag: true,
        headers: [IF_MATCH],
        errors: [404, 409, 410, 412, 422],
      },
      async (c, { body }) => {
        const ifMatch = parseIfMatch(c.req.header("if-match"));
        const written = await setValues(db, { ...address(c, perUser), ...body, ...(ifMatch !== undefined ? { ifMatch } : {}), now, ...(refreshOptions !== undefined ? { refreshOptions } : {}) });
        const out = segmentBody(written);
        return c.json(out, 200, { ETag: etagOfJson(out) });
      },
    );
    routes.add(
      {
        method: "get",
        path: `${path}/explain/:key`,
        summary: `Why ${whose} value of one preference is what it is: the stored value, whether it still fits, and what a read serves. Never registers a user.`,
        auth: "project",
        status: 200,
        response: Explain,
        errors: [400, 404, 422],
      },
      async (c) => c.json(explainBody(await explainValue(db, { ...address(c, perUser), key: param(c, "key"), now }))),
    );
  }

  routes.add(
    {
      method: "get",
      path: "/api/v1/projects/:project/definitions",
      summary: "The project's published definitions by segment: the public and deprecated preferences.",
      auth: "project",
      status: 200,
      response: Definitions,
      etag: true,
    },
    async (c) => {
      const listing = await listDefinitions(db, param(c, "project"));
      const { states, due } = await loadFunctionStates(
        db,
        listing.preferences.filter((p) => p.definition.functions?.options !== undefined),
        now(),
      );
      functions.kick(due.filter((d) => d.kind === "options"));
      return tagged(c, definitionsBody(listing, states));
    },
  );
}

/** The segment the path names, with the user for the per-user path. */
function address(c: AppContext, perUser: boolean): { project: string; segment: string; userId?: string } {
  return { project: param(c, "project"), segment: param(c, "segment"), ...(perUser ? { userId: param(c, "user") } : {}) };
}

/**
 * A GET answer with its ETag: 304 with no body when If-None-Match matches it, else 200 with the body.
 * The ETag is the hash of the whole body, so for a segment it covers the revision too: a write and its undo change
 * it, and a client that holds an old revision gets the new one in a 200, never a 304.
 */
function tagged(c: AppContext, body: SegmentBody | DefinitionsBody): Response {
  const etag = etagOfJson(body);
  const headers = { ETag: etag, "Cache-Control": "no-cache" };
  if (noneMatchHits(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
  return c.json(body, 200, headers);
}

/**
 * True when an If-None-Match header matches the ETag: `*`, or any tag of a comma-separated list. The comparison is
 * weak, as HTTP says for If-None-Match: `W/"x"` matches `"x"`.
 */
export function noneMatchHits(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === "*") return true;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => opaque(tag) === opaque(etag));
}

/** The revision in an If-Match header (`"3"`), or undefined for no header or `*`. Anything else is 400. */
export function parseIfMatch(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const value = header.trim();
  if (value === "*") return undefined;
  const match = /^"(\d{1,15})"$/.exec(value);
  if (!match) {
    throw apiError(
      "invalid_request",
      400,
      'If-Match is the revision from the last read, as a quoted whole number such as "3"',
      "send the body's revision in If-Match, not the ETag",
    );
  }
  return Number(match[1]);
}

function deprecatedBody(d: Deprecation): DeprecatedBody {
  return { since: d.since, sunset: d.sunset, replacedBy: d.replacedBy === null ? null : `${d.replacedBy.segment}/${d.replacedBy.key}` };
}

/** The answer body of a segment read or write. The admin's value routes send the same shape. */
export function segmentBody(resolved: ResolvedSegment): SegmentBody {
  const meta: SegmentBody["meta"] = {};
  for (const [key, m] of Object.entries(resolved.meta)) {
    meta[key] = {
      ...(m.deprecated ? { deprecated: deprecatedBody(m.deprecated) } : {}),
      ...(m.invalid_override ? { invalid_override: true as const } : {}),
      ...(m.not_offered ? { not_offered: true as const } : {}),
      ...(m.alias_of !== undefined ? { alias_of: m.alias_of } : {}),
    };
  }
  return { values: resolved.values, sources: resolved.sources, meta, revision: resolved.revision };
}

function explainBody(e: Explanation) {
  return {
    key: e.key,
    state: e.state,
    type: e.type,
    default: e.default,
    stored: e.stored,
    stored_valid: e.storedValid,
    value: e.value,
    source: e.source,
    ...(e.aliasOf !== undefined ? { alias_of: e.aliasOf } : {}),
    ...(e.functions !== undefined ? { functions: e.functions } : {}),
  };
}

/** The definitions body. A preference with an options function gets `options`: what a write may set now. Never the source. */
function definitionsBody(listing: DefinitionListing, states: Map<string, FunctionStates>): DefinitionsBody {
  const segments = listing.segments.map((s) => ({ key: s.key, scope: s.scope, preferences: [] as PreferenceBody[] }));
  const byKey = new Map(segments.map((s) => [s.key, s]));
  for (const p of listing.preferences) {
    const d = p.definition;
    const options = states.get(p.id)?.options;
    byKey.get(p.segment)?.preferences.push({
      key: p.key,
      state: p.state,
      version: p.version,
      type: d.type,
      ...(d.element !== undefined ? { element: d.element } : {}),
      nullable: d.nullable === true,
      default: d.default,
      ...(d.constraints !== undefined ? { constraints: { ...d.constraints } } : {}),
      ...(d.description !== undefined ? { description: d.description } : {}),
      ...(p.deprecated ? { deprecated: deprecatedBody(p.deprecated) } : {}),
      ...(options !== undefined ? { options: { items: options.items, source: options.source, fetchedAt: options.fetchedAt, stale: options.stale } } : {}),
    });
  }
  return { definition_version: listing.project.definitionVersion, segments };
}
