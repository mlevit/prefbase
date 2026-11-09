import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createPrefbase, PrefbaseError, PrefbaseUnavailableError } from "../src/index.js";
import type { FetchLike, PrefbaseClient, SegmentHandle, SegmentState, ServerOptions, Values } from "../src/index.js";
import { resetWarnings } from "../src/warn.js";
import { fill, headerOf, REPLAY_TOKENS, startReplay, type GoldenFile, type GoldenStep } from "./replay.js";

// The golden contract files: what the server answers to /api/v1 requests (server/test/fixtures/contract). The
// server's own test replays them against the real app. Here they are replayed the other way round: a replay server
// answers every request with the recorded response, and the SDK makes the requests. So the test fails when
//   - the SDK sends a request that differs from the recorded one (path, listed headers, body), or
//   - the SDK cannot read, or misreads, a recorded answer (a segment, a 304, an error body, the definitions).
//
// Most steps go through the SDK as they are. A step that the SDK would never send as it stands (a weak ETag, an
// If-Match without quotes, a text/plain body, a bad token, a body with a key the contract does not know) goes through
// the SDK too, but a wrapper around `fetch` swaps in the recorded header or body, so the SDK still reads the answer.
// A step that has no SDK method at all is sent as plain HTTP and counted in RAW_STEPS.

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "server", "test", "fixtures", "contract");
const names = readdirSync(dir).filter((f) => /^\d+-.+\.json$/.test(f)).sort();

/** The steps that no SDK method makes. Anything else that is added to a file must go through the SDK. */
const RAW_STEPS = [
  "09-path-errors step 11", // GET /api/v1/projects/demo/nothing: a path that is no route
  "11-definitions step 2", // the SDK does not send If-None-Match for the definitions, so it never gets their 304
  "11-definitions step 3",
];

const rawSteps: string[] = [];
const logsByFile = new Map<string, string[]>();

describe("golden contract files", () => {
  afterEach(() => resetWarnings());

  it("finds the files", () => {
    expect(names.length).toBeGreaterThanOrEqual(16);
  });

  it.each(names)("replays %s through the SDK", async (name) => {
    const file = JSON.parse(readFileSync(join(dir, name), "utf8")) as GoldenFile;
    const run = await replayThroughSdk(file);
    expect(run.problems, "what the replay server did not like").toEqual([]);
    expect(run.served, "every step was requested once").toBe(file.steps.length);
    rawSteps.push(...run.raw);
    logsByFile.set(file.name, run.lines);
    // No log line holds a token.
    for (const token of Object.values(REPLAY_TOKENS)) expect(run.lines.join("\n")).not.toContain(token);
  });

  it("sends every step through the SDK except the ones that have no SDK method", () => {
    expect(rawSteps.sort()).toEqual(RAW_STEPS);
  });

  it("warns once per deprecated preference when it reads the recorded answers of file 13", () => {
    expect(logsByFile.get("13-deprecated")).toEqual([
      "prefbase: prefs.legacy_mode is deprecated (sunset 2026-01-01, use prefs/theme)",
      "prefbase: site.maintenance is deprecated",
    ]);
  });
});

