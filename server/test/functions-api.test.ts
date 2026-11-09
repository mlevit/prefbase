import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { sourceHash } from "../src/domain/index.js";
import { RUN_LIMITS } from "../src/functions/limits.js";
import { activeWorkers } from "../src/functions/runner.js";
import { json as answerJson, startFakeApi, type FakeApi } from "./fake-api.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const SECRET = "seerr-key-6f1c0d2e9a8b7c6d5e4f";
const ADMIN = "/api/admin/projects/demo";
const PREFS = `${ADMIN}/segments/prefs/preferences`;
const V1 = "/api/v1/projects/demo";
const ALICE = `${V1}/users/alice/segments/prefs`;
const HOUR = 3_600_000;

type Body = Record<string, unknown>;
interface Options {
  items: { value: unknown; label?: string }[];
  source: string;
  fetchedAt: number | null;
  stale: boolean;
}
interface Definitions {
  segments: { key: string; preferences: (Body & { key: string; options?: Options })[] }[];
}

/** The options function of the worked example: the genres from an API, with its key from ctx.env. */
const genresSource = (url: string) => `async function run(ctx) {
  const r = await ctx.fetch("${url}/genres", { headers: { "X-Api-Key": ctx.env.SEERR_KEY } });
  if (!r.ok) throw new Error("genres answered " + r.status);
  return (await r.json()).map((g) => ({ value: g.name, label: g.name.toUpperCase() }));
}`;

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} options and default functions over HTTP`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    let api: FakeApi;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
      api = await startFakeApi();
      api.routes.set("/genres", answerJson([{ name: "Drama" }, { name: "Comedy" }]));
    });
    afterEach(async () => {
      await api.close();
      // Every run ended with its worker gone.
      expect(activeWorkers()).toBe(0);
    });

    // The fake API is an allowed host for these tests only, and ctx.env holds one secret.
    const start = async () => {
      const h = harness(db(), { PREFBASE_FUNCTION_ALLOWED_HOSTS: api.host, PREFBASE_FUNCTION_ENV: "SEERR_KEY", SEERR_KEY: SECRET }, { tick: true });
      return { h, cookie: await setUp(h) };
    };
    const publish = async (h: Harness, cookie: string, key: string, definition: unknown, segment = "prefs") => {
      expect((await h.call("POST", `${ADMIN}/segments/${segment}/preferences`, { cookie, body: { key, definition } })).status).toBe(201);
      expect((await h.call("POST", `${ADMIN}/segments/${segment}/preferences/${key}/publish`, { cookie })).status).toBe(200);
    };
    const genres = () => ({ type: "list", element: { type: "string" }, default: [], functions: { options: { source: genresSource(api.url), fallback: ["Drama"] } } });
    const definitions = async (h: Harness) => {
      const res = await h.call("GET", `${V1}/definitions`, { token: tokens.TOKEN });
      expect(res.status).toBe(200);
      return { res, body: await json<Definitions>(res) };
    };
    const optionsOf = (body: Definitions, key: string) => body.segments.flatMap((s) => s.preferences).find((p) => p.key === key)?.options;

    it("serves the fallback on the first read, refreshes once in the background, then serves the function's options without its source", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      const first = await definitions(h);
      expect(optionsOf(first.body, "genres")).toEqual({ items: [{ value: "Drama" }], source: "fallback", fetchedAt: null, stale: false });
      expect(JSON.stringify(first.body)).not.toContain("async function");
      // The read started one run, and `call` waited for it: it ended well, so a failure here names the run's error.
      expect(await db().query("SELECT kind, error_code FROM function_result")).toEqual([{ kind: "options", error_code: null }]);
      // It sent the key from ctx.env.
      expect(api.received).toHaveLength(1);
      expect(api.received[0]?.headers["x-api-key"]).toBe(SECRET);

      const second = await definitions(h);
      const fetched = optionsOf(second.body, "genres");
      expect(fetched).toEqual({
        items: [
          { value: "Drama", label: "DRAMA" },
          { value: "Comedy", label: "COMEDY" },
        ],
        source: "function",
        fetchedAt: expect.any(Number) as unknown,
        stale: false,
      });
      expect(second.res.headers.get("etag")).not.toBe(first.res.headers.get("etag"));
      // Fresh: no second run.
      expect(api.received).toHaveLength(1);

      const explain = await json(await h.call("GET", `${ALICE}/explain/genres`, { token: tokens.TOKEN }));
      expect(explain).toMatchObject({ key: "genres", value: [], source: "default", functions: { options: { source: "function", fetchedAt: fetched?.fetchedAt, stale: false, error: null } } });
      expect((explain.functions as { options: { ageMs: number } }).options.ageMs).toBeGreaterThanOrEqual(0);

      const detail = await json<{ functions: { options: Body } }>(await h.call("GET", `${PREFS}/genres`, { cookie }));
      expect(detail.functions.options).toMatchObject({ source: "function", sourceHash: sourceHash(genresSource(api.url)), ttlSeconds: 3600, errorCount: 0, error: null });
    });

    it("runs the function once before it refuses a value that the fallback does not offer, and refuses a new value that a fresh result does not offer", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      // The fallback offers Drama only. No run has finished, so the write runs the function once and checks again.
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy"] } } })).status).toBe(200);
      expect(api.received).toHaveLength(1);
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy", "Drama"] } } })).status).toBe(200);
      // Each item that the write adds must be on offer. The result is fresh, so no second run.
      const refused = await expectError(await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy", "Horror"] } } }), 422, "not_offered");
      expect(refused).toMatchObject({ key: "genres" });
      expect(api.received).toHaveLength(1);
      // The type checks still come first.
      await expectError(await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: [1] } } }), 422, "invalid_type");
    });

    it("runs one refresh before it refuses a new value when the last run is 60 s old or more, and none before", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      await definitions(h);
      expect(api.received).toHaveLength(1);
      api.routes.set("/genres", answerJson([{ name: "Drama" }, { name: "Comedy" }, { name: "Western" }]));
      const write = (genres: string[]) => h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres } } });

      // 30 s old: fresh enough. No run, so Western is not on offer yet.
      h.clock.t += 30_000;
      await expectError(await write(["Western"]), 422, "not_offered");
      expect(api.received).toHaveLength(1);
      // 60 s old: one run, then the write passes.
      h.clock.t += 30_000;
      expect((await write(["Western"])).status).toBe(200);
      expect(api.received).toHaveLength(2);
      // An admin's write follows the same rule: the result is fresh now, so no run.
      await expectError(await h.call("PATCH", `${ADMIN}/users/alice/segments/prefs/values`, { cookie, body: { set: { genres: ["Western", "Horror"] } } }), 422, "not_offered");
      expect(api.received).toHaveLength(2);

      // A manual refresh fails. A refused write within 60 s of that run does not run the function again: it refuses
      // on the cached list.
      api.down = true;
      expect(await json(await h.call("POST", `${PREFS}/genres/functions/options/refresh`, { cookie }))).toMatchObject({ ok: false });
      expect(api.received).toHaveLength(3);
      api.down = false;
      api.routes.set("/genres", answerJson([{ name: "Drama" }, { name: "Western" }, { name: "Noir" }]));
      await expectError(await write(["Western", "Noir"]), 422, "not_offered");
      expect(api.received).toHaveLength(3);
      // 60 s after that run, the write runs the function once, and passes.
      h.clock.t += 60_000;
      expect((await write(["Western", "Noir"])).status).toBe(200);
      expect(api.received).toHaveLength(4);
    });

    it("runs a failing options function at most once a minute for refused writes", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      api.down = true;
      const write = () => h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy"] } } });
      // The fallback offers Drama only. The function has never run, so the first refused write runs it once. It fails.
      await expectError(await write(), 422, "not_offered");
      expect(api.received).toHaveLength(1);
      // A second refused write in a row does not run it: the last run is under 60 s old.
      await expectError(await write(), 422, "not_offered");
      expect(api.received).toHaveLength(1);
      // After 60 s, a third refused write runs it once more.
      h.clock.t += 60_000;
      await expectError(await write(), 422, "not_offered");
      expect(api.received).toHaveLength(2);
      // Nothing was stored, and reads serve the fallback.
      expect((await json<{ values: Body }>(await h.call("GET", ALICE, { token: tokens.TOKEN }))).values.genres).toEqual([]);
    });

    it("passes a scalar write of the stored value that the options no longer offer, and refuses another value", async () => {
      const { h, cookie } = await start();
      api.routes.set("/moods", answerJson(["calm", "busy"]));
      const source = `async function run(ctx) { return await (await ctx.fetch("${api.url}/moods")).json(); }`;
      await publish(h, cookie, "mood", { type: "string", default: "calm", functions: { options: { source, fallback: ["calm"] } } });
      const write = (mood: string) => h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { mood } } });
      expect((await write("busy")).status).toBe(200);
      api.routes.set("/moods", answerJson(["calm"]));
      h.clock.t += 2 * HOUR;
      // The read finds the result past its TTL and refreshes it: busy is no longer on offer.
      await definitions(h);
      expect(optionsOf((await definitions(h)).body, "mood")).toMatchObject({ source: "function", items: [{ value: "calm" }] });
      const runs = api.received.length;
      expect((await write("busy")).status).toBe(200);
      await expectError(await write("loud"), 422, "not_offered");
      expect(api.received).toHaveLength(runs);
    });

    it("keeps serving a stored value that the options no longer offer, marked not_offered, and passes a write that keeps it", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      await definitions(h);
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy"] } } })).status).toBe(200);
      api.routes.set("/genres", answerJson([{ name: "Drama" }]));
      h.clock.t += 2 * HOUR;
      // The first read after the TTL serves the old options, marked stale, and starts the refresh.
      expect(optionsOf((await definitions(h)).body, "genres")).toMatchObject({ source: "function", stale: true, items: [{ value: "Drama" }, { value: "Comedy" }] });
      expect(optionsOf((await definitions(h)).body, "genres")).toMatchObject({ source: "function", stale: false, items: [{ value: "Drama", label: "DRAMA" }] });

      const read = await json<{ values: Body; sources: Body; meta: Body }>(await h.call("GET", ALICE, { token: tokens.TOKEN }));
      expect(read.values.genres).toEqual(["Comedy"]);
      expect(read.sources.genres).toBe("user");
      expect(read.meta.genres).toEqual({ not_offered: true });
      const explain = await json(await h.call("GET", `${ALICE}/explain/genres`, { token: tokens.TOKEN }));
      expect(explain).toMatchObject({ stored: ["Comedy"], stored_valid: true, value: ["Comedy"], source: "user" });
      // A write that resends the stored list passes, and so does one that keeps Comedy and adds an item on offer.
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy"] } } })).status).toBe(200);
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy", "Drama"] } } })).status).toBe(200);
      // An item that the write adds and the options do not offer is refused.
      await expectError(await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Comedy", "Horror"] } } }), 422, "not_offered");
      // A write that drops Comedy cannot add it back: it is not on offer.
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Drama"] } } })).status).toBe(200);
      await expectError(await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { genres: ["Drama", "Comedy"] } } }), 422, "not_offered");
      // An unset needs no offer.
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { unset: ["genres"] } })).status).toBe(200);
    });

    it("gives the admin definitions the options on offer, a draft's fallback included, and starts no run", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      const draft = { ...genres(), functions: { options: { source: genresSource(api.url), fallback: [{ value: "Drama", label: "Drama!" }] } } };
      expect((await h.call("POST", `${PREFS}`, { cookie, body: { key: "draft_genres", definition: draft } })).status).toBe(201);
      type AdminListing = { preferences: { key: string; options?: Options }[] };
      const listing = async () => (await json<AdminListing>(await h.call("GET", `${ADMIN}/definitions`, { cookie }))).preferences;
      const optionsIn = (list: AdminListing["preferences"], key: string) => list.find((p) => p.key === key)?.options;

      const before = await listing();
      expect(optionsIn(before, "genres")).toEqual({ items: [{ value: "Drama" }], source: "fallback", fetchedAt: null, stale: false });
      expect(optionsIn(before, "draft_genres")).toEqual({ items: [{ value: "Drama", label: "Drama!" }], source: "fallback", fetchedAt: null, stale: false });
      expect(before.find((p) => p.key === "theme")).not.toHaveProperty("options");
      // An admin read is not an app's read: no run started.
      expect(api.received).toHaveLength(0);

      expect((await h.call("POST", `${PREFS}/genres/functions/options/refresh`, { cookie })).status).toBe(200);
      expect(optionsIn(await listing(), "genres")).toMatchObject({ source: "function", stale: false, items: [{ value: "Drama", label: "DRAMA" }, { value: "Comedy", label: "COMEDY" }] });
    });

    it("serves the last good result, marked stale, while the API is down, and audits the failure once", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      await definitions(h);
      const good = optionsOf((await definitions(h)).body, "genres");
      api.down = true;
      h.clock.t += 2 * HOUR;
      expect(optionsOf((await definitions(h)).body, "genres")).toEqual({ ...good, stale: true });
      // The refresh failed: the last good result stays, with function_error.
      expect(optionsOf((await definitions(h)).body, "genres")).toEqual({ ...good, source: "function_error", stale: true });
      const explain = await json(await h.call("GET", `${ALICE}/explain/genres`, { token: tokens.TOKEN }));
      expect(explain).toMatchObject({ functions: { options: { source: "function_error", error: "threw", stale: true } } });
      // A segment read still answers 200.
      expect((await h.call("GET", ALICE, { token: tokens.TOKEN })).status).toBe(200);
      // The next run is due a minute later. The same error is not audited again.
      h.clock.t += 2 * 60_000;
      await definitions(h);
      const runs = api.received.length;
      expect(runs).toBe(3);
      const failures = await db().query<{ after_json: string; actor: string }>("SELECT after_json, actor FROM audit WHERE action = 'preference.function.refresh_failed'");
      expect(failures).toHaveLength(1);
      expect(failures[0]?.actor).toBe("system");
      expect(JSON.parse(failures[0]?.after_json ?? "{}")).toMatchObject({ key: "genres", kind: "options", code: "threw", ok: false, sourceHash: sourceHash(genresSource(api.url)) });
      const [row] = await db().query<{ error_code: string; error_count: number }>("SELECT error_code, error_count FROM function_result");
      expect(row).toEqual({ error_code: "threw", error_count: 2 });
      expect(h.lines.some((l) => l.includes("a function failed") && l.includes('"code":"threw"'))).toBe(true);

      // Back up: the next due run succeeds.
      api.down = false;
      h.clock.t += 2 * 60_000;
      await definitions(h);
      expect(optionsOf((await definitions(h)).body, "genres")).toMatchObject({ source: "function", stale: false });
      expect(JSON.stringify(await db().query("SELECT * FROM audit"))).not.toContain(SECRET);
      expect(h.lines.join("\n")).not.toContain(SECRET);
    });

    it("runs one refresh for many reads at the same time", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      const reads = await Promise.all(
        Array.from({ length: 12 }, async () => h.app.request(`http://prefbase.test${V1}/definitions`, { headers: { authorization: `Bearer ${tokens.TOKEN}` } })),
      );
      await h.settle();
      expect(reads.map((r) => r.status)).toEqual(Array(12).fill(200));
      expect(api.received).toHaveLength(1);
      expect(await db().query("SELECT kind, error_code FROM function_result")).toEqual([{ kind: "options", error_code: null }]);
    });

    it("serves the default function's result as the default, and the ETag changes when the result changes", async () => {
      const { h, cookie } = await start();
      api.routes.set("/greeting", answerJson({ text: "bonjour" }));
      const source = `async function run(ctx) { return (await (await ctx.fetch("${api.url}/greeting")).json()).text }`;
      await publish(h, cookie, "greeting", { type: "string", default: "hello", constraints: { maxLength: 20 }, functions: { default: { source, ttlSeconds: 60 } } });
      const read = async () => {
        const res = await h.call("GET", ALICE, { token: tokens.TOKEN });
        const body = await json<{ values: Body; sources: Body; meta: Body }>(res);
        return { etag: res.headers.get("etag"), value: body.values.greeting, source: body.sources.greeting, meta: body.meta.greeting };
      };
      const first = await read();
      expect(first).toMatchObject({ value: "hello", source: "default", meta: undefined });
      const second = await read();
      expect(second).toMatchObject({ value: "bonjour", source: "default", meta: undefined });
      expect(second.etag).not.toBe(first.etag);
      api.routes.set("/greeting", answerJson({ text: "hola" }));
      h.clock.t += 61_000;
      // The stale result is served while the refresh runs.
      expect((await read()).value).toBe("bonjour");
      const fourth = await read();
      expect(fourth.value).toBe("hola");
      expect(fourth.etag).not.toBe(second.etag);
      expect((await h.call("GET", ALICE, { token: tokens.TOKEN, headers: { "if-none-match": second.etag ?? "" } })).status).toBe(200);
      // A user's own value still wins over the function's.
      expect((await h.call("PATCH", ALICE, { token: tokens.TOKEN, body: { set: { greeting: "mine" } } })).status).toBe(200);
      expect(await read()).toMatchObject({ value: "mine", source: "user" });
      // A result that breaks the definition is never served.
      api.routes.set("/greeting", answerJson({ text: "x".repeat(50) }));
      h.clock.t += 61_000;
      const bob = `${V1}/users/bob/segments/prefs`;
      await h.call("GET", bob, { token: tokens.TOKEN });
      expect((await json<{ values: Body }>(await h.call("GET", bob, { token: tokens.TOKEN }))).values.greeting).toBe("hola");
      expect(await json(await h.call("GET", `${bob}/explain/greeting`, { token: tokens.TOKEN }))).toMatchObject({ functions: { default: { source: "function_error", error: "invalid_result" } } });
    });

    it("gives a default function the options on offer, and refuses a default that is not one of them", async () => {
      const { h, cookie } = await start();
      const options = `async function run() { return ["red", "green", "blue"] }`;
      const pick = `async function run(ctx) { return ctx.options === null ? "none" : ctx.options[ctx.options.length - 1].value }`;
      await publish(h, cookie, "colour", { type: "string", default: "red", functions: { options: { source: options, fallback: ["red"] }, default: { source: pick } } });
      await definitions(h);
      await h.call("GET", ALICE, { token: tokens.TOKEN });
      expect((await json<{ values: Body }>(await h.call("GET", ALICE, { token: tokens.TOKEN }))).values.colour).toBe("blue");

      await publish(h, cookie, "shade", { type: "string", default: "red", functions: { options: { source: options, fallback: ["red"] }, default: { source: `async function run() { return "pink" }` } } });
      await definitions(h);
      await h.call("GET", ALICE, { token: tokens.TOKEN });
      const read = await json<{ values: Body }>(await h.call("GET", ALICE, { token: tokens.TOKEN }));
      expect(read.values.shade).toBe("red");
      expect(await json(await h.call("GET", `${ALICE}/explain/shade`, { token: tokens.TOKEN }))).toMatchObject({ functions: { default: { error: "invalid_result" } } });
    });

    it("publishes a function, publishes a new one, and rolls back to the first with a revision, each audited with the source hash", async () => {
      const { h, cookie } = await start();
      const first = genresSource(api.url);
      const second = `async function run() { return ["Drama", "Western"] }`;
      await publish(h, cookie, "genres", genres());
      const revise = async (functions: unknown, note: string) => {
        expect((await h.call("POST", `${PREFS}/genres/revision`, { cookie, body: { patch: { functions }, note } })).status).toBe(201);
        expect((await h.call("POST", `${PREFS}/genres/revision/publish`, { cookie })).status).toBe(200);
      };
      await revise({ options: { source: second, fallback: ["Drama"] } }, "a fixed list");
      await definitions(h);
      expect(optionsOf((await definitions(h)).body, "genres")?.items.map((i) => i.value)).toEqual(["Drama", "Western"]);

      // The rollback: a revision with version 1's functions, published by a person.
      const detail = await json<{ versions: { version: number; definition: { functions: unknown } }[] }>(await h.call("GET", `${PREFS}/genres`, { cookie }));
      const v1 = detail.versions.find((v) => v.version === 1)?.definition.functions;
      await expectError(await h.call("POST", `${PREFS}/genres/revision`, { token: tokens.ADMIN_TOKEN, body: { patch: { functions: v1 } } }), 403, "function_needs_session");
      await revise(v1, "roll back to version 1");
      await definitions(h);
      expect(optionsOf((await definitions(h)).body, "genres")?.items.map((i) => i.value)).toEqual(["Drama", "Comedy"]);

      const rows = await db().query<{ action: string; after_json: string }>("SELECT action, after_json FROM audit WHERE target_kind = 'preference' AND action LIKE 'preference.%' ORDER BY created_at, id");
      const hashes = rows
        .filter((r) => r.action === "preference.publish" || r.action === "preference.revision.publish")
        .map((r) => JSON.parse(r.after_json) as { key: string; functions?: { options: string }; definition?: { functions: { options: { sourceHash: string } } } })
        .filter((after) => after.key === "genres")
        .map((after) => after.functions?.options ?? after.definition?.functions.options.sourceHash);
      expect(hashes).toEqual([sourceHash(first), sourceHash(second), sourceHash(first)]);
      // An audit row holds the hash, never the source.
      expect(rows.some((r) => r.after_json.includes("async function"))).toBe(false);
    });

    it("ends each hostile function in the fallback within the deadline, keeps answering, and never shows the secret", async () => {
      const { h, cookie } = await start();
      api.routes.set("/text", (_req, res) => res.writeHead(200).end("text"));
      api.routes.set("/redirect", (_req, res) => res.writeHead(302, { location: `http://localhost:${api.port}/text` }).end());
      const cases: [string, string, string][] = [
        ["loop", "async function run() { for (;;) {} }", "cpu_limit"],
        ["memory", "async function run() { const a = []; for (;;) a.push(new Uint8Array(1 << 20)) }", "memory_limit"],
        ["process", "async function run() { return process.env.SEERR_KEY }", "threw"],
        ["require", "async function run() { return require('fs').readFileSync('/etc/hosts', 'utf8') }", "threw"],
        ["fetch", `async function run() { return String((await fetch("${api.url}/text")).status) }`, "threw"],
        ["import", "async function run() { return String((await import('fs')).default) }", "threw"],
        ["static-import", "import fs from 'fs'; async function run() { return 'x' }", "syntax_error"],
        ["huge", "async function run() { return 'x'.repeat(5 * 1024 * 1024) }", "result_too_large"],
        ["throw", "async function run() { throw new Error('nope') }", "threw"],
        ["wrong-type", "async function run() { return 42 }", "invalid_result"],
        ["unlisted-host", 'async function run(ctx) { return String((await ctx.fetch("http://example.com/")).status) }', "fetch_refused"],
        ["unlisted-loopback", `async function run(ctx) { return (await ctx.fetch("http://localhost:${api.port}/text")).text() }`, "fetch_refused"],
        ["redirect", `async function run(ctx) { return (await ctx.fetch("${api.url}/redirect")).text() }`, "fetch_refused"],
        ["unlisted-env", "async function run(ctx) { return ctx.env.HOME }", "threw"],
        ["secret", "async function run(ctx) { return 'key=' + ctx.env.SEERR_KEY }", "secret_in_result"],
        ["secret-log", "async function run(ctx) { console.log(ctx.env.SEERR_KEY); throw new Error('leak ' + ctx.env.SEERR_KEY) }", "threw"],
      ];
      const answers: string[] = [];
      for (const [name, source, code] of cases) {
        const key = `h-${name}`;
        await publish(h, cookie, key, { type: "string", default: "safe", functions: { default: { source } } });
        const started = performance.now();
        // The first read serves the fallback and runs the function in the background: `call` waits for it.
        const first = await h.call("GET", ALICE, { token: tokens.TOKEN });
        expect([name, performance.now() - started < RUN_LIMITS.wallMs]).toEqual([name, true]);
        expect((await json<{ values: Body }>(first)).values[key]).toBe("safe");
        const again = await h.call("GET", ALICE, { token: tokens.TOKEN });
        answers.push(await again.clone().text());
        expect([name, (await json<{ values: Body }>(again)).values[key]]).toEqual([name, "safe"]);
        const explain = await h.call("GET", `${ALICE}/explain/${key}`, { token: tokens.TOKEN });
        answers.push(await explain.clone().text());
        expect([name, await json(explain)]).toMatchObject([name, { value: "safe", functions: { default: { source: "function_error", error: code } } }]);
        expect((await h.call("GET", "/health")).status).toBe(200);
        expect(activeWorkers()).toBe(0);
      }
      // The guest never reached the network outside the list: the fake API saw only the redirect's first hop.
      expect(api.received.map((r) => r.path)).toEqual(["/redirect"]);
      // A test run shows the console lines and the error, scrubbed.
      const test = await h.call("POST", `${PREFS}/h-secret-log/functions/test`, { cookie, body: { kind: "default", source: cases.at(-1)?.[1] } });
      const tested = await json<{ logs: string[]; error: { message: string } }>(test.clone());
      expect(tested.logs).toEqual(["[env:SEERR_KEY]"]);
      expect(tested.error.message).toBe("Error: leak [env:SEERR_KEY]");
      answers.push(await test.text());
      answers.push(await (await h.call("GET", `${PREFS}/h-secret`, { cookie })).text());
      // The secret is in no answer, no log line and no audit row.
      expect(answers.join("\n")).not.toContain(SECRET);
      expect(h.lines.join("\n")).not.toContain(SECRET);
      expect(JSON.stringify(await db().query("SELECT * FROM audit"))).not.toContain(SECRET);
      expect(JSON.stringify(await db().query("SELECT * FROM function_result"))).not.toContain(SECRET);
    });

    it("runs a test run for a signed-in admin only, and a refresh for any admin, each audited without the result", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      const body = { kind: "options", source: `async function run(ctx) { console.log("fetching"); return ${JSON.stringify(["Drama", "Comedy"])} }` };
      await expectError(await h.call("POST", `${PREFS}/genres/functions/test`, { token: tokens.ADMIN_TOKEN, body }), 403, "function_needs_session");
      await expectError(await h.call("POST", `${PREFS}/genres/functions/test`, { token: tokens.TOKEN, body }), 403, "project_token_not_allowed");
      const tested = await h.call("POST", `${PREFS}/genres/functions/test`, { cookie, body });
      expect(tested.status).toBe(200);
      expect(await json(tested)).toMatchObject({ kind: "options", ok: true, result: [{ value: "Drama" }, { value: "Comedy" }], error: null, logs: ["fetching"], fetches: [], sourceHash: sourceHash(body.source) });
      const live = await json(await h.call("POST", `${PREFS}/genres/functions/test`, { cookie, body: { kind: "options", source: genresSource(api.url) } }));
      expect(live).toMatchObject({ ok: true, fetches: [{ method: "GET", host: "127.0.0.1", path: "/genres", status: 200 }] });
      // A test saves nothing.
      expect(await db().query("SELECT kind FROM function_result")).toEqual([]);
      await expectError(await h.call("POST", `${PREFS}/genres/functions/test`, { cookie, body: { kind: "options", source: "x".repeat(17_000) } }), 422, "invalid_definition");
      // A bool may have an options function: the test runs, and the result check refuses strings.
      expect(await json(await h.call("POST", `${ADMIN}/segments/prefs/preferences/legacy_mode/functions/test`, { cookie, body: { kind: "options", source: body.source } }))).toMatchObject({
        ok: false,
        error: { code: "invalid_result" },
      });

      const refreshed = await h.call("POST", `${PREFS}/genres/functions/options/refresh`, { token: tokens.ADMIN_TOKEN });
      expect(refreshed.status).toBe(200);
      expect(await json(refreshed)).toMatchObject({ kind: "options", ok: true, error: null, status: { source: "function", errorCount: 0 } });
      await expectError(await h.call("POST", `${PREFS}/genres/functions/default/refresh`, { cookie }), 404, "function_not_found");
      await expectError(await h.call("POST", `${PREFS}/genres/functions/other/refresh`, { cookie }), 404, "function_not_found");
      await expectError(await h.call("POST", `${PREFS}/theme/functions/options/refresh`, { cookie }), 404, "function_not_found");

      const audit = await db().query<{ action: string; actor: string; after_json: string }>(
        "SELECT action, actor, after_json FROM audit WHERE action LIKE 'preference.function.%' ORDER BY created_at, id",
      );
      expect(audit.map((a) => [a.action, a.actor.split(":")[0]])).toEqual([
        ["preference.function.test", "admin"],
        ["preference.function.test", "admin"],
        ["preference.function.test", "admin"],
        ["preference.function.refresh", "token"],
      ]);
      expect(JSON.parse(audit[0]?.after_json ?? "{}")).toEqual({ segment: "prefs", key: "genres", kind: "options", version: 1, sourceHash: sourceHash(body.source), ok: true, code: null, durationMs: expect.any(Number) as unknown });
      expect(audit.some((a) => a.after_json.includes("Comedy"))).toBe(false);
    });

    it("checks a test run's result against the definition in the body, not the saved one, and says what to do about a null", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "flag", { type: "bool", default: false });
      await publish(h, cookie, "maybe", { type: "bool", nullable: true, default: false });
      const returnsNull = "async function run(ctx) { return null }";
      const test = async (key: string, definition?: unknown) => {
        const res = await h.call("POST", `${PREFS}/${key}/functions/test`, { cookie, body: { kind: "default", source: returnsNull, ...(definition !== undefined ? { definition } : {}) } });
        return { res, body: await json<{ ok: boolean; result?: unknown; error: { code: string; message: string; hint?: string } | null }>(res) };
      };

      // With no definition in the body the saved one decides. The refusal says what to do, and keeps its code.
      const saved = await test("flag");
      expect(saved.body).toMatchObject({
        ok: false,
        error: {
          code: "invalid_result",
          message: "the function returned null, but this preference does not allow null",
          hint: "turn on Can be empty (null) for this preference and save, or return a value",
        },
      });
      expect((await test("maybe")).body).toMatchObject({ ok: true, result: null, error: null });
      // The form allows null, though nothing is saved: the same code passes.
      expect((await test("flag", { type: "bool", nullable: true, default: false })).body).toMatchObject({ ok: true, result: null, error: null });
      // The form refuses null, though the saved definition allows it: the same code fails.
      expect((await test("maybe", { type: "bool", default: false })).body).toMatchObject({ ok: false, error: { code: "invalid_result", hint: expect.stringContaining("Can be empty (null)") as unknown } });
      // Another refusal keeps the value API's own message and has no hint.
      const wrongType = await h.call("POST", `${PREFS}/flag/functions/test`, { cookie, body: { kind: "default", source: "async function run(ctx) { return 5 }", definition: { type: "bool", default: false } } });
      const refused = await json<{ error: { code: string; message: string; hint?: string } }>(wrongType);
      expect(refused.error).toMatchObject({ code: "invalid_result", message: "flag: the value is not a bool" });
      expect(refused.error.hint).toBeUndefined();

      // A definition that the validator refuses is 422 with the validator's own code, and nothing runs.
      await expectError(await h.call("POST", `${PREFS}/flag/functions/test`, { cookie, body: { kind: "default", source: returnsNull, definition: { type: "bool", default: "yes" } } }), 422, "invalid_default");
      // The test saved nothing. Each run that happened has an audit row, which names the saved version and no definition. The refused definition has none.
      expect(await db().query("SELECT kind FROM function_result")).toEqual([]);
      const audit = await db().query<{ after_json: string }>("SELECT after_json FROM audit WHERE action = 'preference.function.test' ORDER BY created_at, id");
      expect(audit).toHaveLength(5);
      expect(JSON.parse(audit[0]?.after_json ?? "{}")).toEqual({ segment: "prefs", key: "flag", kind: "default", version: 1, sourceHash: sourceHash(returnsNull), ok: false, code: "invalid_result", durationMs: expect.any(Number) as unknown });
    });

    it("tests a function of a preference that does not exist yet against the body's definition, and stores nothing but the audit row", async () => {
      const { h, cookie } = await start();
      const NEW = `${ADMIN}/segments/prefs/functions/test`;
      const prefRows = async () => ({
        prefs: await db().query("SELECT id FROM preference ORDER BY id"),
        versions: await db().query("SELECT preference_id, version FROM preference_version ORDER BY preference_id, version"),
      });
      const before = await prefRows();

      // An options function with the network, checked against a list of strings.
      const options = { key: "mood", kind: "options", source: genresSource(api.url), definition: { type: "list", element: { type: "string" }, default: [] } };
      const tested = await h.call("POST", NEW, { cookie, body: options });
      expect(tested.status).toBe(200);
      expect(await json(tested)).toMatchObject({
        kind: "options",
        ok: true,
        result: [
          { value: "Drama", label: "DRAMA" },
          { value: "Comedy", label: "COMEDY" },
        ],
        error: null,
        fetches: [{ method: "GET", host: "127.0.0.1", path: "/genres", status: 200 }],
        sourceHash: sourceHash(options.source),
      });
      // A default function gets the definition's own fallback as the options on offer: no result exists.
      const pick = "async function run(ctx) { return ctx.options[ctx.options.length - 1].value }";
      const withOptions = { type: "string", default: "calm", functions: { options: { source: "async function run() { return [] }", fallback: ["calm", { value: "busy", label: "Busy" }] }, default: { source: pick } } };
      expect(await json(await h.call("POST", NEW, { cookie, body: { key: "mood", kind: "default", source: pick, definition: withOptions } }))).toMatchObject({ kind: "default", ok: true, result: "busy", error: null });

      // The refusals: the key, the definition, a token without the scope, a missing segment or project, a retired segment.
      const body = { key: "mood", kind: "default", source: pick, definition: withOptions };
      await expectError(await h.call("POST", NEW, { cookie, body: { ...body, key: "Bad Key" } }), 422, "invalid_key");
      await expectError(await h.call("POST", NEW, { cookie, body: { ...body, definition: { ...withOptions, default: "other" } } }), 422, "invalid_default");
      await expectError(await h.call("POST", NEW, { token: tokens.ADMIN_TOKEN, body }), 403, "function_needs_session");
      await expectError(await h.call("POST", NEW, { token: tokens.TOKEN, body }), 403, "project_token_not_allowed");
      await expectError(await h.call("POST", `${ADMIN}/segments/nowhere/functions/test`, { cookie, body }), 404, "segment_not_found");
      await expectError(await h.call("POST", "/api/admin/projects/nowhere/segments/prefs/functions/test", { cookie, body }), 404, "project_not_found");
      expect((await h.call("POST", `${ADMIN}/segments`, { cookie, body: { key: "spare", scope: "user" } })).status).toBe(201);
      expect((await h.call("POST", `${ADMIN}/segments/spare/retire`, { cookie })).status).toBe(200);
      await expectError(await h.call("POST", `${ADMIN}/segments/spare/functions/test`, { cookie, body }), 409, "segment_retired");

      // Nothing stored: no preference, no version, no result.
      expect(await prefRows()).toEqual(before);
      expect(await db().query("SELECT kind FROM function_result")).toEqual([]);
      // One audit row per run, on the segment, with the hash and no definition or result. A refusal has none.
      const [segment] = await db().query<{ id: string }>("SELECT s.id FROM segment s JOIN project p ON p.id = s.project_id WHERE p.key = 'demo' AND s.key = 'prefs'");
      const audit = await db().query<{ actor: string; target_kind: string; target_id: string; after_json: string }>(
        "SELECT actor, target_kind, target_id, after_json FROM audit WHERE action = 'preference.function.test' ORDER BY created_at, id",
      );
      expect(audit.map((a) => [a.actor.split(":")[0], a.target_kind, a.target_id])).toEqual([
        ["admin", "segment", segment?.id],
        ["admin", "segment", segment?.id],
      ]);
      expect(JSON.parse(audit[0]?.after_json ?? "{}")).toEqual({ segment: "prefs", key: "mood", kind: "options", sourceHash: sourceHash(options.source), ok: true, code: null, durationMs: expect.any(Number) as unknown });
      expect(audit.some((a) => a.after_json.includes("busy") || a.after_json.includes("Drama") || a.after_json.includes("async function"))).toBe(false);
    });

    it("saves function source from a definition file as a draft or a pending revision, never published, and only for a signed-in admin", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, "genres", genres());
      const exported = await json<{ definition_version: number; segments: { key: string; preferences: Body[] }[] }>(await h.call("GET", `${ADMIN}/definition`, { cookie }));
      const prefs = exported.segments.find((s) => s.key === "prefs")?.preferences ?? [];
      expect(prefs.find((p) => p.key === "genres")).toMatchObject({ functions: { options: { source: genresSource(api.url), ttlSeconds: 3600, fallback: [{ value: "Drama" }] } } });

      const plan = (body: unknown, auth: { cookie?: string; token?: string }) => h.call("POST", `${ADMIN}/definition/plan`, { ...auth, body: { definition: body } });
      const apply = async (file: unknown) => {
        const p = await json<{ plan_hash: string }>(await plan(file, { cookie }));
        return h.call("PUT", `${ADMIN}/definition`, { cookie, body: { definition: file, plan_hash: p.plan_hash } });
      };
      expect((await json<{ summary: { changes: number } }>(await plan(exported, { cookie }))).summary.changes).toBe(0);

      // A token round-trips the function source the server has: it can still apply another change of the project.
      const theme = prefs.find((p) => p.key === "theme") as Body;
      theme.description = "Light, dark or the system's";
      const byToken = await json<{ plan_hash: string; summary: { changes: number; applicable: boolean } }>(await plan(exported, { token: tokens.ADMIN_TOKEN }));
      expect(byToken.summary).toMatchObject({ changes: 1, applicable: true });
      expect((await h.call("PUT", `${ADMIN}/definition`, { token: tokens.ADMIN_TOKEN, body: { definition: exported, plan_hash: byToken.plan_hash } })).status).toBe(200);
      exported.definition_version += 1;

      // A new preference with function source: created as a draft.
      prefs.push({ key: "moods", type: "string", default: "calm", state: "public", functions: { options: { source: "async function run() { return ['calm', 'busy'] }", fallback: ["calm"] } } });
      const created = await json<{ items: Body[] }>(await plan(exported, { cookie }));
      expect(created.items.find((i) => i.key === "moods")).toMatchObject({ action: "create", state: "draft", note: expect.stringContaining("as a draft") as unknown });
      // A token brings in no function source: its plan refuses the item, and its apply answers 403.
      const tokenPlan = await json<{ plan_hash: string; items: Body[] }>(await plan(exported, { token: tokens.ADMIN_TOKEN }));
      expect(tokenPlan.items.find((i) => i.key === "moods")).toMatchObject({ action: "refused", code: "function_needs_session", status: 403 });
      await expectError(await h.call("PUT", `${ADMIN}/definition`, { token: tokens.ADMIN_TOKEN, body: { definition: exported, plan_hash: tokenPlan.plan_hash } }), 403, "function_needs_session");
      expect((await apply(exported)).status).toBe(200);
      expect(await json(await h.call("GET", `${PREFS}/moods`, { cookie }))).toMatchObject({ state: "draft" });
      exported.definition_version = (await json<{ definition_version: number }>(await h.call("GET", `${ADMIN}/definition`, { cookie }))).definition_version;
      expect((await json<{ items: Body[] }>(await plan(exported, { cookie }))).items.find((i) => i.key === "moods")).toMatchObject({ action: "unchanged", note: expect.stringContaining("publish or restore") as unknown });

      // Changed function source of the draft: the apply changes the draft in place, and leaves the publish to a person.
      // A token without the functions scope brings in none.
      const moods = prefs.find((p) => p.key === "moods") as { functions: { options: { source: string } } };
      moods.functions.options.source = "async function run() { return ['calm', 'busy', 'loud'] }";
      const draftByToken = await json<{ items: Body[] }>(await plan(exported, { token: tokens.ADMIN_TOKEN }));
      expect(draftByToken.items.find((i) => i.key === "moods")).toMatchObject({ action: "refused", code: "function_needs_session", status: 403 });
      const draftPlan = await json<{ items: Body[] }>(await plan(exported, { cookie }));
      expect(draftPlan.items.filter((i) => i.key === "moods").map((i) => [i.action, i.draft ?? null])).toEqual([
        ["revise", true],
        ["unchanged", null],
      ]);
      expect((await apply(exported)).status).toBe(200);
      expect(await json(await h.call("GET", `${PREFS}/moods`, { cookie }))).toMatchObject({ state: "draft", version: 1, definition: { functions: { options: { source: expect.stringContaining("loud") as unknown } } } });

      // A changed function: a pending revision, not published.
      const genresFile = prefs.find((p) => p.key === "genres") as { functions: { options: { source: string } } };
      genresFile.functions.options.source = `async function run() { return ["Drama", "Noir"] }`;
      const revise = await json<{ items: Body[] }>(await plan(exported, { cookie }));
      expect(revise.items.find((i) => i.key === "genres")).toMatchObject({ action: "revise", class: "safe", pending: true });
      expect((await apply(exported)).status).toBe(200);
      const detail = await json<{ version: number; pending: { definition: { functions: { options: { source: string } } } } | null }>(await h.call("GET", `${PREFS}/genres`, { cookie }));
      expect(detail.version).toBe(1);
      expect(detail.pending?.definition.functions.options.source).toContain("Noir");
      const again = await json<{ items: Body[]; summary: { changes: number } }>(await plan(exported, { cookie }));
      expect(again.items.find((i) => i.key === "genres")).toMatchObject({ action: "unchanged", note: expect.stringContaining("pending revision") as unknown });
      expect(again.summary.changes).toBe(0);
      // A person publishes it.
      expect((await h.call("POST", `${PREFS}/genres/revision/publish`, { cookie })).status).toBe(200);
    });

    it("checks the definition: options and enum exclude each other on the same values, the fallback offers the default, and every type may have options", async () => {
      const { h, cookie } = await start();
      const make = (key: string, definition: unknown) => h.call("POST", `${ADMIN}/segments/prefs/preferences`, { cookie, body: { key, definition } });
      const fn = (fallback: unknown[]) => ({ options: { source: "async function run() { return [] }", fallback } });
      expect(await expectError(await make("a", { type: "string", default: "x", constraints: { enum: ["x"] }, functions: fn(["x"]) }), 422, "invalid_definition")).toMatchObject({
        hint: expect.stringContaining("remove enum") as unknown,
      });
      await expectError(await make("a2", { type: "list", element: { type: "string" }, default: [], constraints: { enum: ["x"] }, functions: fn(["x"]) }), 422, "invalid_definition");
      await expectError(await make("b", { type: "string", default: "x", functions: fn(["y"]) }), 422, "invalid_default");
      // A map's options are its keys and its enum constrains its values, so it may have both.
      expect((await make("c", { type: "map", element: { type: "int" }, default: {}, constraints: { enum: [1, 2] }, functions: fn(["a"]) })).status).toBe(201);
      expect((await make("c2", { type: "list", element: { type: "object", fields: { n: { type: "int" } } }, default: [], functions: fn([{ value: { n: 1 } }]) })).status).toBe(201);
      // A bare object passes the request schema, and the domain refuses it with its hint.
      expect(await expectError(await make("c3", { type: "list", element: { type: "object", fields: { n: { type: "int" } } }, default: [], functions: fn([{ n: 1 }]) }), 422, "invalid_definition")).toMatchObject({
        hint: expect.stringContaining("{ value: <the object>, label }") as unknown,
      });
      // A bool's options are true, false or both.
      expect((await make("d", { type: "bool", default: false, functions: fn([true, false]) })).status).toBe(201);
      await expectError(await make("d2", { type: "bool", default: false, functions: fn([true]) }), 422, "invalid_default");
      await expectError(await make("d3", { type: "bool", nullable: true, default: null, functions: fn([]) }), 422, "invalid_definition");
      await expectError(await make("e", { type: "string", default: "x", functions: { options: { source: "x", fallback: ["x"], extra: 1 } } }), 400, "invalid_request");
      await expectError(await make("f", { type: "string", default: "x", functions: { default: { source: "x", ttlSeconds: 30 } } }), 422, "invalid_definition");
      await expectError(await make("g", { type: "function", default: 1 }), 422, "function_not_available");
    });
  });
}
