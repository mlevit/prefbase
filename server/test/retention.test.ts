import { beforeEach, describe, expect, it } from "vitest";
import { createToken } from "../src/auth/store.js";
import { migrate, type Db } from "../src/db/index.js";
import {
  createPreference,
  createProject,
  createRevision,
  createSegment,
  DAY_MS,
  deprecatePreference,
  diffRevision,
  discardRevision,
  expireUndoCopies,
  impactPreview,
  publishPreference,
  publishRevision,
  purgeRetired,
  recordRead,
  removeAlias,
  renamePreference,
  renameSegment,
  restorePreference,
  retirePreference,
  setValues,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T0 = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T0 };
const at = (t: number) => ({ actor: "admin@example.test", now: () => t });
const MARKER = "marker-5c1e";

/** Project ink: display has a, b, c (user scope), global has motd. Users u1 and u2 store values; motd has a project value. */
async function seed(db: Db): Promise<void> {
  await createProject(db, { key: "ink", name: "Ink" }, ctx);
  await createSegment(db, { project: "ink", key: "display", scope: "user" }, ctx);
  await createSegment(db, { project: "ink", key: "global", scope: "project" }, ctx);
  for (const [segment, key] of [
    ["display", "a"],
    ["display", "b"],
    ["display", "c"],
    ["global", "motd"],
  ] as const) {
    await createPreference(db, { project: "ink", segment, key, definition: { type: "string", default: "x" } }, ctx);
    await publishPreference(db, { project: "ink", segment, key }, ctx);
  }
  for (const user of ["u1", "u2"]) await setValues(db, { project: "ink", segment: "display", userId: user, set: { a: MARKER, b: MARKER, c: MARKER } });
  await setValues(db, { project: "ink", segment: "global", set: { motd: MARKER } });
}

