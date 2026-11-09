import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
// The fake server checks a write with the server's own validator, so its 422 answers are the real ones.
// This is test code only. The SDK itself imports nothing from the server.
import type { PreferenceDefinition } from "../../../server/src/domain/types.js";
import { validateValue } from "../../../server/src/domain/validate.js";
import type { OptionItem, ShippedDefinition } from "../src/types.js";

/**
 * A fake Prefbase server for the SDK tests. It speaks the `/api/v1` contract: bearer auth (401, 403), the segment
 * GET with an ETag that is a hash of the body and 304 on a matching `If-None-Match`, PATCH with `If-Match` (412),
 * validation (422 with the domain code, key and expected), the options of a preference (`not_offered` on a read and
 * a write), `definitions` and `explain`. It records every request.
 */

export interface FakePreference {
  key: string;
  state?: "public" | "deprecated" | "draft" | "retired";
  def: PreferenceDefinition;
  deprecated?: { since: number; sunset: number | null; replacedBy: string | null };
  /** A preference with an options function: the options on offer, as the definitions send them. */
  options?: FakeOptions;
}

export interface FakeOptions {
  items: OptionItem[];
  source: "function" | "fallback" | "function_error";
  fetchedAt: number | null;
  stale: boolean;
}

export interface FakeSegment {
  key: string;
  scope: "user" | "project";
  preferences: FakePreference[];
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  /** What the server answered. Unset until it has answered (and for a dropped or hung request). */
  status?: number;
  etag?: string;
}

/** What the server does with the next request instead of answering it. */
export type Behavior =
  | { kind: "status"; status: number; body?: unknown }
  | { kind: "drop" }
  | { kind: "hang" }
  | { kind: "delay"; ms: number };

export interface FakeServer {
  url: string;
  token: string;
  project: string;
  requests: RecordedRequest[];
  segments: FakeSegment[];
  definitionVersion: number;
  /** The next requests get these behaviors, one each, in order. */
  script(...behaviors: Behavior[]): void;
  /** Every request gets this behavior until it is set to null. */
  always(behavior: Behavior | null): void;
  /** Changes the default of a published preference. */
  setDefault(segment: string, key: string, value: unknown): void;
  /** Changes the options on offer of a preference, as a function's new result would. */
  setOptions(segment: string, key: string, options: FakeOptions): void;
  /** Stores a value without validation, as an older definition would have allowed it. */
  setStored(segment: string, user: string | null, key: string, value: unknown): void;
  /** Stops listening. The port stays reserved for `restart`. */
  stop(): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
}

export const TOKEN = "pbp_test_token_0123456789abcdef";

/** The definitions most tests use. */
export function standardSegments(): FakeSegment[] {
  return [
    {
      key: "settings",
      scope: "user",
      preferences: [
        { key: "theme", def: { type: "string", default: "light", constraints: { enum: ["light", "dark"] } } },
        { key: "fontSize", def: { type: "int", default: 14, constraints: { min: 8, max: 40 } } },
        { key: "notifications", def: { type: "bool", default: true } },
        { key: "timezone", def: { type: "string", nullable: true, default: null } },
        { key: "ratio", def: { type: "double", default: 1.5 } },
        { key: "tags", def: { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 5 } } },
        {
          key: "children",
          def: {
            type: "list",
            element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } },
            default: [],
          },
        },
        { key: "limits", def: { type: "map", element: { type: "int" }, default: {} } },
      ],
    },
    {
      key: "global",
      scope: "project",
      preferences: [{ key: "siteName", def: { type: "string", default: "Prefbase" } }],
    },
  ];
}

