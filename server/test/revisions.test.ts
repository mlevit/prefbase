import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db/index.js";
import {
  createPreference,
  createProject,
  createRevision,
  createSegment,
  deprecatePreference,
  diffRevision,
  discardRevision,
  listDefinitions,
  publishPreference,
  publishRevision,
  resolveSegment,
  retirePreference,
  setValues,
  type PreferenceDefinition,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T0 = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T0 };
const SIZE: PreferenceDefinition = { type: "int", default: 12, constraints: { min: 8, max: 40 }, description: "Font size" };
const THEME: PreferenceDefinition = { type: "string", default: "light", constraints: { enum: ["light", "dark"] } };

async function seed(db: Db): Promise<void> {
  await createProject(db, { key: "ink", name: "Ink" }, ctx);
  await createSegment(db, { project: "ink", key: "display", scope: "user" }, ctx);
  for (const [key, definition] of [
    ["size", SIZE],
    ["theme", THEME],
  ] as const) {
    await createPreference(db, { project: "ink", segment: "display", key, definition }, ctx);
    await publishPreference(db, { project: "ink", segment: "display", key }, ctx);
  }
  await createPreference(db, { project: "ink", segment: "display", key: "beta", definition: { type: "bool", default: false } }, ctx);
}

const P = (key: string) => ({ project: "ink", segment: "display", key });

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} revisions`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
      await seed(db());
    });

    const versions = (key: string) =>
      db().query<{ version: number; default_json: string; constraints_json: string | null; published_at: number | null; published_by: string | null }>(
        "SELECT v.version, v.default_json, v.constraints_json, v.published_at, v.published_by FROM preference_version v JOIN preference p ON p.id = v.preference_id WHERE p.key = ? ORDER BY v.version",
        [key],
      );
    const current = async (key: string) => (await db().query<{ current_version: number }>("SELECT current_version FROM preference WHERE key = ?", [key]))[0]?.current_version;
    const definitionVersion = async () => (await db().query<{ definition_version: number }>("SELECT definition_version FROM project"))[0]?.definition_version;
    const read = () => resolveSegment(db(), { project: "ink", segment: "display", userId: "u1", register: false });

    it("stores a pending revision as version N+1 that nothing serves until it is published", async () => {
      const revision = await createRevision(db(), { ...P("size"), patch: { default: 14, description: "Text size" }, note: "bigger" }, ctx);
      expect(revision).toEqual({
        key: "size",
        version: 2,
        definition: { type: "int", nullable: false, default: 14, constraints: { min: 8, max: 40 }, description: "Text size" },
        class: "safe",
        reasons: ["safe: default changed", "safe: description changed"],
      });
      expect(await versions("size")).toMatchObject([{ version: 1, published_at: T0 }, { version: 2, published_at: null, published_by: null }]);
      expect(await current("size")).toBe(1);
      expect((await read()).values.size).toBe(12);
      expect((await listDefinitions(db(), "ink")).preferences.find((p) => p.key === "size")).toMatchObject({ version: 1, definition: { default: 12 } });
      expect(await db().query("SELECT note, created_by FROM preference_version WHERE version = 2")).toEqual([{ note: "bigger", created_by: ctx.actor }]);
    });

    it("keeps at most one pending revision, and a discard frees the slot", async () => {
      await createRevision(db(), { ...P("size"), patch: { default: 14 } }, ctx);
      await expect(createRevision(db(), { ...P("size"), patch: { default: 15 } }, ctx)).rejects.toMatchObject({ code: "revision_pending", status: 409, key: "size" });
      expect(await discardRevision(db(), P("size"), ctx)).toEqual({ key: "size", version: 2 });
      expect((await versions("size")).map((v) => v.version)).toEqual([1]);
      await expect(discardRevision(db(), P("size"), ctx)).rejects.toMatchObject({ code: "no_pending_revision", status: 404 });
      expect((await createRevision(db(), { ...P("size"), patch: { default: 15 } }, ctx)).version).toBe(2);

      // Two creates at the same time leave one pending revision.
      await discardRevision(db(), P("size"), ctx);
      const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => createRevision(db(), { ...P("size"), patch: { default: 20 + i } }, ctx)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((await versions("size")).map((v) => v.version)).toEqual([1, 2]);
    });

    it("refuses a revision of a draft or a retired preference, a scope change, an unknown field and a definition that does not hold", async () => {
      await expect(createRevision(db(), { ...P("beta"), patch: { default: true } }, ctx)).rejects.toMatchObject({ code: "preference_draft", status: 409 });
      await expect(createRevision(db(), { ...P("size"), patch: { scope: "project" } as never }, ctx)).rejects.toMatchObject({
        code: "invalid_definition",
        message: expect.stringContaining("scope") as unknown,
      });
      await expect(createRevision(db(), { ...P("size"), patch: { function_source: "x" } as never }, ctx)).rejects.toMatchObject({ code: "invalid_definition" });
      await expect(createRevision(db(), { ...P("size"), patch: {} }, ctx)).rejects.toMatchObject({ code: "invalid_definition" });
      await expect(createRevision(db(), { ...P("size"), patch: { constraints: { min: 8, max: 10 } } }, ctx)).rejects.toMatchObject({ code: "invalid_default" });
      await expect(createRevision(db(), { ...P("size"), patch: { type: "function" } }, ctx)).rejects.toMatchObject({ code: "function_not_available" });
      await expect(createRevision(db(), { ...P("size"), patch: { default: 12 } }, ctx)).rejects.toMatchObject({ code: "invalid_request" });
      await expect(createRevision(db(), { ...P("nope"), patch: { default: 1 } }, ctx)).rejects.toMatchObject({ code: "preference_not_found" });
      await deprecatePreference(db(), P("theme"), ctx);
      await retirePreference(db(), P("theme"), ctx);
      await expect(createRevision(db(), { ...P("theme"), patch: { default: "dark" } }, ctx)).rejects.toMatchObject({ code: "preference_retired", status: 410 });
      expect(await db().query("SELECT COUNT(*) AS n FROM preference_version WHERE published_at IS NULL")).toEqual([{ n: 1 }]); // only the draft
    });

    it("replaces a patched field whole, and null removes element, constraints or description", async () => {
      // A list to an int needs the element removed.
      await createPreference(db(), { ...P("tags"), definition: { type: "list", element: { type: "string" }, default: [] } }, ctx);
      await publishPreference(db(), P("tags"), ctx);
      const toInt = await createRevision(db(), { ...P("tags"), patch: { type: "int", element: null, default: 0 } }, ctx);
      expect(toInt.definition).toEqual({ type: "int", nullable: false, default: 0 });
      expect(toInt.class).toBe("migrating");

      const loose = await createRevision(db(), { ...P("size"), patch: { constraints: null, description: null } }, ctx);
      expect(loose.definition).toEqual({ type: "int", nullable: false, default: 12 });
      await discardRevision(db(), P("size"), ctx);
      const maxOnly = await createRevision(db(), { ...P("size"), patch: { constraints: { max: 60 } } }, ctx);
      expect(maxOnly.definition.constraints).toEqual({ max: 60 });
    });

    it("diffs the pending revision field by field", async () => {
      await createRevision(db(), { ...P("theme"), patch: { constraints: { enum: ["light", "dark", "sepia"], maxLength: 10 }, description: "Colours" } }, ctx);
      expect(await diffRevision(db(), P("theme"))).toEqual({
        key: "theme",
        from: { version: 1, definition: { type: "string", nullable: false, default: "light", constraints: { enum: ["light", "dark"] } } },
        to: {
          version: 2,
          definition: { type: "string", nullable: false, default: "light", constraints: { enum: ["light", "dark", "sepia"], maxLength: 10 }, description: "Colours" },
        },
        changes: [
          { field: "constraints.enum", before: ["light", "dark"], after: ["light", "dark", "sepia"] },
          { field: "constraints.maxLength", after: 10 },
          { field: "description", after: "Colours" },
        ],
        class: "migrating",
        reasons: ['widening: enum widened: "sepia" added', "migrating: maxLength added", "safe: description changed"],
      });
      await expect(diffRevision(db(), P("size"))).rejects.toMatchObject({ code: "no_pending_revision" });
      await expect(diffRevision(db(), P("beta"))).rejects.toMatchObject({ code: "no_pending_revision" });
    });

    it("publishes a safe change: current version, published stamp, definition_version + 1, audit, and reads follow", async () => {
      const before = await definitionVersion();
      await createRevision(db(), { ...P("size"), patch: { default: 16 } }, ctx);
      const later = { actor: "publisher@example.test", now: () => T0 + 5 };
      expect(await publishRevision(db(), P("size"), later)).toEqual({
        key: "size",
        version: 2,
        class: "safe",
        reasons: ["safe: default changed"],
        definitionVersion: (before ?? 0) + 1,
      });
      expect(await current("size")).toBe(2);
      expect((await versions("size"))[1]).toMatchObject({ version: 2, published_at: T0 + 5, published_by: "publisher@example.test" });
      expect((await read()).values.size).toBe(16);
      const [audit] = await db().query<{ before_json: string; after_json: string; actor: string }>(
        "SELECT before_json, after_json, actor FROM audit WHERE action = 'preference.revision.publish'",
      );
      expect(audit?.actor).toBe("publisher@example.test");
      expect(JSON.parse(audit?.before_json ?? "")).toMatchObject({ version: 1, definition: { default: 12 } });
      expect(JSON.parse(audit?.after_json ?? "")).toMatchObject({ version: 2, definition: { default: 16 }, class: "safe" });
      await expect(publishRevision(db(), P("size"), ctx)).rejects.toMatchObject({ code: "no_pending_revision" });
    });

    it("publishes a widening change at once, and a value that needs it can then be written", async () => {
      await expect(setValues(db(), { project: "ink", segment: "display", userId: "u1", set: { theme: "sepia" } })).rejects.toMatchObject({ code: "not_in_enum" });
      await createRevision(db(), { ...P("theme"), patch: { constraints: { enum: ["light", "dark", "sepia"] } } }, ctx);
      expect((await publishRevision(db(), P("theme"), ctx)).class).toBe("widening");
      expect((await setValues(db(), { project: "ink", segment: "display", userId: "u1", set: { theme: "sepia" } })).values.theme).toBe("sepia");
    });

    it("refuses to publish a migrating change with needs_migration and names the converters that fit", async () => {
      await createRevision(db(), { ...P("size"), patch: { type: "string", constraints: null, default: "12" } }, ctx);
      await expect(publishRevision(db(), P("size"), ctx)).rejects.toMatchObject({
        code: "needs_migration",
        status: 422,
        key: "size",
        expected: "a safe or widening change",
        hint: expect.stringContaining("format, map, default") as unknown,
        message: expect.stringContaining("type int to string") as unknown,
      });
      await discardRevision(db(), P("size"), ctx);
      await createRevision(db(), { ...P("size"), patch: { constraints: { min: 8, max: 20 } } }, ctx);
      await expect(publishRevision(db(), P("size"), ctx)).rejects.toMatchObject({ code: "needs_migration", hint: expect.stringContaining("clamp, default") as unknown });
      // Nothing moved: the revision is still pending and version 1 still serves.
      expect(await current("size")).toBe(1);
      expect((await versions("size")).map((v) => [v.version, v.published_at])).toEqual([
        [1, T0],
        [2, null],
      ]);
    });

    it("never changes a published version, and versions only go forward", async () => {
      await createRevision(db(), { ...P("size"), patch: { default: 14 } }, ctx);
      await publishRevision(db(), P("size"), ctx);
      const published = await versions("size");
      await createRevision(db(), { ...P("size"), patch: { default: 18 } }, ctx);
      await discardRevision(db(), P("size"), ctx);
      await createRevision(db(), { ...P("size"), patch: { default: 12 } }, ctx);
      await publishRevision(db(), P("size"), ctx);
      const after = await versions("size");
      expect(after.slice(0, 2)).toEqual(published);
      expect(after.map((v) => [v.version, v.default_json])).toEqual([
        [1, "12"],
        [2, "14"],
        [3, "12"],
      ]);
      await expect(discardRevision(db(), P("size"), ctx)).rejects.toMatchObject({ code: "no_pending_revision" });
    });

    it("publishes once when two publishes race, and refuses a pending revision of a retired preference", async () => {
      await createRevision(db(), { ...P("size"), patch: { default: 14 } }, ctx);
      const results = await Promise.allSettled(Array.from({ length: 4 }, () => publishRevision(db(), P("size"), ctx)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "no_pending_revision" });

      await createRevision(db(), { ...P("theme"), patch: { default: "dark" } }, ctx);
      await deprecatePreference(db(), P("theme"), ctx);
      await retirePreference(db(), P("theme"), ctx);
      await expect(publishRevision(db(), P("theme"), ctx)).rejects.toMatchObject({ code: "preference_retired" });
      expect(await discardRevision(db(), P("theme"), ctx)).toEqual({ key: "theme", version: 2 });
    });
  });
}