describe("the replay server", () => {
  const file: GoldenFile = {
    name: "synthetic",
    steps: [
      {
        request: { method: "GET", path: "/api/v1/projects/demo/definitions", headers: { Authorization: "Bearer {{TOKEN}}", "If-None-Match": '"x"' } },
        response: { status: 200, headers: { ETag: '"y"', "X-Absent": null }, body: { ok: true } },
        capture: { tag: "headers.etag", flag: "body.ok" },
      },
      { request: { method: "PATCH", path: "/a/{{flag}}", headers: {}, body: { set: { a: 1 } } }, response: { status: 204 } },
    ],
  };

  it("reports a request that differs from its step, and still sends the recorded answer", async () => {
    const replay = await startReplay(file);
    try {
      const first = await fetch(`${replay.url}/api/v1/projects/other/definitions`, { headers: { Authorization: "Bearer nope" } });
      expect(first.status).toBe(200);
      expect(first.headers.get("etag")).toBe('"y"');
      expect(first.headers.get("x-absent")).toBeNull();
      expect(await first.json()).toEqual({ ok: true });
      expect(replay.vars).toMatchObject({ tag: '"y"', flag: "true" });

      const second = await fetch(`${replay.url}/a/true`, { method: "PATCH", body: '{"set":{"a":2}}' });
      expect(second.status).toBe(204);
      const third = await fetch(`${replay.url}/one-too-many`);
      expect(third.status).toBe(599);
    } finally {
      await replay.close();
    }
    expect(replay.problems).toHaveLength(5);
    expect(replay.problems.join("\n")).toContain("path /api/v1/projects/other/definitions");
    expect(replay.problems.join("\n")).toContain("header Authorization");
    expect(replay.problems.join("\n")).toContain("header If-None-Match");
    expect(replay.problems.join("\n")).toContain("body");
    expect(replay.problems.join("\n")).toContain("no such step");
  });

  it("accepts a request that is the step", async () => {
    const replay = await startReplay(file);
    try {
      await fetch(`${replay.url}/api/v1/projects/demo/definitions`, {
        headers: { Authorization: `Bearer ${REPLAY_TOKENS.TOKEN ?? ""}`, "If-None-Match": '"x"' },
      });
      await fetch(`${replay.url}/a/true`, { method: "PATCH", body: '{"set":{"a":1}}' });
    } finally {
      await replay.close();
    }
    expect(replay.problems).toEqual([]);
    expect(replay.served()).toBe(2);
  });
});

// ---- The driver ----------------------------------------------------------------------------------------------

interface Run {
  problems: string[];
  served: number;
  raw: string[];
  lines: string[];
}

type Json = Record<string, unknown>;

