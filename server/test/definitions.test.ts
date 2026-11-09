import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import {
  createPreference,
  createProject,
  createSegment,
  listDefinitions,
  PrefbaseError,
  publishPreference,
  type PreferenceDefinition,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T };
const THEME: PreferenceDefinition = { type: "string", default: "light", constraints: { enum: ["light", "dark"] }, description: "Colour scheme" };

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} definitions`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
    });

    it("creates a project with definition_version 0, and refuses a duplicate or a bad key or name", async () => {
      const project = await createProject(db(), { key: "ink", name: "Ink", description: "Notes" }, ctx);
      expect(project).toMatchObject({ key: "ink", name: "Ink", description: "Notes", definitionVersion: 0 });
      expect(await db().query("SELECT key, definition_version, created_at FROM project")).toEqual([{ key: "ink", definition_version: 0, created_at: T }]);

      await expect(createProject(db(), { key: "ink", name: "Again" }, ctx)).rejects.toMatchObject({ code: "already_exists", status: 409, key: "ink" });
      await expect(createProject(db(), { key: "Ink", name: "Ink" }, ctx)).rejects.toMatchObject({ code: "invalid_key", status: 422 });
      await expect(createProject(db(), { key: "drift", name: "" }, ctx)).rejects.toMatchObject({ code: "invalid_definition" });
      expect(await db().query("SELECT key FROM project")).toEqual([{ key: "ink" }]);
    });

    it("creates segments in order and refuses a duplicate, a bad scope or an unknown project", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      expect(await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx)).toMatchObject({ key: "display", scope: "user", position: 0 });
      expect(await createSegment(db(), { project: "ink", key: "global", scope: "project" }, ctx)).toMatchObject({ key: "global", scope: "project", position: 1 });

      await expect(createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx)).rejects.toMatchObject({ code: "already_exists" });
      await expect(createSegment(db(), { project: "ink", key: "x", scope: "team" as "user" }, ctx)).rejects.toMatchObject({ code: "invalid_definition" });
      await expect(createSegment(db(), { project: "nope", key: "x", scope: "user" }, ctx)).rejects.toMatchObject({ code: "project_not_found", status: 404 });
      await expect(createSegment(db(), { project: "ink", key: "a b", scope: "user" }, ctx)).rejects.toMatchObject({ code: "invalid_key" });
    });

    it("creates a preference as a draft with an unpublished version 1", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx);
      const pref = await createPreference(db(), { project: "ink", segment: "display", key: "theme", definition: THEME, note: "first cut" }, ctx);
      expect(pref).toMatchObject({ project: "ink", segment: "display", key: "theme", state: "draft", version: 1 });

      expect(await db().query("SELECT key, state, current_version FROM preference")).toEqual([{ key: "theme", state: "draft", current_version: null }]);
      expect(
        await db().query(
          "SELECT version, type, element_json, nullable, default_json, constraints_json, description, note, created_by, published_at FROM preference_version",
        ),
      ).toEqual([
        {
          version: 1,
          type: "string",
          element_json: null,
          nullable: 0,
          default_json: '"light"',
          constraints_json: '{"enum":["light","dark"]}',
          description: "Colour scheme",
          note: "first cut",
          created_by: ctx.actor,
          published_at: null,
        },
      ]);
    });

    it("refuses a duplicate preference key in a segment, and allows the key in another segment", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx);
      await createSegment(db(), { project: "ink", key: "global", scope: "project" }, ctx);
      await createPreference(db(), { project: "ink", segment: "display", key: "theme", definition: THEME }, ctx);
      await expect(createPreference(db(), { project: "ink", segment: "display", key: "theme", definition: THEME }, ctx)).rejects.toMatchObject({
        code: "already_exists",
        status: 409,
      });
      await createPreference(db(), { project: "ink", segment: "global", key: "theme", definition: THEME }, ctx);
      expect(await db().query("SELECT COUNT(*) AS n FROM preference_version")).toEqual([{ n: 2 }]);
    });

    it("refuses a bad definition, a function and an unknown segment, and writes nothing", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx);
      const make = (key: string, definition: unknown, segment = "display") =>
        createPreference(db(), { project: "ink", segment, key, definition: definition as PreferenceDefinition }, ctx);

      await expect(make("size", { type: "int", default: 50, constraints: { max: 10 } })).rejects.toMatchObject({ code: "invalid_default", key: "size" });
      await expect(make("calc", { type: "function", default: 1 })).rejects.toMatchObject({ code: "function_not_available" });
      await expect(make("Bad", THEME)).rejects.toMatchObject({ code: "invalid_key" });
      await expect(make("theme", THEME, "nope")).rejects.toMatchObject({ code: "segment_not_found", status: 404 });
      expect(await db().query("SELECT key FROM preference")).toEqual([]);
      // Only the project and the segment were audited.
      expect(await db().query("SELECT action FROM audit ORDER BY action")).toEqual([{ action: "project.create" }, { action: "segment.create" }]);
    });

    it("keeps only known definition fields when it stores a definition", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx);
      await createPreference(db(), { project: "ink", segment: "display", key: "size", definition: { type: "int", default: 3, constraints: {} } }, ctx);
      expect(await db().query("SELECT constraints_json, description FROM preference_version")).toEqual([{ constraints_json: null, description: null }]);
    });

    it("publishes a draft: public, current_version, published stamp and definition_version + 1", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx);
      await createPreference(db(), { project: "ink", segment: "display", key: "theme", definition: THEME }, ctx);
      await createPreference(db(), { project: "ink", segment: "display", key: "size", definition: { type: "int", default: 12 } }, ctx);

      const later = { actor: "publisher@example.test", now: () => T + 1000 };
      expect(await publishPreference(db(), { project: "ink", segment: "display", key: "theme" }, later)).toEqual({
        key: "theme",
        state: "public",
        version: 1,
        definitionVersion: 1,
      });
      expect(await db().query("SELECT state, current_version FROM preference WHERE key = ?", ["theme"])).toEqual([{ state: "public", current_version: 1 }]);
      expect(await db().query("SELECT published_at, published_by FROM preference_version v JOIN preference p ON p.id = v.preference_id WHERE p.key = ?", ["theme"])).toEqual([
        { published_at: T + 1000, published_by: "publisher@example.test" },
      ]);
      expect((await publishPreference(db(), { project: "ink", segment: "display", key: "size" }, ctx)).definitionVersion).toBe(2);
      expect(await db().query("SELECT definition_version FROM project")).toEqual([{ definition_version: 2 }]);

      await expect(publishPreference(db(), { project: "ink", segment: "display", key: "theme" }, ctx)).rejects.toMatchObject({ code: "not_draft", status: 409 });
      await expect(publishPreference(db(), { project: "ink", segment: "display", key: "nope" }, ctx)).rejects.toMatchObject({
        code: "preference_not_found",
        status: 404,
      });
      expect(await db().query("SELECT definition_version FROM project")).toEqual([{ definition_version: 2 }]);
    });

    it("publishes a draft once when two publishes race", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx);
      await createPreference(db(), { project: "ink", segment: "display", key: "theme", definition: THEME }, ctx);
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () => publishPreference(db(), { project: "ink", segment: "display", key: "theme" }, ctx)),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "not_draft" });
      expect(await db().query("SELECT definition_version FROM project")).toEqual([{ definition_version: 1 }]);
    });

    it("lists published definitions, and drafts and retired ones only with includeDrafts", async () => {
      await createProject(db(), { key: "ink", name: "Ink" }, ctx);
      await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ctx);
      await createSegment(db(), { project: "ink", key: "global", scope: "project" }, ctx);
      await createSegment(db(), { project: "ink", key: "legacy", scope: "user" }, ctx);
      await db().run("UPDATE segment SET state = 'retired', retired_at = ? WHERE key = 'legacy'", [T]);
      const defs: [string, string, PreferenceDefinition][] = [
        ["display", "theme", THEME],
        ["display", "size", { type: "int", default: 12 }],
        ["display", "old", { type: "bool", default: false }],
        ["global", "motd", { type: "string", nullable: true, default: null }],
      ];
      for (const [segment, key, definition] of defs) {
        await createPreference(db(), { project: "ink", segment, key, definition }, ctx);
        await publishPreference(db(), { project: "ink", segment, key }, ctx);
      }
      await createPreference(db(), { project: "ink", segment: "display", key: "beta", definition: { type: "bool", default: false } }, ctx);
      await db().run("UPDATE preference SET state = 'retired', retired_at = ? WHERE key = 'old'", [T]);
      await db().run(
        "UPDATE preference SET state = 'deprecated', deprecated_at = ?, sunset_at = NULL, replaced_by = (SELECT id FROM preference WHERE key = 'motd') WHERE key = 'size'",
        [T + 5],
      );

      const listing = await listDefinitions(db(), "ink");
      expect(listing.project).toEqual({ key: "ink", name: "Ink", description: null, definitionVersion: 4 });
      expect(listing.segments).toEqual([
        { key: "display", scope: "user", position: 0, description: null, state: "active" },
        { key: "global", scope: "project", position: 1, description: null, state: "active" },
      ]);
      expect(listing.preferences.map((p) => [p.segment, p.scope, p.key, p.state, p.version])).toEqual([
        ["display", "user", "size", "deprecated", 1],
        ["display", "user", "theme", "public", 1],
        ["global", "project", "motd", "public", 1],
      ]);
      expect(listing.preferences[0]?.deprecated).toEqual({ since: T + 5, sunset: null, replacedBy: { segment: "global", key: "motd" } });
      expect(listing.preferences[1]?.definition).toEqual({ ...THEME, nullable: false });
      expect(listing.preferences[1]).not.toHaveProperty("deprecated");

      const admin = await listDefinitions(db(), "ink", { includeDrafts: true });
      expect(admin.preferences.map((p) => [p.key, p.state])).toEqual([
        ["beta", "draft"],
        ["old", "retired"],
        ["size", "deprecated"],
        ["theme", "public"],
        ["motd", "public"],
      ]);
      // The admin view lists a retired segment too, with its state.
      expect(admin.segments.map((s) => [s.key, s.state])).toEqual([
        ["display", "active"],
        ["global", "active"],
        ["legacy", "retired"],
      ]);
      await expect(listDefinitions(db(), "nope")).rejects.toBeInstanceOf(PrefbaseError);
    });

    it("audits every definition change with actor, action, target and after", async () => {
      // A clock that moves 1 ms per call, so the audit rows sort by time.
      let t = T;
      const ticking = { actor: ctx.actor, now: () => ++t };
      const p = await createProject(db(), { key: "ink", name: "Ink" }, ticking);
      const s = await createSegment(db(), { project: "ink", key: "display", scope: "user" }, ticking);
      const pref = await createPreference(db(), { project: "ink", segment: "display", key: "theme", definition: THEME }, ticking);
      await publishPreference(db(), { project: "ink", segment: "display", key: "theme" }, ticking);

      const rows = await db().query<{ project_id: string; actor: string; action: string; target_kind: string; target_id: string; before_json: null; after_json: string; created_at: number }>(
        "SELECT project_id, actor, action, target_kind, target_id, before_json, after_json, created_at FROM audit ORDER BY created_at",
      );
      expect(rows.map((r) => [r.action, r.target_kind, r.target_id, r.actor, r.project_id, r.created_at, r.before_json])).toEqual([
        ["project.create", "project", p.id, ctx.actor, p.id, T + 1, null],
        ["segment.create", "segment", s.id, ctx.actor, p.id, T + 2, null],
        ["preference.create", "preference", pref.id, ctx.actor, p.id, T + 3, null],
        ["preference.publish", "preference", pref.id, ctx.actor, p.id, T + 4, null],
      ]);
      expect(JSON.parse(rows[2]?.after_json ?? "")).toEqual({
        segment: "display",
        key: "theme",
        state: "draft",
        version: 1,
        definition: { ...THEME, nullable: false },
      });
      expect(JSON.parse(rows[3]?.after_json ?? "")).toEqual({ segment: "display", key: "theme", state: "public", version: 1, definitionVersion: 1 });
    });
  });
}