const P = (key: string, segment = "display") => ({ project: "ink", segment, key });

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} retention`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
      await seed(db());
    });

    const valueCount = async (key: string) =>
      (await db().query<{ n: number }>("SELECT COUNT(*) AS n FROM value v JOIN preference p ON p.id = v.preference_id WHERE p.key = ?", [key]))[0]?.n;
    /** Retires `key` at time `t`. */
    const retireAt = async (key: string, t: number, segment = "display") => {
      await deprecatePreference(db(), P(key, segment), at(t));
      await retirePreference(db(), P(key, segment), at(t));
    };

    it("previews by default, deletes nothing, and gives the same hash for the same data", async () => {
      await retireAt("a", T0);
      await retireAt("motd", T0, "global");
      await retireAt("b", T0 + 50 * DAY_MS);
      const now = { actor: ctx.actor, now: () => T0 + 100 * DAY_MS };
      const preview = await purgeRetired(db(), { project: "ink" }, now);
      expect(preview).toMatchObject({
        dryRun: true,
        olderThanDays: 90,
        total: 3,
        planHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      });
      expect([...preview.preferences].sort((x, y) => x.key.localeCompare(y.key))).toEqual([
        { segment: "display", key: "a", values: 2 },
        { segment: "global", key: "motd", values: 1 },
      ]);
      expect(await valueCount("a")).toBe(2);
      expect((await purgeRetired(db(), { project: "ink", dryRun: true }, now)).planHash).toBe(preview.planHash);
    });

    it("purges only with the preview's hash, refuses a missing or stale one, and audits counts only", async () => {
      await retireAt("a", T0);
      await retireAt("b", T0 + 50 * DAY_MS);
      const now = at(T0 + 100 * DAY_MS);
      const preview = await purgeRetired(db(), { project: "ink" }, now);

      await expect(purgeRetired(db(), { project: "ink", dryRun: false }, now)).rejects.toMatchObject({ code: "purge_needs_preview", status: 409 });
      await expect(purgeRetired(db(), { project: "ink", dryRun: false, planHash: "0".repeat(64) }, now)).rejects.toMatchObject({ code: "purge_needs_preview" });
      // A preview with another window is another plan.
      await expect(purgeRetired(db(), { project: "ink", dryRun: false, olderThanDays: 91, planHash: preview.planHash }, now)).rejects.toMatchObject({
        code: "purge_needs_preview",
      });
      // The data changes after the preview: a user of a retired preference is removed.
      await db().run("DELETE FROM app_user WHERE user_id = 'u2'");
      await expect(purgeRetired(db(), { project: "ink", dryRun: false, planHash: preview.planHash }, now)).rejects.toMatchObject({ code: "purge_needs_preview" });
      expect(await valueCount("a")).toBe(1);

      const fresh = await purgeRetired(db(), { project: "ink" }, now);
      const done = await purgeRetired(db(), { project: "ink", dryRun: false, planHash: fresh.planHash }, now);
      expect(done).toMatchObject({ dryRun: false, total: 1, preferences: [{ segment: "display", key: "a", values: 1 }] });
      expect(await valueCount("a")).toBe(0);
      // Retired for 50 days: kept. Public: kept.
      expect(await valueCount("b")).toBe(1);
      expect(await valueCount("c")).toBe(1);

      const [audit] = await db().query<{ action: string; after_json: string }>("SELECT action, after_json FROM audit WHERE action = 'project.purge_retired'");
      expect(JSON.parse(audit?.after_json ?? "")).toMatchObject({ olderThanDays: 90, total: 1, preferences: [{ key: "a", values: 1 }] });
      expect(audit?.after_json).not.toContain(MARKER);
    });

    it("keeps the values of a preference retired exactly 90 days ago, and refuses a window under 90 days", async () => {
      await retireAt("a", T0);
      const ninety = await purgeRetired(db(), { project: "ink" }, at(T0 + 90 * DAY_MS));
      expect(ninety.preferences).toEqual([]);
      const later = await purgeRetired(db(), { project: "ink" }, at(T0 + 90 * DAY_MS + 1));
      expect(later.preferences).toEqual([{ segment: "display", key: "a", values: 2 }]);
      expect((await purgeRetired(db(), { project: "ink", olderThanDays: 120 }, at(T0 + 100 * DAY_MS))).preferences).toEqual([]);
      await expect(purgeRetired(db(), { project: "ink", olderThanDays: 30 }, ctx)).rejects.toMatchObject({ code: "invalid_request", status: 400 });
      await expect(purgeRetired(db(), { project: "ink", olderThanDays: 90.5 }, ctx)).rejects.toMatchObject({ code: "invalid_request" });
    });

    it("removes only the undo copies that expired", async () => {
      const prefId = (await db().query<{ id: string }>("SELECT id FROM preference WHERE key = 'a'"))[0]?.id ?? "";
      await db().run(
        "INSERT INTO migration_run (id, preference_id, kind, from_version, to_version, converter_json, plan_hash, state, started_by, started_at) VALUES ('run1', ?, 'in_place', 1, 2, '{}', 'h', 'done', 'a', ?)",
        [prefId, T0],
      );
      for (const [id, expires] of [
        ["u-old", T0 + 30 * DAY_MS],
        ["u-new", T0 + 30 * DAY_MS + 1],
      ] as const) {
        await db().run("INSERT INTO migration_undo (id, migration_run_id, preference_id, app_user_id, old_value_json, old_version, expires_at) VALUES (?, 'run1', ?, NULL, '1', 1, ?)", [
          id,
          prefId,
          expires,
        ]);
      }
      expect(await expireUndoCopies(db(), { now: () => T0 + 30 * DAY_MS })).toBe(1);
      expect(await db().query("SELECT id FROM migration_undo")).toEqual([{ id: "u-new" }]);
      expect(await expireUndoCopies(db(), { now: () => T0 + 30 * DAY_MS })).toBe(0);
    });

    it("never writes a user value to the audit log, whatever lifecycle operation runs", async () => {
      const token = await createToken(db(), { kind: "project", project: "ink" }, { name: "ink-app", scope: "rw", actor: ctx.actor, at: T0 });
      const ids = (await db().query<{ id: string }>("SELECT id FROM preference")).map((r) => r.id);
      await recordRead(db(), { preferenceIds: ids, tokenId: token.id, now: () => T0 });
      await createRevision(db(), { ...P("c"), patch: { description: "C" } }, ctx);
      await diffRevision(db(), P("c"));
      await impactPreview(db(), { ...P("c"), definition: { type: "string", default: "y", constraints: { maxLength: 3 } } });
      await publishRevision(db(), P("c"), ctx);
      await createRevision(db(), { ...P("c"), patch: { default: "z" } }, ctx);
      await discardRevision(db(), P("c"), ctx);
      await renamePreference(db(), { ...P("c"), newKey: "cc" }, ctx);
      await removeAlias(db(), P("c"), ctx);
      await renameSegment(db(), { project: "ink", segment: "global", newKey: "site" }, ctx);
      await retireAt("b", T0);
      await restorePreference(db(), P("b"), ctx);
      await retirePreference(db(), P("b"), at(T0));
      const plan = await purgeRetired(db(), { project: "ink" }, at(T0 + 91 * DAY_MS));
      await purgeRetired(db(), { project: "ink", dryRun: false, planHash: plan.planHash }, at(T0 + 91 * DAY_MS));

      const rows = await db().query<Record<string, unknown>>("SELECT * FROM audit");
      expect(rows.length).toBeGreaterThan(10);
      expect(JSON.stringify(rows)).not.toContain(MARKER);
    });
  });
}