async function replayThroughSdk(file: GoldenFile): Promise<Run> {
  const replay = await startReplay(file);
  const lines: string[] = [];
  const raw: string[] = [];
  const logger = { warn: (message: string) => void lines.push(message) };

  // What the next request of the SDK gets in place of its own header or body.
  let override: { headers: Record<string, string | null>; body?: string } = { headers: {} };
  const overridingFetch: FetchLike = (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(override.headers)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    return fetch(input, { ...init, headers, ...(override.body === undefined ? {} : { body: override.body }) });
  };

  const clients = new Map<string, PrefbaseClient>();
  /** The ETag the SDK holds for a slot, from the recorded answers. */
  const etags = new Map<string, string>();
  /** The last 200 body of a slot. */
  const bodies = new Map<string, Json>();

  const clientFor = (project: string, token: string): [string, PrefbaseClient] => {
    const key = `${project}|${token}`;
    let client = clients.get(key);
    if (client === undefined) {
      // ttlMs 0: every get() asks the replay server, as every step of a file is a request.
      client = createPrefbase({ url: replay.url, token, project, ttlMs: 0, logger, fetch: overridingFetch });
      clients.set(key, client);
    }
    return [key, client];
  };
  /**
   * A client for the definitions steps. definitions() always asks the server. Its TTL keeps the answer fresh, so
   * options(key) answers from it with no request: a request would be a step too many for the replay server.
   */
  const definitionsClients = new Map<string, PrefbaseClient>();
  const definitionsClientFor = (project: string, token: string): PrefbaseClient => {
    const key = `${project}|${token}`;
    let client = definitionsClients.get(key);
    if (client === undefined) {
      client = createPrefbase({ url: replay.url, token, project, ttlMs: 60_000, logger, fetch: overridingFetch });
      definitionsClients.set(key, client);
    }
    return client;
  };

  try {
    for (const [i, step] of file.steps.entries()) {
      await runStep(`${file.name} step ${i + 1}`, step);
    }
  } finally {
    await replay.close();
  }
  return { problems: replay.problems, served: replay.served(), raw, lines };

  async function runStep(label: string, step: GoldenStep): Promise<void> {
    const { request, response } = step;
    const path = fill(request.path, replay.vars);
    const route = parseRoute(path);
    const hasConditional = headerOf(request.headers, "if-none-match") !== undefined;
    if (route === null || (route.kind === "definitions" && (hasConditional || response.status === 304))) {
      raw.push(label);
      const sent = await fetch(`${replay.url}${path}`, {
        method: request.method,
        headers: Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k, fill(v, replay.vars)])),
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
      await sent.arrayBuffer();
      expect(sent.status, label).toBe(response.status);
      return;
    }

    // Headers and body the SDK does not make by itself.
    const headers: Record<string, string | null> = {};
    let body: string | undefined;

    let token = fill("{{TOKEN}}", replay.vars);
    const auth = headerOf(request.headers, "authorization");
    if (auth === undefined) {
      headers.Authorization = null;
    } else {
      const value = fill(auth, replay.vars);
      const bearer = /^Bearer (\S+)$/.exec(value);
      if (bearer?.[1] !== undefined) token = bearer[1];
      else headers.Authorization = value;
    }
    for (const [name, value] of Object.entries(request.headers)) {
      if (!["authorization", "if-none-match", "if-match", "content-type"].includes(name.toLowerCase())) headers[name] = fill(value, replay.vars);
    }

    const [clientKey, client] = clientFor(route.project, token);
    const slot = `${clientKey}|${path}`;
    const recordedEtag = headerOf(response.headers, "etag") ?? undefined;
    const answer = response.body as Json | undefined;

    if (route.kind === "definitions") {
      override = { headers };
      const defs = definitionsClientFor(route.project, token);
      if (response.status !== 200) {
        expectRefusal(await defs.definitions().catch((e: unknown) => e), response.status, answer, label);
        return;
      }
      expect(await defs.definitions(), label).toEqual(answer);
      // Each preference with options: options(key) reads them from the definitions above.
      for (const segment of (answer?.segments ?? []) as { key: string; preferences: { key: string; options?: ServerOptions }[] }[]) {
        for (const pref of segment.preferences) {
          const o = pref.options;
          const expected = o === undefined ? null : { items: o.items, source: o.source, fetchedAt: o.fetchedAt, fallback: o.fetchedAt === null, stale: o.stale };
          expect(await defs.segment(segment.key).options(pref.key), `${label} options of ${pref.key}`).toEqual(expected);
        }
      }
      return;
    }
    const segment: SegmentHandle = route.user === null ? client.segment(route.segment) : client.user(route.user).segment(route.segment);

    if (route.kind === "explain") {
      override = { headers };
      if (response.status === 200) expect(await segment.explain(route.key), label).toEqual(answer);
      else expectRefusal(await segment.explain(route.key).catch((e: unknown) => e), response.status, answer, label);
      return;
    }

    if (request.method === "GET") {
      const conditional = headerOf(request.headers, "if-none-match");
      if (conditional === undefined) {
        // The SDK would send the ETag it holds. The file's request has none, so the SDK starts again.
        client.invalidate();
        for (const key of [...etags.keys()]) if (key.startsWith(`${clientKey}|`)) etags.delete(key);
      } else {
        const wanted = fill(conditional, replay.vars);
        if (etags.get(slot) !== wanted) headers["If-None-Match"] = wanted;
      }
      override = { headers };
      if (response.status === 200) {
        expectState(await segment.get(), answer, label);
        if (recordedEtag === undefined) etags.delete(slot);
        else etags.set(slot, recordedEtag);
        bodies.set(slot, answer ?? {});
      } else if (response.status === 304) {
        expectState(await segment.get(), bodies.get(slot), label);
      } else {
        // A read does not throw a refusal: it falls back, and with nothing to fall back on it is unavailable.
        const outcome = await segment.get().then(
          (state) => state,
          (error: unknown) => error,
        );
        if (outcome instanceof Error) {
          expect(outcome, label).toBeInstanceOf(PrefbaseUnavailableError);
          expect((outcome as PrefbaseUnavailableError).reason, label).toContain(`${response.status} ${String(answer?.code)}`);
        } else {
          expect((outcome as SegmentState).stale, label).toBe(true);
        }
      }
      return;
    }

    // PATCH
    const contentType = headerOf(request.headers, "content-type");
    if (contentType !== undefined && contentType !== "application/json") headers["Content-Type"] = contentType;
    const ifMatch = headerOf(request.headers, "if-match");
    let ifRevision: number | undefined;
    if (ifMatch !== undefined) {
      const quoted = /^"(\d+)"$/.exec(fill(ifMatch, replay.vars));
      if (quoted?.[1] === undefined) headers["If-Match"] = fill(ifMatch, replay.vars);
      else ifRevision = Number(quoted[1]);
    }
    const sent = request.body as Json | undefined;
    const known = sent !== undefined && Object.keys(sent).every((k) => k === "set" || k === "unset");
    if (!known) body = JSON.stringify(sent);
    override = { headers, ...(body === undefined ? {} : { body }) };
    const change = known ? (sent as { set?: Values; unset?: string[] }) : { set: {} };
    const written = await segment
      .update(change, ifRevision === undefined ? undefined : { ifRevision })
      .then((state) => state, (error: unknown) => error);
    if (response.status === 200) {
      expectState(written as SegmentState, answer, label);
      if (recordedEtag === undefined) etags.delete(slot);
      else etags.set(slot, recordedEtag);
      bodies.set(slot, answer ?? {});
    } else {
      expectRefusal(written, response.status, answer, label);
    }
  }
}

