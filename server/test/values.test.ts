import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db/index.js";
import {
  createPreference,
  createProject,
  createSegment,
  etagOf,
  explainValue,
  LAST_SEEN_INTERVAL_MS,
  publishPreference,
  resolveSegment,
  setValues,
  type PreferenceDefinition,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T0 = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T0 };

/**
 * Project `ink` with a per-user segment `display` (theme, font.size, tags, and the draft `beta`)
 * and a project-scope segment `global` (motd).
 */
async function seed(db: Db): Promise<void> {
  await createProject(db, { key: "ink", name: "Ink" }, ctx);
  await createSegment(db, { project: "ink", key: "display", scope: "user" }, ctx);
  await createSegment(db, { project: "ink", key: "global", scope: "project" }, ctx);
  const defs: [string, string, PreferenceDefinition][] = [
    ["display", "theme", { type: "string", default: "light", constraints: { enum: ["light", "dark"] } }],
    ["display", "font.size", { type: "int", default: 12, constraints: { min: 8, max: 40 } }],
    ["display", "tags", { type: "list", element: { type: "string" }, default: [] }],
    ["global", "motd", { type: "string", nullable: true, default: null }],
  ];
  for (const [segment, key, definition] of defs) {
    await createPreference(db, { project: "ink", segment, key, definition }, ctx);
    await publishPreference(db, { project: "ink", segment, key }, ctx);
  }
  await createPreference(db, { project: "ink", segment: "display", key: "beta", definition: { type: "bool", default: false } }, ctx);
}

