import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { sourceHash, trimSource } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

// The cases are shared with the CLI test (cli/test/functions.test.ts): the two `trimSource` functions must agree.
const CASES = JSON.parse(readFileSync(new URL("./fixtures/trim-source.json", import.meta.url), "utf8")) as { name: string; input: string; expected: string }[];
/** The SHA-256 of a text. The tests do not use the domain's `sourceHash` for an expected value: it trims. */
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const ADMIN = "/api/admin/projects/demo";
const PREFS = `${ADMIN}/segments/prefs/preferences`;
/** The code of the tests. Its first line is indented, and the trim keeps that. */
const CODE = "  async function run() { return ['Drama']; }";
/** The same code with blank lines before and after it. */
const PADDED = `\n \n${CODE}\n\n  \n`;
const CHANGED = "  async function run() { return ['Drama', 'Noir']; }";
const functions = (source: string) => ({ options: { source, fallback: ["Drama"] } });

describe("trimSource", () => {
  it.each(CASES)("$name", ({ input, expected }) => {
    expect(trimSource(input)).toBe(expected);
    // Idempotent.
    expect(trimSource(expected)).toBe(expected);
  });

  it("hashes the trimmed text, so blank lines at the ends do not change the hash", () => {
    expect(sourceHash(PADDED)).toBe(sha(CODE));
    expect(sourceHash(CODE)).toBe(sha(CODE));
    expect(sourceHash("\n\nx\n")).not.toBe(sourceHash("\n\ny\n"));
  });
});

