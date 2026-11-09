import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { DAY_MS, recordRead } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, T0, type CallOptions, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const DEMO = "/api/admin/projects/demo";
const THEME = `${DEMO}/segments/prefs/preferences/theme`;

/** Every route this slice adds, with a body that passes its schema, for the refusals every admin route shares. */
function routes(project: string): [string, string, unknown?][] {
  const p = `/api/admin/projects/${project}`;
  const k = `${p}/segments/prefs/preferences/theme`;
  const file = { project, definition_version: 0, segments: [] };
  return [
    ["PATCH", p, { name: "Renamed" }],
    ["POST", `${p}/retire`],
    ["GET", `${p}/usage`],
    ["POST", `${p}/purge-retired`, {}],
    ["PATCH", `${p}/segments/prefs`, { description: "x" }],
    ["POST", `${p}/segments/prefs/rename`, { newKey: "prefs2" }],
    ["POST", `${p}/segments/prefs/retire`],
    ["POST", `${p}/segments/prefs/restore`],
    ["GET", k],
    ["PATCH", k, { patch: { default: "dark" } }],
    ["DELETE", k, { confirm: "theme" }],
    ["POST", `${k}/revision`, { patch: { default: "dark" } }],
    ["GET", `${k}/revision`],
    ["DELETE", `${k}/revision`],
    ["POST", `${k}/revision/publish`],
    ["POST", `${k}/move`, { to: "deprecated" }],
    ["POST", `${k}/rename`, { newKey: "colour" }],
    ["DELETE", `${k}/aliases/old`],
    ["GET", `${p}/definition`],
    ["POST", `${p}/definition/plan`, { definition: file }],
    ["PUT", `${p}/definition`, { definition: file, plan_hash: "0".repeat(64) }],
  ];
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} /api/admin lifecycle routes`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });

    const call = (h: Harness, method: string, path: string, options: CallOptions = {}) => h.call(method, path, options);
    const definitionVersion = async () => (await db().query<{ v: number }>("SELECT definition_version AS v FROM project WHERE key = 'demo'"))[0]?.v;

    it("refuses each new route without a credential, with a project token, for another project, and cross-origin with a cookie", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const before = { version: await definitionVersion(), audit: (await db().query("SELECT id FROM audit")).length };
      for (const [method, path, body] of routes("demo")) {
        const withBody = body === undefined ? {} : { body };
        await expectError(await call(h, method, path, withBody), 401, "unauthorized");
        await expectError(await call(h, method, path, { ...withBody, token: tokens.TOKEN }), 403, "project_token_not_allowed");
        if (method !== "GET") {
          await expectError(await call(h, method, path, { ...withBody, cookie, origin: "http://evil.test" }), 403, "cross_origin");
          await expectError(await call(h, method, path, { ...withBody, cookie, origin: null }), 403, "cross_origin");
        }
      }
      for (const [method, path, body] of routes("nope")) {
        await expectError(await call(h, method, path, { ...(body === undefined ? {} : { body }), token: tokens.ADMIN_TOKEN }), 404, "project_not_found");
      }
      expect({ version: await definitionVersion(), audit: (await db().query("SELECT id FROM audit")).length }).toEqual(before);
    });

    it("changes a project's name and description, and retires it only when every preference is retired", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      const changed = await call(h, "PATCH", "/api/admin/projects/other", { cookie, body: { name: "Other app", description: "The second app" } });
      expect(changed.status).toBe(200);
      expect(await json(changed)).toMatchObject({ key: "other", name: "Other app", description: "The second app", state: "active" });
      await expectError(await call(h, "PATCH", "/api/admin/projects/other", { cookie, body: {} }), 400, "invalid_request");
      await expectError(await call(h, "PATCH", "/api/admin/projects/other", { cookie, body: { name: "" } }), 422, "invalid_definition");

      const inUse = await expectError(await call(h, "POST", "/api/admin/projects/other/retire", { cookie }), 409, "project_in_use");
      expect(inUse.error).toBe("1 preference is not retired");
      const theme = "/api/admin/projects/other/segments/prefs/preferences/theme";
      expect((await call(h, "POST", `${theme}/move`, { cookie, body: { to: "deprecated" } })).status).toBe(200);
      expect((await call(h, "POST", `${theme}/move`, { cookie, body: { to: "retired" } })).status).toBe(200);
      const retired = await call(h, "POST", "/api/admin/projects/other/retire", { cookie });
      expect(retired.status).toBe(200);
      expect(await json(retired)).toMatchObject({ key: "other", state: "retired" });
      await expectError(await call(h, "POST", "/api/admin/projects/other/retire", { cookie }), 409, "invalid_transition");
      await expectError(await call(h, "POST", "/api/admin/projects/other/segments", { cookie, body: { key: "more", scope: "user" } }), 409, "project_retired");
      await expectError(await call(h, "POST", `${theme}/move`, { cookie, body: { to: "deprecated" } }), 409, "project_retired");

      const audit = await json<{ entries: { action: string; actor: string; before: unknown; after: unknown }[] }>(await call(h, "GET", "/api/admin/projects/other/audit", { cookie }));
      expect(audit.entries.slice(0, 4).map((e) => [e.action, e.actor])).toEqual([
        ["project.retire", "admin:root"],
        ["preference.retire", "admin:root"],
        ["preference.deprecate", "admin:root"],
        ["project.update", "admin:root"],
      ]);
      expect(audit.entries[3]).toMatchObject({ before: { name: "Other", description: null }, after: { name: "Other app", description: "The second app" } });
    });

    it("moves, describes, renames, retires and restores a segment", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      expect(await definitionVersion()).toBe(6);
      const moved = await call(h, "PATCH", `${DEMO}/segments/site`, { cookie, body: { position: 0 } });
      expect(await json(moved)).toMatchObject({ key: "site", position: 0, state: "active", retiredAt: null });
      const listing = await json<{ segments: { key: string; position: number }[] }>(await call(h, "GET", `${DEMO}/definitions`, { cookie }));
      expect(listing.segments.map((s) => [s.key, s.position])).toEqual([
        ["site", 0],
        ["prefs", 1],
      ]);
      expect(await definitionVersion()).toBe(7);
      expect(await json(await call(h, "PATCH", `${DEMO}/segments/site`, { cookie, body: { description: "Shared settings" } }))).toMatchObject({ description: "Shared settings" });
      expect(await definitionVersion()).toBe(7);
      await expectError(await call(h, "PATCH", `${DEMO}/segments/site`, { cookie, body: {} }), 400, "invalid_request");
      await expectError(await call(h, "PATCH", `${DEMO}/segments/site`, { cookie, body: { position: -1 } }), 400, "invalid_request");
      await expectError(await call(h, "PATCH", `${DEMO}/segments/nope`, { cookie, body: { position: 1 } }), 404, "segment_not_found");

      const renamed = await call(h, "POST", `${DEMO}/segments/site/rename`, { cookie, body: { newKey: "shared" } });
      expect(await json(renamed)).toEqual({ key: "shared", alias: { key: "site", endsAt: null }, definitionVersion: 8 });
      expect((await call(h, "GET", "/api/v1/projects/demo/segments/site", { token: tokens.TOKEN })).status).toBe(200);
      await expectError(await call(h, "POST", `${DEMO}/segments/shared/rename`, { cookie, body: { newKey: "prefs" } }), 409, "key_in_use");

      await expectError(await call(h, "POST", `${DEMO}/segments/shared/retire`, { cookie }), 409, "segment_in_use");
      for (const key of ["motd", "maintenance"]) {
        for (const to of ["deprecated", "retired"]) {
          expect((await call(h, "POST", `${DEMO}/segments/shared/preferences/${key}/move`, { cookie, body: { to } })).status).toBe(200);
        }
      }
      const retired = await call(h, "POST", `${DEMO}/segments/shared/retire`, { cookie });
      expect(await json(retired)).toMatchObject({ key: "shared", state: "retired", retiredAt: T0 });
      const v1 = await json<{ segments: { key: string }[] }>(await call(h, "GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN }));
      expect(v1.segments.map((s) => s.key)).toEqual(["prefs"]);
      await expectError(await call(h, "POST", `${DEMO}/segments/shared/preferences/motd/move`, { cookie, body: { to: "deprecated" } }), 409, "segment_retired");
      await expectError(
        await call(h, "POST", `${DEMO}/segments/shared/preferences`, { cookie, body: { key: "banner", definition: { type: "string", default: "" } } }),
        409,
        "segment_retired",
      );
      await expectError(await call(h, "POST", `${DEMO}/segments/shared/retire`, { cookie }), 409, "invalid_transition");
      expect(await json(await call(h, "POST", `${DEMO}/segments/shared/restore`, { cookie }))).toMatchObject({ state: "active", retiredAt: null });
      await expectError(await call(h, "POST", `${DEMO}/segments/shared/restore`, { cookie }), 409, "invalid_transition");
      expect((await call(h, "POST", `${DEMO}/segments/shared/preferences/motd/move`, { cookie, body: { to: "deprecated" } })).status).toBe(200);
    });

    it("shows a preference in detail, and makes, diffs, publishes and discards revisions", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const [token] = await db().query<{ id: string }>("SELECT id FROM token WHERE name = 'demo-app'");
      const [pref] = await db().query<{ id: string }>("SELECT id FROM preference WHERE key = 'theme' AND segment_id IN (SELECT s.id FROM segment s JOIN project p ON p.id = s.project_id WHERE p.key = 'demo')");
      await recordRead(db(), { preferenceIds: [pref?.id ?? ""], tokenId: token?.id ?? "", now: () => T0 });

      const detail = await json<Record<string, unknown>>(await call(h, "GET", THEME, { cookie }));
      expect(detail).toMatchObject({
        segment: "prefs",
        scope: "user",
        key: "theme",
        state: "public",
        version: 1,
        deprecated: null,
        retiredAt: null,
        pending: null,
        aliases: [],
        usage: { lastReadAt: T0, readers: [{ name: "demo-app", lastReadAt: T0 }] },
      });
      expect(detail.versions).toEqual([expect.objectContaining({ version: 1, createdBy: "admin:seed", publishedBy: "admin:seed", note: null }) as unknown]);

      const made = await call(h, "POST", `${THEME}/revision`, { cookie, body: { patch: { default: "dark", description: "Colours" }, note: "darker by default" } });
      expect(made.status).toBe(201);
      const revision = await json<Record<string, unknown>>(made);
      expect(revision).toMatchObject({
        key: "theme",
        version: 2,
        note: "darker by default",
        createdBy: "admin:root",
        class: "safe",
        reasons: ["safe: default changed", "safe: description changed"],
        changes: [
          { field: "default", before: "light", after: "dark" },
          { field: "description", before: "Colour scheme", after: "Colours" },
        ],
        impact: { stored: { users: 0, project: 0 }, failing: 0, readers: ["demo-app"] },
      });
      await expectError(await call(h, "POST", `${THEME}/revision`, { cookie, body: { patch: { default: "system" } } }), 409, "revision_pending");
      expect(await json(await call(h, "GET", `${THEME}/revision`, { cookie }))).toEqual(revision);
      expect((await json<{ pending: unknown }>(await call(h, "GET", THEME, { cookie }))).pending).toEqual(revision);

      const published = await call(h, "POST", `${THEME}/revision/publish`, { cookie });
      expect(await json(published)).toEqual({ key: "theme", version: 2, class: "safe", reasons: ["safe: default changed", "safe: description changed"], definitionVersion: 7 });
      const v1 = await json<{ segments: { preferences: { key: string; default: unknown }[] }[] }>(await call(h, "GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN }));
      expect(v1.segments[0]?.preferences.find((p) => p.key === "theme")?.default).toBe("dark");

      // A migrating revision is kept pending: its publish is refused, with the converters that fit, and it can be discarded.
      const narrow = await json<{ class: string }>(await call(h, "POST", `${THEME}/revision`, { cookie, body: { patch: { constraints: { enum: ["light", "dark"] } } } }));
      expect(narrow.class).toBe("migrating");
      const refused = await expectError(await call(h, "POST", `${THEME}/revision/publish`, { cookie }), 422, "needs_migration");
      expect(refused.hint).toContain("map, default");
      expect((await call(h, "DELETE", `${THEME}/revision`, { cookie })).status).toBe(204);
      await expectError(await call(h, "GET", `${THEME}/revision`, { cookie }), 404, "no_pending_revision");
      await expectError(await call(h, "DELETE", `${THEME}/revision`, { cookie }), 404, "no_pending_revision");
      await expectError(await call(h, "POST", `${THEME}/revision/publish`, { cookie }), 404, "no_pending_revision");

      await expectError(await call(h, "POST", `${DEMO}/segments/prefs/preferences/beta/revision`, { cookie, body: { patch: { default: true } } }), 409, "preference_draft");
      await expectError(await call(h, "POST", `${THEME}/revision`, { cookie, body: { patch: { scope: "project" } } }), 422, "invalid_definition");
      await expectError(await call(h, "POST", `${THEME}/revision`, { cookie, body: { patch: { default: 3 } } }), 422, "invalid_default");
      await expectError(await call(h, "GET", `${DEMO}/segments/prefs/preferences/nope`, { cookie }), 404, "preference_not_found");

      const versions = await json<{ versions: { version: number; note: string | null }[] }>(await call(h, "GET", THEME, { cookie }));
      expect(versions.versions.map((v) => [v.version, v.note])).toEqual([
        [2, "darker by default"],
        [1, null],
      ]);
    });

    it("refuses a function revision from a token before the domain sees it, and from a person with function_not_available", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const body = { patch: { type: "function", default: "light" } };
      await expectError(await call(h, "POST", `${THEME}/revision`, { token: tokens.ADMIN_TOKEN, body }), 403, "function_needs_session");
      await expectError(await call(h, "POST", `${THEME}/revision`, { token: tokens.TOKEN, body }), 403, "project_token_not_allowed");
      await expectError(await call(h, "POST", `${THEME}/revision`, { cookie, body }), 422, "function_not_available");
      // An admin token may still make an ordinary revision.
      expect((await call(h, "POST", `${THEME}/revision`, { token: tokens.ADMIN_TOKEN, body: { patch: { default: "dark" } } })).status).toBe(201);
    });

    it("moves a preference through every allowed state, and refuses the other moves", async () => {
      const h = harness(db());
      // A session lasts 12 hours and the clock moves by days below, so the calls after the first jump use the admin token.
      let auth: CallOptions = { cookie: await setUp(h) };
      const move = (key: string, body: Record<string, unknown>) => call(h, "POST", `${DEMO}/segments/prefs/preferences/${key}/move`, { ...auth, body });
      expect(await json(await move("beta", { to: "public" }))).toMatchObject({ key: "beta", state: "public" });
      await expectError(await move("legacy_mode", { to: "retired" }), 409, "invalid_transition");
      await expectError(await move("legacy_mode", { to: "draft" }), 400, "invalid_request");
      await expectError(await move("legacy_mode", { to: "deprecated", sunsetAt: T0 - 1 }), 400, "invalid_request");
      await expectError(await move("legacy_mode", { to: "deprecated", replacedBy: { segment: "prefs", key: "nope" } }), 404, "preference_not_found");

      const deprecated = await move("legacy_mode", { to: "deprecated", sunsetAt: T0 + DAY_MS, replacedBy: { segment: "prefs", key: "theme" } });
      expect(await json(deprecated)).toMatchObject({ state: "deprecated", deprecatedAt: T0, sunsetAt: T0 + DAY_MS, replacedBy: { segment: "prefs", key: "theme" } });
      const v1 = await json<{ segments: { preferences: { key: string; deprecated?: unknown }[] }[] }>(await call(h, "GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN }));
      expect(v1.segments[0]?.preferences.find((p) => p.key === "legacy_mode")?.deprecated).toEqual({ since: T0, sunset: T0 + DAY_MS, replacedBy: "prefs/theme" });
      await expectError(await move("legacy_mode", { to: "deprecated" }), 409, "invalid_transition");
      expect(await json(await move("legacy_mode", { to: "public" }))).toMatchObject({ state: "public", deprecatedAt: null, sunsetAt: null, replacedBy: null });
      expect((await move("legacy_mode", { to: "deprecated" })).status).toBe(200);

      // Usage: a deprecated preference nobody read for quietDays days is ready to retire.
      h.clock.t = T0 + 31 * DAY_MS;
      auth = { token: tokens.ADMIN_TOKEN };
      const usage = await json<{ quietDays: number; readyToRetire: { key: string }[] }>(await call(h, "GET", `${DEMO}/usage?quietDays=30`, auth));
      expect(usage).toEqual({ quietDays: 30, readyToRetire: [{ segment: "prefs", key: "legacy_mode", deprecatedAt: T0, lastReadAt: null }] });
      expect((await json<{ readyToRetire: unknown[] }>(await call(h, "GET", `${DEMO}/usage?quietDays=60`, auth))).readyToRetire).toEqual([]);
      await expectError(await call(h, "GET", `${DEMO}/usage?quietDays=0`, auth), 400, "invalid_request");

      expect(await json(await move("legacy_mode", { to: "retired" }))).toMatchObject({ state: "retired", retiredAt: T0 + 31 * DAY_MS });
      expect(Object.keys((await json<{ values: object }>(await call(h, "GET", "/api/v1/projects/demo/users/u1/segments/prefs", { token: tokens.TOKEN }))).values)).not.toContain("legacy_mode");
      expect(await json(await move("legacy_mode", { to: "deprecated" }))).toMatchObject({ state: "deprecated", retiredAt: null });
      expect((await move("legacy_mode", { to: "retired" })).status).toBe(200);
      h.clock.t = T0 + 122 * DAY_MS;
      await expectError(await move("legacy_mode", { to: "deprecated" }), 409, "restore_window_over");
    });

    it("renames a preference with an alias, and refuses a key that is a live alias until the alias is removed", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const renamed = await call(h, "POST", `${THEME}/rename`, { cookie, body: { newKey: "colour" } });
      expect(await json(renamed)).toEqual({ key: "colour", alias: { key: "theme", endsAt: null }, definitionVersion: 7 });
      const read = await json<{ values: Record<string, unknown> }>(await call(h, "GET", "/api/v1/projects/demo/users/u1/segments/prefs", { token: tokens.TOKEN }));
      expect(read.values).toMatchObject({ colour: "light", theme: "light" });
      expect((await json<{ aliases: unknown[] }>(await call(h, "GET", `${DEMO}/segments/prefs/preferences/colour`, { cookie }))).aliases).toEqual([{ key: "theme", endsAt: null }]);

      const create = () => call(h, "POST", `${DEMO}/segments/prefs/preferences`, { cookie, body: { key: "theme", definition: { type: "string", default: "x" } } });
      await expectError(await create(), 409, "alias_live");
      await expectError(await call(h, "POST", `${DEMO}/segments/prefs/preferences/font_size/rename`, { cookie, body: { newKey: "theme" } }), 409, "alias_live");
      await expectError(await call(h, "POST", `${DEMO}/segments/prefs/preferences/font_size/rename`, { cookie, body: { newKey: "colour" } }), 409, "key_in_use");
      await expectError(await call(h, "POST", `${DEMO}/segments/prefs/preferences/font_size/rename`, { cookie, body: { newKey: "font_size" } }), 400, "invalid_request");
      await expectError(await call(h, "POST", `${DEMO}/segments/prefs/preferences/font_size/rename`, { cookie, body: { newKey: "Bad" } }), 422, "invalid_key");
      await expectError(await call(h, "DELETE", `${DEMO}/segments/prefs/preferences/colour/aliases/nope`, { cookie }), 404, "alias_not_found");
      // The alias belongs to colour, so it cannot be removed through another preference.
      await expectError(await call(h, "DELETE", `${DEMO}/segments/prefs/preferences/font_size/aliases/theme`, { cookie }), 404, "alias_not_found");
      expect((await call(h, "DELETE", `${DEMO}/segments/prefs/preferences/colour/aliases/theme`, { cookie })).status).toBe(204);
      expect((await create()).status).toBe(201);
    });

    it("purges retired values only with the plan hash of a dry run", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const write = await call(h, "PATCH", "/api/v1/projects/demo/users/u1/segments/prefs", { token: tokens.TOKEN, body: { set: { legacy_mode: true } } });
      expect(write.status).toBe(200);
      for (const to of ["deprecated", "retired"]) {
        expect((await call(h, "POST", `${DEMO}/segments/prefs/preferences/legacy_mode/move`, { cookie, body: { to } })).status).toBe(200);
      }
      h.clock.t = T0 + 91 * DAY_MS;
      // The session has expired by now: the admin token does the purge.
      const token = tokens.ADMIN_TOKEN;
      const dry = await json<{ dryRun: boolean; planHash: string; total: number; preferences: unknown[] }>(await call(h, "POST", `${DEMO}/purge-retired`, { token, body: {} }));
      expect(dry).toMatchObject({ dryRun: true, olderThanDays: 90, total: 1, preferences: [{ segment: "prefs", key: "legacy_mode", values: 1 }] });
      await expectError(await call(h, "POST", `${DEMO}/purge-retired`, { token, body: { confirm: "0".repeat(64) } }), 409, "purge_needs_preview");
      await expectError(await call(h, "POST", `${DEMO}/purge-retired`, { token, body: { olderThanDays: 30 } }), 400, "invalid_request");
      expect(await db().query("SELECT id FROM value")).toHaveLength(1);
      const real = await json(await call(h, "POST", `${DEMO}/purge-retired`, { token, body: { confirm: dry.planHash } }));
      expect(real).toMatchObject({ dryRun: false, total: 1 });
      expect(await db().query("SELECT id FROM value")).toHaveLength(0);
    });

    it("names the token caller in the audit log, and logs no token or value", async () => {
      const h = harness(db());
      await setUp(h);
      const marker = "value-marker-91c2";
      await call(h, "PATCH", "/api/v1/projects/demo/users/u1/segments/prefs", { token: tokens.TOKEN, body: { set: { tags: [marker] } } });
      expect((await call(h, "POST", `${DEMO}/segments/prefs/preferences/tags/revision`, { token: tokens.ADMIN_TOKEN, body: { patch: { constraints: { maxItems: 9 } } } })).status).toBe(201);
      expect((await call(h, "POST", `${DEMO}/segments/prefs/preferences/tags/revision/publish`, { token: tokens.ADMIN_TOKEN })).status).toBe(200);
      const [admin] = await db().query<{ id: string }>("SELECT id FROM token WHERE kind = 'admin'");
      const rows = await db().query<{ actor: string; action: string }>("SELECT actor, action FROM audit WHERE action LIKE 'preference.revision.%' ORDER BY action");
      expect(rows).toEqual([
        { actor: `token:${admin?.id ?? ""}`, action: "preference.revision.create" },
        { actor: `token:${admin?.id ?? ""}`, action: "preference.revision.publish" },
      ]);
      expect(JSON.stringify(await db().query("SELECT before_json, after_json FROM audit"))).not.toContain(marker);
      const log = h.lines.join("\n");
      for (const secret of [marker, tokens.TOKEN, tokens.ADMIN_TOKEN]) expect(log).not.toContain(secret);
    });
  });
}
