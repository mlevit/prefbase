import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { activeWorkers, runFunction } from "../src/functions/runner.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, T0, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const ADMIN = "/api/admin/projects/demo";
const V1 = "/api/v1/projects/demo";
const HOUR = 3_600_000;
/** The default functions return their second value from this time on. */
const DEFAULT_SWITCH = T0 + 30_000;
/** The options functions return their second list from this time on. */
const OPTIONS_SWITCH = T0 + HOUR;

type Body = Record<string, unknown>;
interface Options {
  items: { value: unknown; label?: string }[];
  source: string;
  fetchedAt: number | null;
  stale: boolean;
}

/**
 * One preference of each kind in the seed's user-scope segment `prefs`. Each one has an options function that offers
 * `a1`, then `a2` from `OPTIONS_SWITCH` on, and a default function (TTL 60 s) that returns `d1`, then `d2` from
 * `DEFAULT_SWITCH` on. `stored` is on offer in `a1` and not in `a2`. Each result is on offer when its function runs.
 */
interface Kind {
  key: string;
  definition: Body & { default: unknown };
  fallback: unknown[];
  a1: unknown[];
  a2: unknown[];
  d1: unknown;
  d2: unknown;
  stored: unknown;
}

const KINDS: Kind[] = [
  { key: "mood", definition: { type: "string", default: "calm" }, fallback: ["calm"], a1: ["calm", "busy", "loud"], a2: ["calm", "busy"], d1: "busy", d2: "calm", stored: "loud" },
  { key: "flag", definition: { type: "bool", default: false }, fallback: [false], a1: [true, false], a2: [false], d1: true, d2: false, stored: true },
  {
    key: "genres",
    definition: { type: "list", element: { type: "string" }, default: [] },
    fallback: ["drama"],
    a1: ["drama", "comedy", "noir"],
    a2: ["drama", "comedy"],
    d1: ["drama"],
    d2: ["drama", "comedy"],
    stored: ["noir", "drama"],
  },
  {
    // A map's options are its keys. Its enum constrains the values.
    key: "volumes",
    definition: { type: "map", element: { type: "int" }, default: {}, constraints: { enum: [0, 50, 100] } },
    fallback: ["music"],
    a1: [{ value: "music", label: "Music" }, "voice", "alerts"],
    a2: ["music", "voice"],
    d1: { music: 50 },
    d2: { music: 100, voice: 50 },
    stored: { alerts: 100, music: 0 },
  },
  {
    // A list of objects offers whole items. The fields in another order are the same item.
    key: "contacts",
    definition: { type: "list", element: { type: "object", fields: { name: { type: "string", required: true }, role: { type: "string" } } }, default: [] },
    fallback: [{ value: { name: "ann" }, label: "Ann" }],
    a1: [{ value: { name: "ann" } }, { value: { name: "bo", role: "dev" } }, { value: { name: "cy" } }],
    a2: [{ value: { name: "ann" } }, { value: { role: "dev", name: "bo" } }],
    d1: [{ name: "ann" }],
    d2: [{ name: "bo", role: "dev" }],
    stored: [{ name: "cy" }, { role: "dev", name: "bo" }],
  },
];