for (const target of TARGETS.filter((t) => t.dialect === "sqlite")) {
  describe(`function source is trimmed (${target.dialect})`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;

    const start = async () => {
      await migrate(db());
      tokens = await seedDemo(db());
      const h = harness(db(), {}, { tick: true });
      return { h, cookie: await setUp(h) };
    };
    /** Creates and publishes `genres` with this source, as the signed-in admin. */
    const publish = async (h: Harness, cookie: string, source: string) => {
      const made = await h.call("POST", PREFS, { cookie, body: { key: "genres", definition: { type: "string", default: "Drama", functions: functions(source) } } });
      expect(made.status, await made.clone().text()).toBe(201);
      expect((await h.call("POST", `${PREFS}/genres/publish`, { cookie })).status).toBe(200);
    };
    /** What the database holds for the functions of `genres`, as an old version would hold padded source. */
    const stored = async () =>
      (await db().query<{ version: number; functions_json: string }>("SELECT v.version, v.functions_json FROM preference_version v JOIN preference p ON p.id = v.preference_id WHERE p.key = 'genres' ORDER BY v.version")).map(
        (r) => ({ version: r.version, functions: JSON.parse(r.functions_json) as { options: { source: string } } }),
      );
    /** Puts padded source in version 1, as a version saved before the trim has it. */
    const makeLegacy = async () => {
      await db().run("UPDATE preference_version SET functions_json = ? WHERE version = 1 AND preference_id = (SELECT id FROM preference WHERE key = 'genres')", [
        JSON.stringify({ options: { source: PADDED, ttlSeconds: 3600, fallback: [{ value: "Drama" }] } }),
      ]);
      expect((await stored())[0]?.functions.options.source).toBe(PADDED);
    };

    it("stores the trimmed source and its hash for a created preference", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, PADDED);
      expect(await stored()).toEqual([{ version: 1, functions: { options: { source: CODE, ttlSeconds: 3600, fallback: [{ value: "Drama" }] } } }]);
      const detail = await json<{ functions: { options: { sourceHash: string } }; definition: { functions: { options: { source: string } } } }>(await h.call("GET", `${PREFS}/genres`, { cookie }));
      expect(detail.definition.functions.options.source).toBe(CODE);
      expect(detail.functions.options.sourceHash).toBe(sha(CODE));
      // The audit row of the create holds the hash of the trimmed source.
      const rows = await db().query<{ after_json: string }>("SELECT after_json FROM audit WHERE action = 'preference.create' AND after_json LIKE '%genres%'");
      expect(JSON.parse(rows[0]?.after_json ?? "{}")).toMatchObject({ definition: { functions: { options: { sourceHash: sha(CODE) } } } });
    });

    it("accepts a source of the largest size with blank lines after it, and refuses one byte more", async () => {
      const { h, cookie } = await start();
      const make = (key: string, source: string) => h.call("POST", PREFS, { cookie, body: { key, definition: { type: "string", default: "Drama", functions: functions(source) } } });
      expect((await make("big", `${"a".repeat(16 * 1024)}\n\n\n`)).status).toBe(201);
      await expectError(await make("bigger", "a".repeat(16 * 1024 + 1)), 422, "invalid_definition");
    });

    it("refuses a revision whose only change is blank lines at the ends, and changes nothing", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, CODE);
      for (const source of [`${CODE}\n\n`, `\n\n${CODE}`, `\r\n${CODE}\r\n`]) {
        await expectError(await h.call("POST", `${PREFS}/genres/revision`, { cookie, body: { patch: { functions: functions(source) } } }), 400, "invalid_request");
      }
      expect((await stored()).map((v) => v.version)).toEqual([1]);
      await expectError(await h.call("GET", `${PREFS}/genres/revision`, { cookie }), 404, "no_pending_revision");

      // A real change goes through, and its source is stored trimmed.
      const revised = await h.call("POST", `${PREFS}/genres/revision`, { cookie, body: { patch: { functions: functions(`\n${CHANGED}\n\n`) } } });
      expect(revised.status).toBe(201);
      expect((await stored()).map((v) => v.functions.options.source)).toEqual([CODE, CHANGED]);
    });

    it("runs the trimmed source in the test route, and refuses a source of blank lines only", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, CODE);
      const test = (source: string) => h.call("POST", `${PREFS}/genres/functions/test`, { cookie, body: { kind: "options", source } });
      const ok = await test(`\n\n${CHANGED}\n\n\n`);
      expect(ok.status).toBe(200);
      expect(await json(ok)).toMatchObject({ ok: true, result: [{ value: "Drama" }, { value: "Noir" }], sourceHash: sha(CHANGED) });
      const audit = await db().query<{ after_json: string }>("SELECT after_json FROM audit WHERE action = 'preference.function.test'");
      expect(JSON.parse(audit[0]?.after_json ?? "{}")).toMatchObject({ sourceHash: sha(CHANGED), ok: true });
      // The 16 KB limit counts the trimmed text, as a save does.
      expect((await test(`${"a".repeat(16 * 1024 - 1)}\n\n\n\n`)).status).toBe(200);
      await expectError(await test(" \n\t\n "), 422, "invalid_definition");
    });

    it("plans a file with padded source as unchanged against a published trimmed source", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, CODE);
      const exported = await json<{ segments: { key: string; preferences: { key: string; functions?: { options: { source: string } } }[] }[] }>(await h.call("GET", `${ADMIN}/definition`, { cookie }));
      const genres = exported.segments.find((s) => s.key === "prefs")?.preferences.find((p) => p.key === "genres");
      if (genres?.functions === undefined) throw new Error("the export has no genres function");
      expect(genres.functions.options.source).toBe(CODE);
      genres.functions.options.source = PADDED;
      for (const auth of [{ cookie }, { token: tokens.ADMIN_TOKEN }]) {
        const plan = await json<{ items: Record<string, unknown>[]; summary: { changes: number; applicable: boolean } }>(await h.call("POST", `${ADMIN}/definition/plan`, { ...auth, body: { definition: exported } }));
        expect(plan.summary).toMatchObject({ changes: 0, applicable: true });
        expect(plan.items.find((i) => i.key === "genres")).toMatchObject({ action: "unchanged" });
      }
    });

    it("counts a version saved with padded source as the same source in a plan, a revision and a diff", async () => {
      const { h, cookie } = await start();
      await publish(h, cookie, CODE);
      await makeLegacy();

      // A trimmed file is unchanged, for a token too (a changed source would be refused for it).
      const exported = await json<{ segments: { key: string; preferences: { key: string; description?: string; functions?: { options: { source: string } } }[] }[] }>(await h.call("GET", `${ADMIN}/definition`, { cookie }));
      const genres = exported.segments.find((s) => s.key === "prefs")?.preferences.find((p) => p.key === "genres");
      if (genres?.functions === undefined) throw new Error("the export has no genres function");
      genres.functions.options.source = CODE;
      const plan = (auth: { cookie: string } | { token: string }) => h.call("POST", `${ADMIN}/definition/plan`, { ...auth, body: { definition: exported } });
      for (const auth of [{ cookie }, { token: tokens.ADMIN_TOKEN }]) {
        const same = await json<{ items: Record<string, unknown>[]; summary: { changes: number } }>(await plan(auth));
        expect(same.summary.changes).toBe(0);
        expect(same.items.find((i) => i.key === "genres")).toMatchObject({ action: "unchanged" });
      }

      // With another change in the file, the item changes the description only, and the source is not part of its diff.
      genres.description = "Genres to show";
      const revise = await json<{ items: { key?: string; action: string; reasons?: string[]; changes?: { field: string }[] }[] }>(await plan({ cookie }));
      const item = revise.items.find((i) => i.key === "genres");
      expect(item).toMatchObject({ action: "revise", reasons: ["safe: description changed"] });
      expect(item?.changes?.map((c) => c.field)).toEqual(["description"]);

      // A revision of the trimmed text changes nothing. A revision of the description saves a pending revision with the
      // trimmed text, and its diff has no function.
      await expectError(await h.call("POST", `${PREFS}/genres/revision`, { cookie, body: { patch: { functions: functions(CODE) } } }), 400, "invalid_request");
      expect((await h.call("POST", `${PREFS}/genres/revision`, { cookie, body: { patch: { description: "Genres to show" } } })).status).toBe(201);
      const pending = await json<{ changes: { field: string }[]; reasons: string[] }>(await h.call("GET", `${PREFS}/genres/revision`, { cookie }));
      expect(pending.changes.map((c) => c.field)).toEqual(["description"]);
      expect(pending.reasons).toEqual(["safe: description changed"]);
      // The version that was saved before is not rewritten.
      expect((await stored()).map((v) => v.functions.options.source)).toEqual([PADDED, CODE]);
    });
  });
}