const DISPLAY = { project: "ink", segment: "display" };
const GLOBAL = { project: "ink", segment: "global" };
const DEFAULTS = { theme: "light", "font.size": 12, tags: [] };
const ALL_DEFAULT = { theme: "default", "font.size": "default", tags: "default" };

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} resolution and writes`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
      await seed(db());
    });

    const read = (userId: string, opts: { register?: boolean; now?: () => number } = {}) =>
      resolveSegment(db(), { ...DISPLAY, userId, register: opts.register ?? true, now: opts.now ?? (() => T0) });

    it("serves public preferences with their defaults, never a draft", async () => {
      expect(await read("u1")).toEqual({ values: DEFAULTS, sources: ALL_DEFAULT, meta: {}, revision: 0 });
    });

    it("serves a stored override that fits, with source user", async () => {
      const written = await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark", tags: ["a", "b"] } });
      expect(written).toEqual({
        values: { theme: "dark", "font.size": 12, tags: ["a", "b"] },
        sources: { theme: "user", "font.size": "default", tags: "user" },
        meta: {},
        revision: 1,
      });
      expect(await read("u1")).toEqual(written);
      // Another user still sees the defaults.
      expect((await read("u2")).values).toEqual(DEFAULTS);
    });

    it("ignores a stored override that no longer fits, flags it and does not throw", async () => {
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { "font.size": 30, theme: "dark" } });
      // The definition narrows under the stored value, and another stored value is damaged.
      await db().run("UPDATE preference_version SET constraints_json = ? WHERE preference_id = (SELECT id FROM preference WHERE key = 'font.size')", [
        '{"min":8,"max":20}',
      ]);
      await db().run("UPDATE value SET value_json = ? WHERE preference_id = (SELECT id FROM preference WHERE key = 'theme')", ["{not json"]);

      const resolved = await read("u1");
      expect(resolved.values).toEqual(DEFAULTS);
      expect(resolved.sources).toEqual(ALL_DEFAULT);
      expect(resolved.meta).toEqual({ "font.size": { invalid_override: true }, theme: { invalid_override: true } });
    });

    it("serves a deprecated preference with its deprecation in meta, and still takes writes to it", async () => {
      await db().run(
        "UPDATE preference SET state = 'deprecated', deprecated_at = ?, sunset_at = ?, replaced_by = (SELECT id FROM preference WHERE key = 'font.size') WHERE key = 'theme'",
        [T0 + 1, T0 + 2],
      );
      await db().run("UPDATE preference SET state = 'deprecated', deprecated_at = ? WHERE key = 'tags'", [T0 + 3]);
      const written = await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark" } });
      expect(written.values.theme).toBe("dark");
      expect(written.meta).toEqual({
        theme: { deprecated: { since: T0 + 1, sunset: T0 + 2, replacedBy: { segment: "display", key: "font.size" } } },
        tags: { deprecated: { since: T0 + 3, sunset: null, replacedBy: null } },
      });
    });

    it("hides a retired preference and refuses writes to it with 410", async () => {
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { tags: ["x"] } });
      await db().run("UPDATE preference SET state = 'retired', retired_at = ? WHERE key = 'tags'", [T0]);
      expect((await read("u1")).values).toEqual({ theme: "light", "font.size": 12 });
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", set: { tags: ["y"] } })).rejects.toMatchObject({
        code: "preference_retired",
        status: 410,
        key: "tags",
      });
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", unset: ["tags"] })).rejects.toMatchObject({ code: "preference_retired" });
      // The stored value is kept.
      expect(await db().query("SELECT value_json FROM value")).toEqual([{ value_json: '["x"]' }]);
    });

    it("refuses writes to a draft with 409", async () => {
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", set: { beta: true } })).rejects.toMatchObject({
        code: "preference_draft",
        status: 409,
        key: "beta",
      });
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", unset: ["beta"] })).rejects.toMatchObject({ code: "preference_draft" });
    });

    it("refuses an unknown key or a bad value, and then writes nothing at all", async () => {
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark", "font.size": 99 } })).rejects.toMatchObject({
        code: "out_of_range",
        status: 422,
        key: "font.size",
        expected: "int, from 8 to 40",
      });
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark", colour: "red" } })).rejects.toMatchObject({
        code: "unknown_preference",
        status: 422,
        key: "colour",
      });
      // The motd key lives in another segment.
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", set: { motd: "hi" } })).rejects.toMatchObject({ code: "unknown_preference" });
      expect(await db().query("SELECT COUNT(*) AS n FROM value")).toEqual([{ n: 0 }]);
      expect(await db().query("SELECT COUNT(*) AS n FROM segment_revision")).toEqual([{ n: 0 }]);
      // A failed write does not register the user either.
      expect(await db().query("SELECT COUNT(*) AS n FROM app_user")).toEqual([{ n: 0 }]);
    });

    it("refuses a malformed write request with invalid_request", async () => {
      const cases = [
        {},
        { set: {}, unset: [] },
        { set: [] as unknown as Record<string, unknown> },
        { unset: "theme" as unknown as string[] },
        { set: { theme: "dark" }, unset: ["theme"] },
        { unset: ["theme", "theme"] },
        { set: { theme: "dark" }, ifMatch: 1.5 },
      ];
      for (const c of cases) {
        await expect(setValues(db(), { ...DISPLAY, userId: "u1", ...c }), JSON.stringify(c)).rejects.toMatchObject({ code: "invalid_request", status: 400 });
      }
    });

    it("unset removes the override, so the default comes back", async () => {
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark", "font.size": 20 } });
      const after = await setValues(db(), { ...DISPLAY, userId: "u1", unset: ["theme"] });
      expect(after.values).toEqual({ theme: "light", "font.size": 20, tags: [] });
      expect(after.sources.theme).toBe("default");
      expect(after.revision).toBe(2);
      // Unsetting a key that has no override is allowed and still counts as a write.
      expect((await setValues(db(), { ...DISPLAY, userId: "u1", unset: ["tags"] })).revision).toBe(3);
    });

    it("checks ifMatch against the revision, and refuses a stale one with 412", async () => {
      expect((await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark" }, ifMatch: 0 })).revision).toBe(1);
      await expect(setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "light" }, ifMatch: 0 })).rejects.toMatchObject({
        code: "revision_mismatch",
        status: 412,
      });
      expect(await read("u1")).toMatchObject({ values: { theme: "dark" }, revision: 1 });
      expect((await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "light" }, ifMatch: 1 })).revision).toBe(2);
    });

    it("registers a user on a read with register, and never without it", async () => {
      expect(await read("ghost", { register: false })).toEqual({ values: DEFAULTS, sources: ALL_DEFAULT, meta: {}, revision: 0 });
      expect(await db().query("SELECT COUNT(*) AS n FROM app_user")).toEqual([{ n: 0 }]);

      await read("u1");
      expect(await db().query("SELECT user_id, first_seen_at, last_seen_at FROM app_user")).toEqual([{ user_id: "u1", first_seen_at: T0, last_seen_at: T0 }]);
    });

    it("writes last_seen_at at most once a minute", async () => {
      const lastSeen = async () => (await db().query<{ last_seen_at: number }>("SELECT last_seen_at FROM app_user WHERE user_id = 'u1'"))[0]?.last_seen_at;
      await read("u1");
      await read("u1", { now: () => T0 + LAST_SEEN_INTERVAL_MS - 1 });
      expect(await lastSeen()).toBe(T0);
      await read("u1", { now: () => T0 + LAST_SEEN_INTERVAL_MS });
      expect(await lastSeen()).toBe(T0 + LAST_SEEN_INTERVAL_MS);
      // A read without register never writes, even when last_seen_at is old.
      await read("u1", { register: false, now: () => T0 + 10 * LAST_SEEN_INTERVAL_MS });
      expect(await lastSeen()).toBe(T0 + LAST_SEEN_INTERVAL_MS);
      // A write registers too, and follows the same rule.
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark" }, now: () => T0 + 3 * LAST_SEEN_INTERVAL_MS });
      expect(await lastSeen()).toBe(T0 + 3 * LAST_SEEN_INTERVAL_MS);
      expect(await db().query("SELECT first_seen_at FROM app_user")).toEqual([{ first_seen_at: T0 }]);
    });

    it("returns a known user's overrides on a read without register", async () => {
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark" } });
      expect(await read("u1", { register: false })).toMatchObject({ values: { theme: "dark" }, sources: { theme: "user" }, revision: 1 });
    });

    it("needs a user for a per-user segment and refuses one for a project-scope segment", async () => {
      await expect(resolveSegment(db(), { ...DISPLAY, register: true })).rejects.toMatchObject({ code: "user_required", status: 400 });
      await expect(resolveSegment(db(), { ...GLOBAL, userId: "u1", register: true })).rejects.toMatchObject({ code: "user_not_allowed", status: 400 });
      await expect(setValues(db(), { ...GLOBAL, userId: "u1", set: { motd: "hi" } })).rejects.toMatchObject({ code: "user_not_allowed" });
      await expect(read("")).rejects.toMatchObject({ code: "invalid_user_id", status: 422 });
      await expect(read("x".repeat(257))).rejects.toMatchObject({ code: "invalid_user_id" });
      await expect(read("a\u0000b")).rejects.toMatchObject({ code: "invalid_user_id" });
      await expect(setValues(db(), { ...DISPLAY, userId: "a\u0000b", set: { theme: "dark" } })).rejects.toMatchObject({ code: "invalid_user_id" });
      await expect(resolveSegment(db(), { project: "nope", segment: "display", userId: "u1", register: true })).rejects.toMatchObject({
        code: "project_not_found",
        status: 404,
      });
      await expect(resolveSegment(db(), { project: "ink", segment: "nope", userId: "u1", register: true })).rejects.toMatchObject({
        code: "segment_not_found",
      });
    });

    it("reads and writes a project-scope segment with no user", async () => {
      expect(await resolveSegment(db(), { ...GLOBAL, register: true })).toEqual({ values: { motd: null }, sources: { motd: "default" }, meta: {}, revision: 0 });
      const written = await setValues(db(), { ...GLOBAL, set: { motd: "Welcome" } });
      expect(written).toEqual({ values: { motd: "Welcome" }, sources: { motd: "project" }, meta: {}, revision: 1 });
      expect(await setValues(db(), { ...GLOBAL, set: { motd: null } })).toMatchObject({ values: { motd: null }, sources: { motd: "project" }, revision: 2 });
      expect(await db().query("SELECT app_user_id, value_json, checked_version FROM value")).toEqual([{ app_user_id: null, value_json: "null", checked_version: 1 }]);
      expect(await db().query("SELECT app_user_id, revision FROM segment_revision")).toEqual([{ app_user_id: null, revision: 2 }]);
      expect(await db().query("SELECT COUNT(*) AS n FROM app_user")).toEqual([{ n: 0 }]);
    });

    it("names the source by scope: project for a project-scope stored value, user for a user-scope one", async () => {
      await setValues(db(), { ...GLOBAL, set: { motd: "Hello" } });
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark" } });
      expect((await resolveSegment(db(), { ...GLOBAL, register: false })).sources).toEqual({ motd: "project" });
      expect((await read("u1", { register: false })).sources).toEqual({ theme: "user", "font.size": "default", tags: "default" });

      // A project-scope stored value that no longer fits reads as the default, flagged.
      await db().run("UPDATE preference_version SET constraints_json = ? WHERE preference_id = (SELECT id FROM preference WHERE key = 'motd')", [
        '{"maxLength":3}',
      ]);
      expect(await resolveSegment(db(), { ...GLOBAL, register: false })).toEqual({
        values: { motd: null },
        sources: { motd: "default" },
        meta: { motd: { invalid_override: true } },
        revision: 1,
      });
    });

    it("loses no write when calls on different keys of one new user run at the same time", async () => {
      await createSegment(db(), { project: "ink", key: "slots", scope: "user" }, ctx);
      const keys = Array.from({ length: 8 }, (_, i) => `slot${i}`);
      for (const key of keys) {
        await createPreference(db(), { project: "ink", segment: "slots", key, definition: { type: "int", default: -1 } }, ctx);
        await publishPreference(db(), { project: "ink", segment: "slots", key }, ctx);
      }
      for (let round = 0; round < 5; round++) {
        // A new user each round: no app_user row and no segment_revision row yet.
        const userId = `racer-${round}`;
        await Promise.all(keys.map((key, i) => setValues(db(), { project: "ink", segment: "slots", userId, set: { [key]: round * 100 + i } })));
        const resolved = await resolveSegment(db(), { project: "ink", segment: "slots", userId, register: false });
        expect(resolved.values).toEqual(Object.fromEntries(keys.map((key, i) => [key, round * 100 + i])));
        expect(resolved.revision).toBe(keys.length);
      }
      expect(await db().query("SELECT COUNT(*) AS n FROM app_user")).toEqual([{ n: 5 }]);
    });

    it("ends with one of the written values and a revision equal to the number of calls when calls on one key race", async () => {
      const calls = 10;
      for (let round = 0; round < 5; round++) {
        const userId = `racer-${round}`;
        const written = Array.from({ length: calls }, (_, i) => 8 + i);
        await Promise.all(written.map((size) => setValues(db(), { ...DISPLAY, userId, set: { "font.size": size } })));
        const resolved = await read(userId, { register: false });
        expect(written).toContain(resolved.values["font.size"]);
        expect(resolved.revision).toBe(calls);
        expect(await db().query("SELECT COUNT(*) AS n FROM value v JOIN app_user u ON u.id = v.app_user_id WHERE u.user_id = ?", [userId])).toEqual([{ n: 1 }]);
      }
    });

    it("gives an ETag from the content: a changed default changes it, equal content keeps it, the revision does not count", async () => {
      const before = await read("u1");
      // Equal content gives an equal ETag, for the same user and for another one.
      expect(etagOf(await read("u1"))).toBe(etagOf(before));
      expect(etagOf(await read("u2"))).toBe(etagOf(before));
      expect(etagOf(before)).toMatch(/^"[A-Za-z0-9_-]{22}"$/);

      // A changed default reaches the user who never wrote anything, and so does the ETag. The revision stays 0.
      await db().run("UPDATE preference_version SET default_json = ? WHERE preference_id = (SELECT id FROM preference WHERE key = 'theme')", ['"dark"']);
      const after = await read("u1");
      expect(after.values.theme).toBe("dark");
      expect(after.revision).toBe(0);
      expect(etagOf(after)).not.toBe(etagOf(before));

      // A write and its undo move the revision to 2 but leave the content, and so the ETag, as it was.
      await setValues(db(), { ...DISPLAY, userId: "u2", set: { theme: "light" } });
      const undone = await setValues(db(), { ...DISPLAY, userId: "u2", unset: ["theme"] });
      expect(undone.revision).toBe(2);
      expect(etagOf(undone)).toBe(etagOf(after));
    });

    it("writes no audit row for a value write, so no user value reaches the audit log", async () => {
      const marker = "marker-7f3a9c";
      const auditRows = async () => db().query<Record<string, unknown>>("SELECT * FROM audit");
      const before = (await auditRows()).length;
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { tags: [marker] } });
      await setValues(db(), { ...GLOBAL, set: { motd: marker } });
      const rows = await auditRows();
      expect(rows).toHaveLength(before);
      expect(JSON.stringify(rows)).not.toContain(marker);
    });

    it("explains a value: nothing stored, a stored value that fits, one that no longer fits and one that is not JSON", async () => {
      const explain = (key: string) => explainValue(db(), { ...DISPLAY, userId: "u1", key });
      expect(await explain("theme")).toEqual({
        key: "theme",
        state: "public",
        type: "string",
        default: "light",
        stored: null,
        storedValid: null,
        value: "light",
        source: "default",
      });
      await setValues(db(), { ...DISPLAY, userId: "u1", set: { theme: "dark", "font.size": 30, tags: ["a"] } });
      expect(await explain("theme")).toMatchObject({ stored: "dark", storedValid: true, value: "dark", source: "user" });

      await db().run("UPDATE preference_version SET constraints_json = ? WHERE preference_id = (SELECT id FROM preference WHERE key = 'font.size')", [
        '{"min":8,"max":20}',
      ]);
      await db().run("UPDATE value SET value_json = ? WHERE preference_id = (SELECT id FROM preference WHERE key = 'tags')", ["{not json"]);
      expect(await explain("font.size")).toEqual({
        key: "font.size",
        state: "public",
        type: "int",
        default: 12,
        stored: 30,
        storedValid: false,
        value: 12,
        source: "default",
      });
      expect(await explain("tags")).toMatchObject({ stored: null, storedValid: false, value: [], source: "default" });

      // It agrees with a read on every key.
      const resolved = await read("u1", { register: false });
      for (const key of Object.keys(resolved.values)) {
        const e = await explain(key);
        expect([e.value, e.source], key).toEqual([resolved.values[key], resolved.sources[key]]);
      }
    });

    it("explains a project-scope value and a deprecated one, and never registers a user", async () => {
      expect(await explainValue(db(), { ...GLOBAL, key: "motd" })).toMatchObject({ stored: null, storedValid: null, value: null, source: "default" });
      // A stored null is a stored value: stored_valid tells it apart from nothing stored.
      await setValues(db(), { ...GLOBAL, set: { motd: null } });
      expect(await explainValue(db(), { ...GLOBAL, key: "motd" })).toMatchObject({ stored: null, storedValid: true, value: null, source: "project" });

      await db().run("UPDATE preference SET state = 'deprecated', deprecated_at = ? WHERE key = 'theme'", [T0]);
      expect(await explainValue(db(), { ...DISPLAY, userId: "ghost", key: "theme" })).toMatchObject({ state: "deprecated", value: "light", source: "default" });
      expect(await db().query("SELECT COUNT(*) AS n FROM app_user")).toEqual([{ n: 0 }]);
    });

    it("refuses to explain a draft, a retired or an unknown key, and checks the user as a read does", async () => {
      await db().run("UPDATE preference SET state = 'retired', retired_at = ? WHERE key = 'tags'", [T0]);
      // motd lives in another segment.
      for (const key of ["beta", "tags", "nope", "motd"]) {
        await expect(explainValue(db(), { ...DISPLAY, userId: "u1", key }), key).rejects.toMatchObject({ code: "preference_not_found", status: 404, key });
      }
      await expect(explainValue(db(), { ...DISPLAY, key: "theme" })).rejects.toMatchObject({ code: "user_required" });
      await expect(explainValue(db(), { ...GLOBAL, userId: "u1", key: "motd" })).rejects.toMatchObject({ code: "user_not_allowed" });
      await expect(explainValue(db(), { ...DISPLAY, userId: "", key: "theme" })).rejects.toMatchObject({ code: "invalid_user_id" });
    });
  });
}