const definitionOf = (k: Kind) => ({
  ...k.definition,
  functions: {
    options: { source: `async function run(ctx) { return ctx.now >= ${OPTIONS_SWITCH} ? ${JSON.stringify(k.a2)} : ${JSON.stringify(k.a1)} }`, fallback: k.fallback },
    default: { source: `async function run(ctx) { return ctx.now >= ${DEFAULT_SWITCH} ? ${JSON.stringify(k.d2)} : ${JSON.stringify(k.d1)} }`, ttlSeconds: 60 },
  },
});
/** The values of a list of options as written: a bare value, or `{ value, label }`. */
const valuesOf = (list: unknown[]) => list.map((o) => (typeof o === "object" && o !== null && "value" in o ? o.value : o));

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} functions of every type in a user-scope segment`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });
    afterEach(() => {
      expect(activeWorkers()).toBe(0);
    });

    it("lists the options, serves one shared default result to every user, checks writes against the options, and keeps a stored value that is no longer offered", async () => {
      // Each run, as `<key>:<kind>`. An options function gets ctx.options null, and each of these default functions gets the options.
      const runs: string[] = [];
      const run: typeof runFunction = (request, settings) => {
        runs.push(`${request.preference.key}:${request.options === null ? "options" : "default"}`);
        return runFunction(request, settings);
      };
      const h: Harness = harness(db(), {}, { tick: true, extra: { functions: { run } } });
      const cookie = await setUp(h);
      const ran = (kind: string) => runs.filter((r) => r.endsWith(`:${kind}`)).length;
      for (const k of KINDS) {
        expect((await h.call("POST", `${ADMIN}/segments/prefs/preferences`, { cookie, body: { key: k.key, definition: definitionOf(k) } })).status).toBe(201);
        expect((await h.call("POST", `${ADMIN}/segments/prefs/preferences/${k.key}/publish`, { cookie })).status).toBe(200);
      }
      const optionsOf = async () => {
        const body = await json<{ segments: { key: string; preferences: { key: string; options?: Options }[] }[] }>(await h.call("GET", `${V1}/definitions`, { token: tokens.TOKEN }));
        const prefs = body.segments.find((s) => s.key === "prefs")?.preferences ?? [];
        return new Map(prefs.map((p) => [p.key, p.options]));
      };
      const read = async (user: string, headers: Record<string, string> = {}) => {
        const res = await h.call("GET", `${V1}/users/${user}/segments/prefs`, { token: tokens.TOKEN, headers });
        if (res.status === 304) return { status: 304, etag: res.headers.get("etag"), values: {} as Body, sources: {} as Body, meta: {} as Body };
        const body = await json<{ values: Body; sources: Body; meta: Body }>(res);
        return { status: res.status, etag: res.headers.get("etag"), ...body };
      };
      const write = (user: string, body: unknown) => h.call("PATCH", `${V1}/users/${user}/segments/prefs`, { token: tokens.TOKEN, body });
      const users = async () => (await db().query<{ user_id: string }>("SELECT user_id FROM app_user ORDER BY user_id")).map((u) => u.user_id);

      // The definitions list each options function. The first read serves the fallback and starts one run of each.
      const first = await optionsOf();
      for (const k of KINDS) expect([k.key, first.get(k.key)]).toEqual([k.key, { items: k.fallback.map((v) => (typeof v === "object" ? v : { value: v })), source: "fallback", fetchedAt: null, stale: false }]);
      expect(ran("options")).toBe(KINDS.length);
      const second = await optionsOf();
      for (const k of KINDS) expect([k.key, second.get(k.key)?.source, second.get(k.key)?.items.map((i) => i.value)]).toEqual([k.key, "function", valuesOf(k.a1)]);
      expect(ran("options")).toBe(KINDS.length);

      // A user with nothing stored: the first read serves the static default and starts each default run.
      const alice1 = await read("alice");
      for (const k of KINDS) expect([k.key, alice1.values[k.key], alice1.sources[k.key]]).toEqual([k.key, k.definition.default, "default"]);
      expect(ran("default")).toBe(KINDS.length);
      const alice2 = await read("alice");
      for (const k of KINDS) expect([k.key, alice2.values[k.key], alice2.sources[k.key], alice2.meta[k.key]]).toEqual([k.key, k.d1, "default", undefined]);

      // A second user reads the same cached result: no run, and one row per function.
      const bob = await read("bob");
      for (const k of KINDS) expect([k.key, bob.values[k.key], bob.sources[k.key]]).toEqual([k.key, k.d1, "default"]);
      expect(runs).toHaveLength(2 * KINDS.length);
      expect(await db().query("SELECT kind FROM function_result")).toHaveLength(2 * KINDS.length);

      // Past the TTL, a read serves the old result and starts the refresh. The new result changes the user's ETag.
      h.clock.t += 61_000;
      const alice3 = await read("alice");
      for (const k of KINDS) expect([k.key, alice3.values[k.key]]).toEqual([k.key, k.d1]);
      const alice4 = await read("alice");
      for (const k of KINDS) expect([k.key, alice4.values[k.key], alice4.sources[k.key]]).toEqual([k.key, k.d2, "default"]);
      expect(alice4.etag).not.toBe(alice2.etag);
      expect((await read("alice", { "if-none-match": alice2.etag ?? "" })).status).toBe(200);
      expect((await read("alice", { "if-none-match": alice4.etag ?? "" })).status).toBe(304);

      // A user's own value wins over the default function's. The other user keeps the default.
      for (const k of KINDS) expect([k.key, (await write("alice", { set: { [k.key]: k.stored } })).status]).toEqual([k.key, 200]);
      const alice5 = await read("alice");
      for (const k of KINDS) expect([k.key, alice5.values[k.key], alice5.sources[k.key], alice5.meta[k.key]]).toEqual([k.key, k.stored, "user", undefined]);
      for (const k of KINDS) expect([k.key, (await read("bob")).values[k.key]]).toEqual([k.key, k.d2]);

      // Later the options no longer offer the stored value. The first read serves the old options and refreshes them.
      h.clock.t += 2 * HOUR;
      await optionsOf();
      const changed = await optionsOf();
      for (const k of KINDS) expect([k.key, changed.get(k.key)?.items.map((i) => i.value)]).toEqual([k.key, valuesOf(k.a2)]);

      // The stored value stays served, marked not_offered. A write that sends it back passes.
      const alice6 = await read("alice");
      for (const k of KINDS) expect([k.key, alice6.values[k.key], alice6.sources[k.key], alice6.meta[k.key]]).toEqual([k.key, k.stored, "user", { not_offered: true }]);
      for (const k of KINDS) expect([k.key, (await write("alice", { set: { [k.key]: k.stored } })).status]).toEqual([k.key, 200]);
      for (const k of KINDS) {
        const explain = await json(await h.call("GET", `${V1}/users/alice/segments/prefs/explain/${k.key}`, { token: tokens.TOKEN }));
        expect([k.key, explain]).toMatchObject([
          k.key,
          { key: k.key, stored: k.stored, stored_valid: true, value: k.stored, source: "user", functions: { options: { source: "function", error: null }, default: { source: "function", error: null } } },
        ]);
      }
      // explain for a user no app has read: the default function's result. It registers no one.
      for (const k of KINDS) {
        const explain = await json(await h.call("GET", `${V1}/users/carol/segments/prefs/explain/${k.key}`, { token: tokens.TOKEN }));
        expect([k.key, explain]).toMatchObject([k.key, { stored: null, stored_valid: null, value: k.d2, source: "default" }]);
      }

      // A value that a write adds and the options do not offer is refused. The options ran under 60 s ago: no run.
      for (const k of KINDS) expect([k.key, (await write("alice", { unset: [k.key] })).status]).toEqual([k.key, 200]);
      const before = runs.length;
      for (const k of KINDS) await expectError(await write("alice", { set: { [k.key]: k.stored } }), 422, "not_offered");
      expect(runs).toHaveLength(before);
      // 60 s after the last run: each refused write runs its options function once, then refuses again.
      h.clock.t += 60_000;
      for (const k of KINDS) await expectError(await write("alice", { set: { [k.key]: k.stored } }), 422, "not_offered");
      expect(runs.slice(before)).toEqual(KINDS.map((k) => `${k.key}:options`));
      for (const k of KINDS) await expectError(await write("alice", { set: { [k.key]: k.stored } }), 422, "not_offered");
      expect(runs).toHaveLength(before + KINDS.length);

      // An admin's read of a user that no app has read registers no one and starts no run.
      const ranBefore = runs.length;
      const dave = await json<{ registered: boolean; values: Body }>(await h.call("GET", `${ADMIN}/users/dave/segments/prefs/values`, { cookie }));
      expect(dave.registered).toBe(false);
      for (const k of KINDS) expect([k.key, dave.values[k.key]]).toEqual([k.key, k.d2]);
      expect(runs).toHaveLength(ranBefore);
      expect(await users()).toEqual(["alice", "bob"]);
    });

    it("gives a default function the options of its slot in ctx.options: whole objects of a list, and the keys of a map", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      const contacts = {
        type: "list",
        element: { type: "object", fields: { name: { type: "string", required: true } } },
        default: [],
        functions: {
          options: { source: `async function run() { return [{ value: { name: "ann" } }, { value: { name: "bo" }, label: "Bo" }] }`, fallback: [] },
          default: { source: "async function run(ctx) { return ctx.options.map((o) => o.value).slice(1) }" },
        },
      };
      const volumes = {
        type: "map",
        element: { type: "int" },
        default: {},
        functions: {
          options: { source: `async function run() { return ["music", "voice"] }`, fallback: [] },
          default: { source: "async function run(ctx) { return Object.fromEntries(ctx.options.map((o) => [o.value, 7])) }" },
        },
      };
      for (const [key, definition] of [
        ["contacts", contacts],
        ["volumes", volumes],
      ] as const) {
        expect((await h.call("POST", `${ADMIN}/segments/prefs/preferences`, { cookie, body: { key, definition } })).status).toBe(201);
        expect((await h.call("POST", `${ADMIN}/segments/prefs/preferences/${key}/publish`, { cookie })).status).toBe(200);
      }
      // The options run first, so each default run sees their result.
      await h.call("GET", `${V1}/definitions`, { token: tokens.TOKEN });
      await h.call("GET", `${V1}/users/alice/segments/prefs`, { token: tokens.TOKEN });
      const read = await json<{ values: Body }>(await h.call("GET", `${V1}/users/alice/segments/prefs`, { token: tokens.TOKEN }));
      expect([read.values.contacts, read.values.volumes]).toEqual([[{ name: "bo" }], { music: 7, voice: 7 }]);
    });

    it("runs the options function before the default function when a read finds both due, so the default is checked against the fresh options", async () => {
      const runs: string[] = [];
      const run: typeof runFunction = (request, settings) => {
        runs.push(request.options === null ? "options" : `default with ${JSON.stringify(request.options.map((o) => o.value))}`);
        return runFunction(request, settings);
      };
      const h = harness(db(), {}, { tick: true, extra: { functions: { run } } });
      const cookie = await setUp(h);
      // The fallback does not offer blue, the function's options do, and the default function returns blue.
      const definition = {
        type: "string",
        default: "red",
        functions: { options: { source: `async function run() { return ["red", "green", "blue"] }`, fallback: ["red"] }, default: { source: `async function run() { return "blue" }` } },
      };
      expect((await h.call("POST", `${ADMIN}/segments/prefs/preferences`, { cookie, body: { key: "colour", definition } })).status).toBe(201);
      expect((await h.call("POST", `${ADMIN}/segments/prefs/preferences/colour/publish`, { cookie })).status).toBe(200);
      // The first read of the segment, with no definitions read before it: both functions are due.
      const first = await json<{ values: Body }>(await h.call("GET", `${V1}/users/alice/segments/prefs`, { token: tokens.TOKEN }));
      expect(first.values.colour).toBe("red");
      expect(runs).toEqual(["options", 'default with ["red","green","blue"]']);
      expect(await db().query("SELECT kind, error_code FROM function_result ORDER BY kind")).toEqual([
        { kind: "default", error_code: null },
        { kind: "options", error_code: null },
      ]);
      // The next read, at the same time, serves the result: no 60 s wait for a retry.
      expect((await json<{ values: Body }>(await h.call("GET", `${V1}/users/alice/segments/prefs`, { token: tokens.TOKEN }))).values.colour).toBe("blue");
      expect(runs).toHaveLength(2);
    });
  });
}
