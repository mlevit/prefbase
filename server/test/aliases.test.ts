import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db/index.js";
import {
  createPreference,
  createProject,
  createSegment,
  deprecatePreference,
  etagOf,
  explainValue,
  publishPreference,
  removeAlias,
  renamePreference,
  renameSegment,
  resolveSegment,
  retirePreference,
  setValues,
  type PreferenceDefinition,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T0 = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T0 };
const at = (t: number) => ({ actor: "admin@example.test", now: () => t });

async function seed(db: Db): Promise<void> {
  await createProject(db, { key: "ink", name: "Ink" }, ctx);
  await createSegment(db, { project: "ink", key: "display", scope: "user" }, ctx);
  await createSegment(db, { project: "ink", key: "global", scope: "project" }, ctx);
  const defs: [string, string, PreferenceDefinition][] = [
    ["display", "theme", { type: "string", default: "light", constraints: { enum: ["light", "dark"] } }],
    ["display", "size", { type: "int", default: 12 }],
    ["global", "motd", { type: "string", nullable: true, default: null }],
  ];
  for (const [segment, key, definition] of defs) {
    await createPreference(db, { project: "ink", segment, key, definition }, ctx);
    await publishPreference(db, { project: "ink", segment, key }, ctx);
  }
}

const DISPLAY = { project: "ink", segment: "display" };

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} rename and aliases`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
      await seed(db());
    });

    const read = (now = T0, segment = "display") => resolveSegment(db(), { project: "ink", segment, userId: "u1", register: true, now: () => now });
    const write = (set: Record<string, unknown>, now = T0, unset?: string[]) =>
      setValues(db(), { ...DISPLAY, userId: "u1", set, ...(unset ? { unset } : {}), now: () => now });
    const definitionVersion = async () => (await db().query<{ definition_version: number }>("SELECT definition_version FROM project"))[0]?.definition_version;

    it("renames a preference, keeps the old key as an alias in reads, and changes the ETag", async () => {
      await write({ theme: "dark" });
      const before = await read();
      const version = await definitionVersion();
      expect(await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "colour-scheme" }, ctx)).toEqual({
        key: "colour-scheme",
        alias: { key: "theme", endsAt: null },
        definitionVersion: (version ?? 0) + 1,
      });
      const after = await read();
      expect(after.values).toEqual({ "colour-scheme": "dark", size: 12, theme: "dark" });
      expect(after.sources).toEqual({ "colour-scheme": "user", size: "default", theme: "user" });
      expect(after.meta).toEqual({ theme: { alias_of: "colour-scheme" } });
      expect(etagOf(after)).not.toBe(etagOf(before));
      // No stored value moved.
      expect(await db().query("SELECT COUNT(*) AS n FROM value")).toEqual([{ n: 1 }]);

      const [audit] = await db().query<{ before_json: string; after_json: string }>("SELECT before_json, after_json FROM audit WHERE action = 'preference.rename'");
      expect(JSON.parse(audit?.before_json ?? "")).toEqual({ segment: "display", key: "theme" });
      expect(JSON.parse(audit?.after_json ?? "")).toMatchObject({ key: "colour-scheme", alias: { key: "theme", endsAt: null } });
    });

    it("writes through a live alias to the preference it points to, and answers with both keys", async () => {
      await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "colour-scheme" }, ctx);
      const written = await write({ theme: "dark" });
      expect(written.values).toEqual({ "colour-scheme": "dark", size: 12, theme: "dark" });
      expect(written.meta.theme).toEqual({ alias_of: "colour-scheme" });
      expect(await db().query("SELECT p.key FROM value v JOIN preference p ON p.id = v.preference_id")).toEqual([{ key: "colour-scheme" }]);
      // A bad value through the alias names the key the caller sent.
      await expect(write({ theme: "blue" })).rejects.toMatchObject({ code: "not_in_enum", key: "theme" });
      // A key and its alias in one write name one preference twice.
      await expect(write({ theme: "dark", "colour-scheme": "light" })).rejects.toMatchObject({ code: "invalid_request" });
      await expect(write({ theme: "dark" }, T0, ["colour-scheme"])).rejects.toMatchObject({ code: "invalid_request" });
      // unset through the alias.
      expect((await write({}, T0, ["theme"])).sources["colour-scheme"]).toBe("default");
    });

    it("carries the deprecation and the stored-value flag to the alias, and serves no alias of a retired preference", async () => {
      await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "colour-scheme" }, ctx);
      await deprecatePreference(db(), { ...DISPLAY, key: "colour-scheme" }, at(T0 + 1));
      const deprecated = { since: T0 + 1, sunset: null, replacedBy: null };
      expect((await read()).meta).toEqual({ "colour-scheme": { deprecated }, theme: { deprecated, alias_of: "colour-scheme" } });
      await retirePreference(db(), { ...DISPLAY, key: "colour-scheme" }, ctx);
      expect(Object.keys((await read()).values)).toEqual(["size"]);
      await expect(write({ theme: "dark" })).rejects.toMatchObject({ code: "preference_retired", key: "theme" });
    });

    it("refuses a new key that is a preference or a live alias, and the same key, a bad key or a past end", async () => {
      await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "colour-scheme" }, ctx);
      await expect(renamePreference(db(), { ...DISPLAY, key: "colour-scheme", newKey: "size" }, ctx)).rejects.toMatchObject({ code: "key_in_use", status: 409, key: "size" });
      await expect(renamePreference(db(), { ...DISPLAY, key: "size", newKey: "theme" }, ctx)).rejects.toMatchObject({ code: "alias_live", status: 409, key: "theme" });
      await expect(createPreference(db(), { ...DISPLAY, key: "theme", definition: { type: "bool", default: false } }, ctx)).rejects.toMatchObject({ code: "alias_live" });
      await expect(renamePreference(db(), { ...DISPLAY, key: "size", newKey: "size" }, ctx)).rejects.toMatchObject({ code: "invalid_request" });
      await expect(renamePreference(db(), { ...DISPLAY, key: "size", newKey: "Size" }, ctx)).rejects.toMatchObject({ code: "invalid_key" });
      await expect(renamePreference(db(), { ...DISPLAY, key: "size", newKey: "font-size", endsAt: T0 }, ctx)).rejects.toMatchObject({ code: "invalid_request" });
      await expect(renamePreference(db(), { ...DISPLAY, key: "nope", newKey: "x" }, ctx)).rejects.toMatchObject({ code: "preference_not_found" });
      // The same key in another segment is not an alias there.
      await createPreference(db(), { project: "ink", segment: "global", key: "theme", definition: { type: "bool", default: false } }, ctx);
    });

    it("ends an alias at endsAt: no longer read, written or blocking, and a later rename can reuse the old key", async () => {
      await write({ theme: "dark" });
      await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "colour-scheme", endsAt: T0 + 1000 }, ctx);
      const live = await read(T0 + 999);
      expect(live.values.theme).toBe("dark");
      const ended = await read(T0 + 1000);
      expect(ended.values).not.toHaveProperty("theme");
      expect(etagOf(ended)).not.toBe(etagOf(live));
      await expect(write({ theme: "dark" }, T0 + 1000)).rejects.toMatchObject({ code: "unknown_preference", key: "theme" });

      // The ended alias blocks nothing: rename back, then away again, which writes a new alias "theme".
      await renamePreference(db(), { ...DISPLAY, key: "colour-scheme", newKey: "theme" }, at(T0 + 2000));
      await removeAlias(db(), { ...DISPLAY, key: "colour-scheme" }, at(T0 + 2001));
      await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "scheme" }, at(T0 + 3000));
      expect((await read(T0 + 3001)).values).toEqual({ scheme: "dark", size: 12, theme: "dark" });
    });

    it("explains through a live alias as the preference it points to, with the key as asked and alias_of", async () => {
      await write({ theme: "dark" });
      await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "colour-scheme", endsAt: T0 + 1000 }, ctx);
      const explain = (key: string, now = T0) => explainValue(db(), { ...DISPLAY, userId: "u1", key, now: () => now });
      const base = { state: "public", type: "string", default: "light", stored: "dark", storedValid: true, value: "dark", source: "user" };
      expect(await explain("colour-scheme")).toEqual({ key: "colour-scheme", ...base });
      expect(await explain("theme")).toEqual({ key: "theme", ...base, aliasOf: "colour-scheme" });
      // An alias with a stored value that no longer fits explains it as the current key does.
      await db().run("UPDATE value SET value_json = '\"blue\"'");
      expect(await explain("theme")).toMatchObject({ key: "theme", aliasOf: "colour-scheme", stored: "blue", storedValid: false, value: "light", source: "default" });
      // The alias ends on the injected clock.
      await expect(explain("theme", T0 + 1000)).rejects.toMatchObject({ code: "preference_not_found", status: 404, key: "theme" });
      expect(await explain("colour-scheme", T0 + 1000)).toMatchObject({ key: "colour-scheme" });
    });

    it("explains no alias of a retired preference or of a key that never existed", async () => {
      await renamePreference(db(), { ...DISPLAY, key: "theme", newKey: "colour-scheme" }, ctx);
      const explain = (key: string) => explainValue(db(), { ...DISPLAY, userId: "u1", key, now: () => T0 });
      await expect(explain("nope")).rejects.toMatchObject({ code: "preference_not_found" });
      await deprecatePreference(db(), { ...DISPLAY, key: "colour-scheme" }, ctx);
      expect(await explain("theme")).toMatchObject({ state: "deprecated", aliasOf: "colour-scheme" });
      await retirePreference(db(), { ...DISPLAY, key: "colour-scheme" }, ctx);
      await expect(explain("theme")).rejects.toMatchObject({ code: "preference_not_found" });
    });

    it("chains renames, and removes an alias", async () => {
      await renamePreference(db(), { ...DISPLAY, key: "size", newKey: "font-size" }, ctx);
      await renamePreference(db(), { ...DISPLAY, key: "font-size", newKey: "text-size" }, ctx);
      expect((await read()).meta).toEqual({ size: { alias_of: "text-size" }, "font-size": { alias_of: "text-size" } });

      await removeAlias(db(), { ...DISPLAY, key: "size" }, ctx);
      expect((await read()).values).not.toHaveProperty("size");
      await expect(write({ size: 3 })).rejects.toMatchObject({ code: "unknown_preference" });
      await expect(removeAlias(db(), { ...DISPLAY, key: "size" }, ctx)).rejects.toMatchObject({ code: "alias_not_found", status: 404 });
      // Once removed, the key is free for a new preference.
      await createPreference(db(), { ...DISPLAY, key: "size", definition: { type: "int", default: 1 } }, ctx);
      expect(await db().query("SELECT action FROM audit WHERE action = 'alias.remove'")).toEqual([{ action: "alias.remove" }]);
    });

    it("renames a segment: the old segment key reads and writes the segment until the alias is removed", async () => {
      await setValues(db(), { project: "ink", segment: "global", set: { motd: "Hello" } });
      const version = await definitionVersion();
      expect(await renameSegment(db(), { project: "ink", segment: "global", newKey: "site" }, ctx)).toEqual({
        key: "site",
        alias: { key: "global", endsAt: null },
        definitionVersion: (version ?? 0) + 1,
      });
      const viaAlias = await resolveSegment(db(), { project: "ink", segment: "global", register: false });
      expect(viaAlias.values).toEqual({ motd: "Hello" });
      expect(await resolveSegment(db(), { project: "ink", segment: "site", register: false })).toEqual(viaAlias);
      expect((await setValues(db(), { project: "ink", segment: "global", set: { motd: "Hi" } })).values.motd).toBe("Hi");

      await expect(renameSegment(db(), { project: "ink", segment: "display", newKey: "site" }, ctx)).rejects.toMatchObject({ code: "key_in_use" });
      await expect(renameSegment(db(), { project: "ink", segment: "display", newKey: "global" }, ctx)).rejects.toMatchObject({ code: "alias_live" });
      await expect(createSegment(db(), { project: "ink", key: "global", scope: "user" }, ctx)).rejects.toMatchObject({ code: "alias_live" });

      await removeAlias(db(), { project: "ink", segment: "global" }, ctx);
      await expect(resolveSegment(db(), { project: "ink", segment: "global", register: false })).rejects.toMatchObject({ code: "segment_not_found" });
      await createSegment(db(), { project: "ink", key: "global", scope: "user" }, ctx);
    });

    it("ends a segment alias at endsAt", async () => {
      await renameSegment(db(), { project: "ink", segment: "display", newKey: "screen", endsAt: T0 + 10 }, ctx);
      expect((await read(T0 + 9, "display")).values).toHaveProperty("theme");
      await expect(read(T0 + 10, "display")).rejects.toMatchObject({ code: "segment_not_found" });
      expect((await read(T0 + 10, "screen")).values).toHaveProperty("theme");
    });
  });
}