export async function startFakeServer(
  options: { token?: string; project?: string; segments?: FakeSegment[]; readOnly?: boolean } = {},
): Promise<FakeServer> {
  const token = options.token ?? TOKEN;
  const project = options.project ?? "demo";
  const segments = options.segments ?? standardSegments();
  const requests: RecordedRequest[] = [];
  const scripted: Behavior[] = [];
  let permanent: Behavior | null = null;
  /** Stored values by "segment|user", then by preference key, as JSON text. */
  const stored = new Map<string, Map<string, string>>();
  const revisions = new Map<string, number>();
  const sockets = new Set<Socket>();
  const records = new WeakMap<ServerResponse, RecordedRequest>();
  let port = 0;
  let server: Server;

  const fake: FakeServer = {
    url: "",
    token,
    project,
    requests,
    segments,
    definitionVersion: 1,
    script: (...behaviors) => void scripted.push(...behaviors),
    always: (behavior) => void (permanent = behavior),
    setDefault(segment, key, value) {
      const pref = segments.find((s) => s.key === segment)?.preferences.find((p) => p.key === key);
      if (pref === undefined) throw new Error(`no preference ${segment}.${key}`);
      pref.def = { ...pref.def, default: value as PreferenceDefinition["default"] };
    },
    setOptions(segment, key, options) {
      const pref = segments.find((s) => s.key === segment)?.preferences.find((p) => p.key === key);
      if (pref === undefined) throw new Error(`no preference ${segment}.${key}`);
      pref.options = options;
    },
    setStored(segment, user, key, value) {
      slotOf(segment, user).set(key, JSON.stringify(value));
    },
    stop: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
    restart: () => listen(),
    close: () => fake.stop(),
  };

  function listen(): Promise<void> {
    server = createServer((req, res) => {
      void handle(req, res);
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    return new Promise((resolve) => {
      server.listen(port, "127.0.0.1", () => {
        port = (server.address() as AddressInfo).port;
        fake.url = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  }

  function slotOf(segment: string, user: string | null): Map<string, string> {
    const id = `${segment}|${user ?? ""}`;
    let slot = stored.get(id);
    if (slot === undefined) {
      slot = new Map<string, string>();
      stored.set(id, slot);
    }
    return slot;
  }

  function served(segment: FakeSegment): FakePreference[] {
    return segment.preferences.filter((p) => (p.state ?? "public") === "public" || p.state === "deprecated");
  }

  /** The segment as a reader gets it. A stored value that no longer fits is ignored. */
  function resolveSegment(segment: FakeSegment, user: string | null) {
    const slot = slotOf(segment.key, user);
    const values: Record<string, unknown> = {};
    const sources: Record<string, string> = {};
    const meta: Record<string, Record<string, unknown>> = {};
    for (const pref of served(segment)) {
      const text = slot.get(pref.key);
      let value: unknown = pref.def.default;
      let source = "default";
      if (text !== undefined) {
        const candidate: unknown = JSON.parse(text);
        if (validateValue(pref.def, candidate) === null) {
          value = candidate;
          source = segment.scope;
          // A stored value that the options no longer offer is still served, and marked.
          if (!offered(pref, candidate)) meta[pref.key] = { not_offered: true };
        } else {
          meta[pref.key] = { invalid_override: true };
        }
      }
      values[pref.key] = value;
      sources[pref.key] = source;
      if (pref.state === "deprecated") {
        meta[pref.key] = { ...meta[pref.key], deprecated: pref.deprecated ?? { since: 1_700_000_000_000, sunset: null, replacedBy: null } };
      }
    }
    const revision = revisions.get(`${segment.key}|${user ?? ""}`) ?? 0;
    return { values, sources, meta, revision };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://fake");
    const record: RecordedRequest = { method: req.method ?? "", path: url.pathname, headers: { ...req.headers }, body };
    requests.push(record);
    records.set(res, record);

    const behavior = scripted.shift() ?? permanent;
    if (behavior !== null && behavior !== undefined) {
      if (behavior.kind === "drop") return void req.socket.destroy();
      if (behavior.kind === "hang") return;
      if (behavior.kind === "status") return send(res, behavior.status, behavior.body);
      await new Promise((resolve) => setTimeout(resolve, behavior.ms));
    }
    try {
      route(req, res, url, body);
    } catch (error) {
      send(res, 500, { error: "internal error", code: "internal" });
      console.error("fake server bug", error);
    }
  }

  function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
    const text = body === undefined ? "" : JSON.stringify(body);
    // Recorded before the client can see the response, so a test reads it without a race.
    const record = records.get(res);
    if (record !== undefined) {
      record.status = status;
      if (headers.ETag !== undefined) record.etag = headers.ETag;
    }
    res.writeHead(status, {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      "Cache-Control": "no-cache",
      ...headers,
    });
    res.end(text);
  }

  function fail(res: ServerResponse, status: number, code: string, error: string, hint: string, extra: { key?: string; expected?: string } = {}): void {
    send(res, status, { error, code, ...extra, hint });
  }

  function route(req: IncomingMessage, res: ServerResponse, url: URL, body: string): void {
    const method = req.method ?? "";
    if (url.pathname === "/health") return send(res, 200, { status: "ok" });

    // Auth: a bearer token only.
    if (req.headers.authorization !== `Bearer ${token}`) {
      return fail(res, 401, "unauthorized", "missing or invalid token", "send Authorization: Bearer <project token>");
    }
    const parts = url.pathname.split("/").filter((p) => p !== "").map(decodeURIComponent);
    if (parts[0] !== "api" || parts[1] !== "v1" || parts[2] !== "projects" || parts[3] === undefined) {
      return fail(res, 404, "not_found", "no such route", "see /openapi.json");
    }
    if (parts[3] !== project) return fail(res, 403, "forbidden_project", "this token belongs to another project", "use the token of this project");
    if (options.readOnly === true && method !== "GET") return fail(res, 403, "token_read_only", "this token is read only", "use a read-write token");

    const rest = parts.slice(4);
    if (rest[0] === "definitions" && rest.length === 1 && method === "GET") return definitions(req, res);

    let user: string | null = null;
    let tail = rest;
    if (rest[0] === "users" && rest[1] !== undefined) {
      user = rest[1];
      tail = rest.slice(2);
    }
    if (tail[0] !== "segments" || tail[1] === undefined) return fail(res, 404, "not_found", "no such route", "see /openapi.json");
    const segment = segments.find((s) => s.key === tail[1]);
    if (segment === undefined) return fail(res, 404, "segment_not_found", "the project has no such segment", "list the segments with GET /definitions");
    if (segment.scope === "project" && user !== null) return fail(res, 400, "user_not_allowed", "a project-scope segment takes no user", "remove the user from the path");
    if (segment.scope === "user" && user === null) return fail(res, 400, "user_required", "a user-scope segment needs a user", "use /users/{user}/segments/{segment}");

    if (tail[2] === "explain" && tail[3] !== undefined && tail.length === 4 && method === "GET") return explain(res, segment, user, tail[3]);
    if (tail.length !== 2) return fail(res, 404, "not_found", "no such route", "see /openapi.json");
    if (method === "GET") return getSegment(req, res, segment, user);
    if (method === "PATCH") return patchSegment(req, res, segment, user, body);
    return fail(res, 404, "not_found", "no such route", "see /openapi.json");
  }

  function getSegment(req: IncomingMessage, res: ServerResponse, segment: FakeSegment, user: string | null): void {
    const resolved = resolveSegment(segment, user);
    const etag = etagOf(resolved);
    if (matches(req.headers["if-none-match"], etag)) return send(res, 304, undefined, { ETag: etag });
    send(res, 200, resolved, { ETag: etag });
  }

  function patchSegment(req: IncomingMessage, res: ServerResponse, segment: FakeSegment, user: string | null, text: string): void {
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      return fail(res, 415, "unsupported_media_type", "send application/json", "set Content-Type: application/json");
    }
    let body: { set?: Record<string, unknown>; unset?: string[] };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      return fail(res, 400, "invalid_request", "the body is not JSON", "send { set?, unset? }");
    }
    const set = body.set ?? {};
    const unset = body.unset ?? [];
    if (Object.keys(set).length === 0 && unset.length === 0) return fail(res, 400, "invalid_request", "the write changes nothing", "send set or unset");

    const id = `${segment.key}|${user ?? ""}`;
    const revision = revisions.get(id) ?? 0;
    if (unset.some((key) => key in set)) return fail(res, 400, "invalid_request", "a key is in both set and unset", "put each key in set or in unset, not both");
    // `If-Match` is the revision as a quoted whole number, or `*` for no check. Anything else is a mistake.
    const ifMatch = req.headers["if-match"];
    if (ifMatch !== undefined && ifMatch !== "*") {
      if (!/^"\d+"$/.test(ifMatch)) return fail(res, 400, "invalid_request", "If-Match is the revision as a quoted whole number", "send the revision of the last read");
      if (ifMatch !== `"${revision}"`) return fail(res, 412, "revision_mismatch", "the segment changed since you read it", "read it again and retry");
    }
    for (const [key, value] of Object.entries(set)) {
      const pref = served(segment).find((p) => p.key === key);
      if (pref === undefined) return fail(res, 422, "unknown_preference", "the segment has no such preference", "list the preferences with GET /definitions", { key });
      const problem = validateValue(pref.def, value, key);
      if (problem !== null) return fail(res, 422, problem.code, problem.message, problem.hint, { key, ...(problem.expected !== undefined ? { expected: problem.expected } : {}) });
      if (!offered(pref, value)) {
        return fail(res, 422, "not_offered", `${key}: the value is not one of the options on offer`, "read the project's definitions for the options of this preference, and send one of them", {
          key,
          expected: "one of the options in the definitions",
        });
      }
    }
    const slot = slotOf(segment.key, user);
    for (const [key, value] of Object.entries(set)) slot.set(key, JSON.stringify(value));
    for (const key of unset) slot.delete(key);
    revisions.set(id, revision + 1);
    const resolved = resolveSegment(segment, user);
    send(res, 200, resolved, { ETag: etagOf(resolved) });
  }

  function explain(res: ServerResponse, segment: FakeSegment, user: string | null, key: string): void {
    const pref = served(segment).find((p) => p.key === key);
    if (pref === undefined) return fail(res, 404, "preference_not_found", "the segment has no such preference", "list the preferences with GET /definitions", { key });
    const text = slotOf(segment.key, user).get(key);
    const storedValue: unknown = text === undefined ? null : JSON.parse(text);
    const storedValid = text === undefined ? null : validateValue(pref.def, storedValue) === null;
    const resolved = resolveSegment(segment, user);
    send(res, 200, {
      key,
      state: pref.state ?? "public",
      type: pref.def.type,
      default: pref.def.default,
      stored: storedValue,
      stored_valid: storedValid,
      value: resolved.values[key],
      source: resolved.sources[key] === "default" ? "default" : segment.scope,
    });
  }

  function definitions(req: IncomingMessage, res: ServerResponse): void {
    const body = {
      definition_version: fake.definitionVersion,
      segments: segments.map((s) => ({
        key: s.key,
        scope: s.scope,
        preferences: served(s).map((p) => ({
          key: p.key,
          state: p.state === "deprecated" ? "deprecated" : "public",
          version: 1,
          type: p.def.type,
          ...(p.def.element !== undefined ? { element: p.def.element } : {}),
          nullable: p.def.nullable === true,
          default: p.def.default,
          ...(p.def.constraints !== undefined ? { constraints: p.def.constraints } : {}),
          ...(p.deprecated !== undefined ? { deprecated: p.deprecated } : {}),
          ...(p.options !== undefined ? { options: p.options } : {}),
        })),
      })),
    };
    const etag = etagOf(body);
    if (matches(req.headers["if-none-match"], etag)) return send(res, 304, undefined, { ETag: etag });
    send(res, 200, body, { ETag: etag });
  }

  await listen();
  return fake;
}

/**
 * The ETag of a body: a hash of the whole body as sent, in quotes. For a segment that is `values`, `sources`, `meta`
 * and `revision`, so a changed default changes it, and so does a write followed by its undo.
 */
function etagOf(body: unknown): string {
  return `"${createHash("sha256").update(canonical(body)).digest("base64url").slice(0, 22)}"`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * True when a value is on offer, by canonical JSON: a preference without options offers every value, each item of a
 * list must be offered, and each key of a map.
 */
function offered(pref: FakePreference, value: unknown): boolean {
  if (pref.options === undefined || value === null) return true;
  const set = new Set(pref.options.items.map((i) => canonical(i.value)));
  if (Array.isArray(value)) return value.every((v) => set.has(canonical(v)));
  if (pref.def.type === "map" && typeof value === "object") return Object.keys(value).every((k) => set.has(canonical(k)));
  return set.has(canonical(value));
}

/** `If-None-Match`: `*`, or tags separated by commas. The comparison is weak, so `W/"x"` matches `"x"`. */
function matches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const tags = String(header).split(",").map((v) => v.trim());
  return tags.includes("*") || tags.some((tag) => tag.replace(/^W\//, "") === etag);
}

/** A `prefbase.json` the way an app ships it: the server's definitions without state, version and description. */
export function shippedFrom(server: FakeServer, overrides: { definitionVersion?: number } = {}): ShippedDefinition {
  return {
    project: server.project,
    definition_version: overrides.definitionVersion ?? server.definitionVersion,
    segments: server.segments.map((s) => ({
      key: s.key,
      scope: s.scope,
      preferences: s.preferences.map((p) => ({
        key: p.key,
        type: p.def.type,
        ...(p.def.element !== undefined ? { element: p.def.element } : {}),
        nullable: p.def.nullable === true,
        default: structuredClone(p.def.default),
        ...(p.def.constraints !== undefined ? { constraints: structuredClone(p.def.constraints) } : {}),
      })),
    })),
  };
}