type Route =
  | { kind: "segment"; project: string; user: string | null; segment: string }
  | { kind: "explain"; project: string; user: string | null; segment: string; key: string }
  | { kind: "definitions"; project: string; user: null; segment: string };

/** Reads the path of a step into the call it stands for, or null when no SDK method makes that request. */
function parseRoute(path: string): Route | null {
  const dec = (part: string | undefined): string => decodeURIComponent(part ?? "");
  const user = /^\/api\/v1\/projects\/([^/]+)\/users\/([^/]+)\/segments\/([^/]+)(?:\/explain\/([^/]+))?$/.exec(path);
  if (user !== null) {
    const base = { project: dec(user[1]), user: dec(user[2]), segment: dec(user[3]) };
    return user[4] === undefined ? { kind: "segment", ...base } : { kind: "explain", ...base, key: dec(user[4]) };
  }
  const project = /^\/api\/v1\/projects\/([^/]+)\/segments\/([^/]+)(?:\/explain\/([^/]+))?$/.exec(path);
  if (project !== null) {
    const base = { project: dec(project[1]), user: null, segment: dec(project[2]) };
    return project[3] === undefined ? { kind: "segment", ...base } : { kind: "explain", ...base, key: dec(project[3]) };
  }
  const definitions = /^\/api\/v1\/projects\/([^/]+)\/definitions$/.exec(path);
  return definitions === null ? null : { kind: "definitions", project: dec(definitions[1]), user: null, segment: "" };
}

/** The state the SDK returns is the recorded body, and it did not come from a fallback. */
function expectState(state: SegmentState, body: Json | undefined, label: string): void {
  expect(
    { values: state.values, sources: state.sources, meta: state.meta, revision: state.revision },
    label,
  ).toEqual({ values: body?.values, sources: body?.sources, meta: body?.meta, revision: body?.revision });
  expect(state.stale, label).toBe(false);
}

/** The error is a `PrefbaseError` with the fields of the recorded error body. */
function expectRefusal(error: unknown, status: number, body: Json | undefined, label: string): void {
  expect(error, label).toBeInstanceOf(PrefbaseError);
  const refusal = error as PrefbaseError;
  expect({ status: refusal.status, code: refusal.code, message: refusal.message, hint: refusal.hint, key: refusal.key, expected: refusal.expected }, label).toEqual({
    status,
    code: body?.code,
    message: body?.error,
    hint: body?.hint ?? "",
    key: body?.key,
    expected: body?.expected,
  });
}
