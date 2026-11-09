import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import {
  adminSetValues,
  createPreference,
  DAY_MS,
  expireUndoCopies,
  migratePreference,
  publishPreference,
  setValues,
  undoMigration,
  type DefinitionFile,
  type DefinitionPlan,
  type MigrationPlan,
  type UndoPlan,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, T0, type CallOptions, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const ADMIN = "/api/admin/projects/demo";
const PREF = (key: string) => `${ADMIN}/segments/prefs/preferences/${key}`;
const USER = (id: string) => `/api/v1/projects/demo/users/${id}/segments/prefs`;
/** font_size (int 8 to 40) becomes a string: a migrating change that `format` converts. */
const TO_STRING = { patch: { type: "string", constraints: null, default: "14" } };
const ctx = { actor: "admin:test", now: () => T0, interactive: true };
const P = (key: string) => ({ project: "demo", segment: "prefs", key });

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} migrations of stored values`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    let h: Harness;
    let admin: CallOptions;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
      h = harness(db());
      admin = { token: tokens.ADMIN_TOKEN };
    });

    const write = async (user: string, set: Record<string, unknown>) => h.call("PATCH", USER(user), { token: tokens.TOKEN, body: { set } });
    const read = async (user: string) => json<{ values: Record<string, unknown>; sources: Record<string, string>; meta: Record<string, unknown> }>(await h.call("GET", USER(user), { token: tokens.TOKEN }));
    const migrateCall = (key: string, body: Record<string, unknown> = {}) => h.call("POST", `${PREF(key)}/revision/migrate`, { ...admin, body });
    const dryRun = async (key: string, body: Record<string, unknown> = {}) => {
      const res = await migrateCall(key, body);
      expect(res.status).toBe(200);
      return json<MigrationPlan>(res);
    };
    const count = async (sql: string) => Number((await db().query<{ n: number }>(sql))[0]?.n);

    it("gives the same plan hash for the same data and another after a write, refuses a wrong hash, then migrates and publishes in one step", async () => {
      for (const [user, size] of [["u1", 20], ["u2", 30], ["u3", 12]] as const) expect((await write(user, { font_size: size })).status).toBe(200);
      const made = await h.call("POST", `${PREF("font_size")}/revision`, { ...admin, body: { ...TO_STRING, converter: { kind: "format" } } });
      expect(made.status).toBe(201);
      expect(await json(made)).toMatchObject({ class: "migrating", converters: ["format", "map", "default"], converter: { kind: "format", onFail: "default" } });
      // A plain publish still refuses, and points at the migration.
      const refused = await expectError(await h.call("POST", `${PREF("font_size")}/revision/publish`, admin), 422, "needs_migration");
      expect(refused.hint).toContain("revision/migrate");

      const plan = await dryRun("font_size");
      expect(plan).toMatchObject({ dryRun: true, key: "font_size", fromVersion: 1, toVersion: 2, converter: { kind: "format", onFail: "default" } });
      expect(plan.counts).toEqual({ total: 3, converted: 3, unchanged: 0, defaulted: 0, dropped: 0, failed: 0 });
      expect(plan.samples).toHaveLength(3);
      expect(plan.samples[0]).toEqual({ before: expect.stringMatching(/^\d+$/) as unknown, after: expect.stringMatching(/^"\d+"$/) as unknown, outcome: "converted" });
      expect((await dryRun("font_size")).planHash).toBe(plan.planHash);

      // A write changes the data, so it changes the hash, and the old hash is refused with nothing changed.
      expect((await write("u1", { font_size: 21 })).status).toBe(200);
      const fresh = await dryRun("font_size");
      expect(fresh.planHash).not.toBe(plan.planHash);
      await expectError(await migrateCall("font_size", { confirm: plan.planHash }), 409, "plan_changed");
      expect(await count("SELECT COUNT(*) AS n FROM migration_run")).toBe(0);
      expect((await read("u1")).values.font_size).toBe(21);

      const res = await migrateCall("font_size", { confirm: fresh.planHash });
      expect(res.status).toBe(200);
      const done = await json<MigrationPlan>(res);
      expect(done).toMatchObject({ dryRun: false, toVersion: 2, definitionVersion: 7, planHash: fresh.planHash, runId: expect.any(String) as unknown });
      expect(await read("u1")).toMatchObject({ values: { font_size: "21" }, sources: { font_size: "user" } });
      const definitions = await json<{ segments: { preferences: { key: string; type: string; version: number }[] }[] }>(await h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN }));
      expect(definitions.segments[0]?.preferences.find((p) => p.key === "font_size")).toMatchObject({ type: "string", version: 2 });
      // The old values wait 30 days for an undo. The run and the audit row hold counts, never a value.
      expect(await db().query("SELECT state, converted_count, plan_hash FROM migration_run")).toEqual([{ state: "done", converted_count: 3, plan_hash: fresh.planHash }]);
      expect(await db().query("SELECT DISTINCT expires_at, deleted FROM migration_undo")).toEqual([{ expires_at: T0 + 30 * DAY_MS, deleted: 0 }]);
      const [audit] = await db().query<{ after_json: string }>("SELECT after_json FROM audit WHERE action = 'preference.migrate'");
      const after = JSON.parse(audit?.after_json ?? "{}") as Record<string, unknown>;
      expect(after).toMatchObject({ key: "font_size", runId: done.runId, fromVersion: 1, toVersion: 2, counts: { converted: 3 } });
      expect(JSON.stringify(after)).not.toMatch(/"2[01]"|samples/);
      // An old app's write of the old type is refused now.
      await expectError(await write("u2", { font_size: 22 }), 422, "invalid_type");
    });

    it("refuses each write of the preference while the run holds its lock, an admin's too, and frees the lock when the run fails", async () => {
      await setValues(db(), { project: "demo", segment: "prefs", userId: "u1", set: { font_size: 20 } });
      await h.call("POST", `${PREF("font_size")}/revision`, { ...admin, body: { ...TO_STRING, converter: { kind: "format" } } });
      const plan = await migratePreference(db(), P("font_size"), ctx);
      let locked = false;
      const duringRun = async () => {
        locked = true;
        await expect(setValues(db(), { project: "demo", segment: "prefs", userId: "u1", set: { font_size: 21 } })).rejects.toMatchObject({ code: "migration_in_progress", status: 409, key: "font_size" });
        await expect(adminSetValues(db(), { project: "demo", segment: "prefs", userId: "u1", unset: ["font_size"] }, ctx)).rejects.toMatchObject({ code: "migration_in_progress" });
        await expect(migratePreference(db(), { ...P("font_size"), confirm: plan.planHash }, ctx)).rejects.toMatchObject({ code: "migration_in_progress" });
        // Only this preference is locked.
        await setValues(db(), { project: "demo", segment: "prefs", userId: "u1", set: { theme: "dark" } });
      };

      // A run that fails after its lock marks itself failed, and the preference takes writes again.
      await expect(migratePreference(db(), { ...P("font_size"), confirm: plan.planHash, onLocked: () => Promise.reject(new Error("stop")) }, ctx)).rejects.toThrow("stop");
      expect(await db().query("SELECT state FROM migration_run")).toEqual([{ state: "failed" }]);

      const done = await migratePreference(db(), { ...P("font_size"), confirm: plan.planHash, onLocked: duringRun }, ctx);
      expect([locked, done.counts.converted]).toEqual([true, 1]);
      const after = await setValues(db(), { project: "demo", segment: "prefs", userId: "u1", set: { font_size: "22" } });
      expect(after.values).toMatchObject({ font_size: "22", theme: "dark" });
    });

    it("undoes a migration: the old values come back, a value written since stays, and the old definition is published as a new version", async () => {
      const theme = PREF("theme");
      for (const [user, value] of [["u1", "system"], ["u2", "dark"], ["u3", "light"], ["u4", "system"]] as const) await write(user, { theme: value });
      // u3's stored value was already invalid: the migration cannot map it, so its reader gets the default.
      await db().run("UPDATE value SET value_json = '\"sepia\"' WHERE app_user_id = (SELECT id FROM app_user WHERE user_id = 'u3')");
      await h.call("POST", `${theme}/revision`, { ...admin, body: { patch: { constraints: { enum: ["light", "dark"] } }, converter: { kind: "map", table: { system: "dark" } } } });
      const plan = await dryRun("theme");
      expect(plan.counts).toMatchObject({ converted: 2, unchanged: 1, defaulted: 1 });
      expect((await migrateCall("theme", { confirm: plan.planHash })).status).toBe(200);
      expect((await read("u1")).values.theme).toBe("dark");
      expect((await read("u3")).sources.theme).toBe("default");

      // u1 changes the value after the run: the undo keeps it.
      h.clock.t += 1000;
      await write("u1", { theme: "light" });
      const undo = await json<UndoPlan>(await h.call("POST", `${theme}/migration/undo`, { ...admin, body: {} }));
      expect(undo).toMatchObject({ dryRun: true, fromVersion: 2, toVersion: 3, restoresVersion: 1, counts: { restored: 2, kept: 1 } });
      await expectError(await h.call("POST", `${theme}/migration/undo`, { ...admin, body: { confirm: "0".repeat(64) } }), 409, "plan_changed");
      const res = await h.call("POST", `${theme}/migration/undo`, { ...admin, body: { confirm: undo.planHash } });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ dryRun: false, toVersion: 3, definitionVersion: 8 });

      const themes = await Promise.all(["u1", "u2", "u4"].map(async (u) => (await read(u)).values.theme));
      expect(themes).toEqual(["light", "dark", "system"]);
      expect((await read("u3")).meta.theme).toEqual({ invalid_override: true });
      const detail = await json<{ version: number; definition: unknown; versions: { version: number; definition: unknown }[] }>(await h.call("GET", theme, admin));
      expect(detail.version).toBe(3);
      expect(detail.definition).toEqual(detail.versions.find((v) => v.version === 1)?.definition);
      expect(await db().query("SELECT state FROM migration_run")).toEqual([{ state: "undone" }]);
      expect(await count("SELECT COUNT(*) AS n FROM migration_undo")).toBe(0);
      await expectError(await h.call("POST", `${theme}/migration/undo`, { ...admin, body: {} }), 404, "migration_not_found");
      const runs = await json<{ migrations: { state: string; kind: string }[] }>(await h.call("GET", `${theme}/migrations`, admin));
      expect(runs.migrations).toMatchObject([{ kind: "in_place", state: "undone" }]);
    });

    it("keeps the undo copies 30 days, then removes them and refuses the undo; a newer version blocks it too", async () => {
      await write("u1", { font_size: 20 });
      await h.call("POST", `${PREF("font_size")}/revision`, { ...admin, body: { ...TO_STRING, converter: { kind: "format" } } });
      const plan = await migratePreference(db(), P("font_size"), ctx);
      await migratePreference(db(), { ...P("font_size"), confirm: plan.planHash }, ctx);
      const at = (days: number) => ({ ...ctx, now: () => T0 + days * DAY_MS });

      expect((await undoMigration(db(), P("font_size"), at(29))).counts).toEqual({ restored: 1, kept: 0 });
      expect(await expireUndoCopies(db(), { now: () => T0 + 29 * DAY_MS })).toBe(0);
      expect(await expireUndoCopies(db(), { now: () => T0 + 30 * DAY_MS })).toBe(1);
      await expect(undoMigration(db(), P("font_size"), at(30))).rejects.toMatchObject({ code: "undo_expired", status: 410 });

      // Inside the window, a version published after the migration blocks the undo.
      await h.call("POST", `${PREF("font_size")}/revision`, { ...admin, body: { patch: { default: "16" } } });
      expect((await h.call("POST", `${PREF("font_size")}/revision/publish`, admin)).status).toBe(200);
      await expect(undoMigration(db(), P("font_size"), at(1))).rejects.toMatchObject({ code: "migration_not_undoable", status: 409 });
    });

    it("replaces a preference: seeds the new one once, deprecates the old one, and converts each later write of the old key forward, never back", async () => {
      await createPreference(db(), { ...P("font_label"), definition: { type: "string", default: "14", constraints: { maxLength: 4 } } }, ctx);
      await publishPreference(db(), P("font_label"), ctx);
      await write("u1", { font_size: 20 });
      await write("u2", { font_size: 30, font_label: "18" });
      const body = { by: { segment: "prefs", key: "font_label" }, converter: { kind: "format" }, sunsetAt: T0 + 30 * DAY_MS };
      const plan = await json<{ counts: Record<string, number>; planHash: string }>(await h.call("POST", `${PREF("font_size")}/replace`, { ...admin, body }));
      expect(plan.counts).toEqual({ total: 2, converted: 1, unchanged: 0, defaulted: 0, dropped: 0, failed: 0, skipped: 1 });
      const res = await h.call("POST", `${PREF("font_size")}/replace`, { ...admin, body: { ...body, confirm: plan.planHash } });
      expect(res.status).toBe(200);

      // The seed never overwrites a value of the new key. The old key keeps its type and says where it went.
      expect((await read("u1")).values).toMatchObject({ font_size: 20, font_label: "20" });
      expect((await read("u2")).values).toMatchObject({ font_size: 30, font_label: "18" });
      expect((await read("u1")).meta.font_size).toMatchObject({ deprecated: { sunset: T0 + 30 * DAY_MS, replacedBy: "prefs/font_label" } });

      // An old app writes the old key: the new key follows, converted. An unset follows too.
      expect((await write("u2", { font_size: 25 })).status).toBe(200);
      expect((await read("u2")).values).toMatchObject({ font_size: 25, font_label: "25" });
      // An updated app writes the new key: the old key does not follow (one way only).
      await write("u2", { font_label: "26" });
      expect((await read("u2")).values).toMatchObject({ font_size: 25, font_label: "26" });
      await h.call("PATCH", USER("u2"), { token: tokens.TOKEN, body: { unset: ["font_size"] } });
      expect((await read("u2")).sources).toMatchObject({ font_size: "default", font_label: "default" });

      await expectError(
        await h.call("POST", `${ADMIN}/segments/prefs/preferences/theme/replace`, { ...admin, body: { by: { segment: "site", key: "motd" }, sunsetAt: T0 + DAY_MS } }),
        400,
        "invalid_request",
      );
      await expectError(await h.call("POST", `${PREF("font_size")}/replace`, { ...admin, body }), 409, "invalid_transition");
    });
  });

  describe.skipIf(!target.available)(`${target.dialect} migrate blocks in a definition file`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    let h: Harness;
    let admin: CallOptions;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
      h = harness(db());
      admin = { token: tokens.ADMIN_TOKEN };
    });
    const PATH = `${ADMIN}/definition`;
    const plan = async (file: DefinitionFile) => json<DefinitionPlan>(await h.call("POST", `${PATH}/plan`, { ...admin, body: { definition: file } }));
    const apply = async (file: DefinitionFile, planHash: string) => h.call("PUT", PATH, { ...admin, body: { definition: file, plan_hash: planHash } });
    const fontSize = (file: DefinitionFile) => {
      const p = file.segments.find((s) => s.key === "prefs")?.preferences.find((x) => x.key === "font_size");
      if (!p) throw new Error("no font_size");
      return p;
    };

    it("refuses a migrating change without a migrate block, with the block to add; runs the block once; a second apply runs nothing", async () => {
      await h.call("PATCH", USER("u1"), { token: tokens.TOKEN, body: { set: { font_size: 20 } } });
      const file = await json<DefinitionFile>(await h.call("GET", PATH, admin));
      Object.assign(fontSize(file), { type: "string", default: "14", constraints: undefined });

      const blocked = await plan(file);
      expect(blocked.blocked).toEqual([expect.objectContaining({ key: "font_size", code: "needs_migration", status: 422 }) as unknown]);
      expect(blocked.blocked[0]?.hint).toContain('Add "migrate": { "1": { "kind": "format", "onFail": "default" } } to prefs/font_size');
      await expectError(await apply(file, blocked.plan_hash), 422, "needs_migration");

      fontSize(file).migrate = { "1": { kind: "format" } };
      const p = await plan(file);
      expect(p.summary.applicable).toBe(true);
      expect(p.items.find((i) => i.key === "font_size")?.migration).toMatchObject({ fromVersion: 1, toVersion: 2, counts: { converted: 1 } });
      // A write between the plan and the apply changes the migration's data, so the apply refuses.
      await h.call("PATCH", USER("u1"), { token: tokens.TOKEN, body: { set: { font_size: 21 } } });
      await expectError(await apply(file, p.plan_hash), 409, "plan_changed");
      const fresh = await plan(file);
      expect((await apply(file, fresh.plan_hash)).status).toBe(200);
      expect((await json<{ values: Record<string, unknown> }>(await h.call("GET", USER("u1"), { token: tokens.TOKEN }))).values.font_size).toBe("21");

      // The export keeps the block. The same file again changes nothing and runs no second migration.
      const out = await json<DefinitionFile>(await h.call("GET", PATH, admin));
      expect(fontSize(out)).toMatchObject({ type: "string", migrate: { "1": { kind: "format", onFail: "default" } } });
      const again = await plan(file);
      expect(again.summary.changes).toBe(0);
      expect((await apply(file, again.plan_hash)).status).toBe(200);
      expect(await db().query("SELECT kind, state FROM migration_run")).toEqual([{ kind: "in_place", state: "done" }]);
      // A file older than the server that changes something is still refused.
      fontSize(file).default = "15";
      await expectError(await h.call("POST", `${PATH}/plan`, { ...admin, body: { definition: file } }), 409, "stale_definition");
    });
  });
}
