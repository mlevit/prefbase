import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db/index.js";
import {
  createPreference,
  createProject,
  createSegment,
  DAY_MS,
  deprecatePreference,
  listDefinitions,
  movePreference,
  publishPreference,
  resolveSegment,
  restorePreference,
  retirePreference,
  setValues,
  type PreferenceState,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T0 = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T0 };
const at = (t: number) => ({ actor: "admin@example.test", now: () => t });

const STATES: PreferenceState[] = ["draft", "public", "deprecated", "retired"];
// The plan's moves, written out here so the test does not read the table it checks.
const ALLOWED = new Set(["draft>public", "public>deprecated", "deprecated>retired", "deprecated>public", "retired>deprecated"]);
const EXPECTED: Record<PreferenceState, string> = {
  draft: "from draft: publish (to public)",
  public: "from public: deprecate (to deprecated)",
  deprecated: "from deprecated: retire (to retired) or restore (to public)",
  retired: "from retired: restore (to deprecated)",
};

async function seed(db: Db): Promise<void> {
  await createProject(db, { key: "ink", name: "Ink" }, ctx);
  await createSegment(db, { project: "ink", key: "display", scope: "user" }, ctx);
  await createSegment(db, { project: "ink", key: "global", scope: "project" }, ctx);
  for (const [segment, key] of [
    ["display", "theme"],
    ["display", "size"],
    ["global", "motd"],
  ] as const) {
    await createPreference(db, { project: "ink", segment, key, definition: { type: "string", nullable: true, default: null } }, ctx);
    await publishPreference(db, { project: "ink", segment, key }, ctx);
  }
}

const THEME = { project: "ink", segment: "display", key: "theme" };

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} lifecycle moves`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
      await seed(db());
    });

    const row = async (key: string) =>
      (
        await db().query<{ state: string; deprecated_at: number | null; sunset_at: number | null; replaced_by: string | null; retired_at: number | null }>(
          "SELECT state, deprecated_at, sunset_at, replaced_by, retired_at FROM preference WHERE key = ?",
          [key],
        )
      )[0];
    const definitionVersion = async () => (await db().query<{ definition_version: number }>("SELECT definition_version FROM project"))[0]?.definition_version;

    /** Makes a preference `key` in the state `state`, through the allowed moves. */
    const inState = async (key: string, state: PreferenceState) => {
      const address = { project: "ink", segment: "display", key };
      await createPreference(db(), { ...address, definition: { type: "bool", default: false } }, ctx);
      if (state === "draft") return address;
      await publishPreference(db(), address, ctx);
      if (state === "public") return address;
      await deprecatePreference(db(), address, ctx);
      if (state === "deprecated") return address;
      await retirePreference(db(), address, ctx);
      return address;
    };

    it("allows exactly the plan's moves and refuses every other one with invalid_transition", async () => {
      for (const from of STATES) {
        for (const to of STATES) {
          const address = await inState(`p-${from}-${to}`, from);
          const move = movePreference(db(), { ...address, to }, ctx);
          if (ALLOWED.has(`${from}>${to}`)) {
            expect((await move).state, `${from} to ${to}`).toBe(to);
            expect((await row(address.key))?.state).toBe(to);
          } else {
            await expect(move, `${from} to ${to}`).rejects.toMatchObject({ code: "invalid_transition", status: 409, key: address.key, expected: EXPECTED[from] });
            expect((await row(address.key))?.state).toBe(from);
          }
        }
      }
    });

    it("refuses public to draft, and each named move from a state it does not start from", async () => {
      await expect(movePreference(db(), { ...THEME, to: "draft" }, ctx)).rejects.toMatchObject({ code: "invalid_transition", expected: EXPECTED.public });

      const draft = await inState("d", "draft");
      const retired = await inState("r", "retired");
      const deprecated = await inState("x", "deprecated");
      await expect(deprecatePreference(db(), draft, ctx)).rejects.toMatchObject({ code: "invalid_transition", expected: EXPECTED.draft });
      await expect(deprecatePreference(db(), deprecated, ctx)).rejects.toMatchObject({ code: "invalid_transition" });
      await expect(deprecatePreference(db(), retired, ctx)).rejects.toMatchObject({ code: "invalid_transition", expected: EXPECTED.retired });
      await expect(retirePreference(db(), THEME, ctx)).rejects.toMatchObject({ code: "invalid_transition", expected: EXPECTED.public });
      await expect(retirePreference(db(), draft, ctx)).rejects.toMatchObject({ code: "invalid_transition" });
      await expect(retirePreference(db(), retired, ctx)).rejects.toMatchObject({ code: "invalid_transition" });
      await expect(restorePreference(db(), THEME, ctx)).rejects.toMatchObject({ code: "invalid_transition", expected: EXPECTED.public });
      await expect(restorePreference(db(), draft, ctx)).rejects.toMatchObject({ code: "invalid_transition" });
      await expect(movePreference(db(), { ...THEME, key: "nope", to: "deprecated" }, ctx)).rejects.toMatchObject({ code: "preference_not_found", status: 404 });

      // publishPreference keeps its own code, and now names the allowed moves too.
      await expect(publishPreference(db(), THEME, ctx)).rejects.toMatchObject({ code: "not_draft", expected: EXPECTED.public });
    });

    it("sets the timestamps of each move, adds one to definition_version per move, and returns the new state", async () => {
      const start = await definitionVersion();
      const sunset = T0 + 30 * DAY_MS;
      expect(await deprecatePreference(db(), { ...THEME, sunsetAt: sunset, replacedBy: { segment: "global", key: "motd" } }, at(T0 + 1))).toEqual({
        key: "theme",
        state: "deprecated",
        deprecatedAt: T0 + 1,
        sunsetAt: sunset,
        replacedBy: { segment: "global", key: "motd" },
        retiredAt: null,
        definitionVersion: (start ?? 0) + 1,
      });
      const motdId = (await db().query<{ id: string }>("SELECT id FROM preference WHERE key = 'motd'"))[0]?.id;
      expect(await row("theme")).toEqual({ state: "deprecated", deprecated_at: T0 + 1, sunset_at: sunset, replaced_by: motdId, retired_at: null });

      await retirePreference(db(), THEME, at(T0 + 2));
      expect(await row("theme")).toEqual({ state: "retired", deprecated_at: T0 + 1, sunset_at: sunset, replaced_by: motdId, retired_at: T0 + 2 });

      // Retired back to deprecated keeps the deprecation and clears the retirement.
      const restored = await restorePreference(db(), THEME, at(T0 + 3));
      expect(restored).toMatchObject({ state: "deprecated", deprecatedAt: T0 + 1, sunsetAt: sunset, retiredAt: null });
      expect(await row("theme")).toEqual({ state: "deprecated", deprecated_at: T0 + 1, sunset_at: sunset, replaced_by: motdId, retired_at: null });

      // Deprecated back to public clears the deprecation.
      expect(await restorePreference(db(), THEME, at(T0 + 4))).toMatchObject({ state: "public", deprecatedAt: null, sunsetAt: null, replacedBy: null });
      expect(await row("theme")).toEqual({ state: "public", deprecated_at: null, sunset_at: null, replaced_by: null, retired_at: null });
      expect(await definitionVersion()).toBe((start ?? 0) + 4);
    });

    it("restores a retired preference within 90 days of its retirement and refuses it after", async () => {
      const size = { project: "ink", segment: "display", key: "size" };
      await deprecatePreference(db(), THEME, ctx);
      await retirePreference(db(), THEME, at(T0));
      expect((await restorePreference(db(), THEME, at(T0 + 90 * DAY_MS))).state).toBe("deprecated");

      await deprecatePreference(db(), size, ctx);
      await retirePreference(db(), size, at(T0));
      await expect(restorePreference(db(), size, at(T0 + 90 * DAY_MS + 1))).rejects.toMatchObject({
        code: "restore_window_over",
        status: 409,
        key: "size",
        expected: "a restore within 90 days of the retirement",
      });
      expect((await row("size"))?.state).toBe("retired");
    });

    it("checks replacedBy and sunsetAt", async () => {
      await createProject(db(), { key: "drift", name: "Drift" }, ctx);
      await createSegment(db(), { project: "drift", key: "display", scope: "user" }, ctx);
      await createPreference(db(), { project: "drift", segment: "display", key: "other", definition: { type: "bool", default: false } }, ctx);

      await expect(deprecatePreference(db(), { ...THEME, replacedBy: { segment: "display", key: "theme" } }, ctx)).rejects.toMatchObject({
        code: "invalid_request",
        status: 400,
      });
      // A preference of another project cannot be named: the lookup is in this project only.
      await expect(deprecatePreference(db(), { ...THEME, replacedBy: { segment: "display", key: "other" } }, ctx)).rejects.toMatchObject({
        code: "preference_not_found",
        key: "other",
      });
      await expect(deprecatePreference(db(), { ...THEME, sunsetAt: T0 }, ctx)).rejects.toMatchObject({ code: "invalid_request" });
      await expect(deprecatePreference(db(), { ...THEME, sunsetAt: 1.5 }, ctx)).rejects.toMatchObject({ code: "invalid_request" });
      expect((await row("theme"))?.state).toBe("public");

      await deprecatePreference(db(), THEME, ctx);
      // sunsetAt and replacedBy go with a deprecation of a public preference only.
      await expect(movePreference(db(), { ...THEME, to: "retired", sunsetAt: T0 + DAY_MS }, ctx)).rejects.toMatchObject({ code: "invalid_request" });
      await expect(movePreference(db(), { ...THEME, to: "public", replacedBy: { segment: "global", key: "motd" } }, ctx)).rejects.toMatchObject({
        code: "invalid_request",
      });
      expect((await row("theme"))?.state).toBe("deprecated");
    });

    it("writes an audit row per move with the actor and the state before and after", async () => {
      await deprecatePreference(db(), { ...THEME, sunsetAt: T0 + DAY_MS }, at(T0 + 1));
      await retirePreference(db(), THEME, at(T0 + 2));
      await restorePreference(db(), THEME, at(T0 + 3));
      const rows = await db().query<{ actor: string; action: string; target_kind: string; before_json: string; after_json: string; created_at: number }>(
        "SELECT actor, action, target_kind, before_json, after_json, created_at FROM audit WHERE created_at > ? ORDER BY created_at",
        [T0],
      );
      expect(rows.map((r) => [r.action, r.actor, r.target_kind])).toEqual([
        ["preference.deprecate", ctx.actor, "preference"],
        ["preference.retire", ctx.actor, "preference"],
        ["preference.restore", ctx.actor, "preference"],
      ]);
      const parsed = rows.map((r) => ({ before: JSON.parse(r.before_json) as Record<string, unknown>, after: JSON.parse(r.after_json) as Record<string, unknown> }));
      expect(parsed.map((p) => [p.before.state, p.after.state])).toEqual([
        ["public", "deprecated"],
        ["deprecated", "retired"],
        ["retired", "deprecated"],
      ]);
      expect(parsed[0]?.after).toMatchObject({ segment: "display", key: "theme", deprecatedAt: T0 + 1, sunsetAt: T0 + DAY_MS, replacedBy: null });
    });

    it("serves a deprecation through reads and the definitions listing, and hides a retired preference", async () => {
      await setValues(db(), { project: "ink", segment: "display", userId: "u1", set: { theme: "dark" } });
      await deprecatePreference(db(), { ...THEME, sunsetAt: T0 + DAY_MS, replacedBy: { segment: "display", key: "size" } }, at(T0 + 1));
      const deprecated = { since: T0 + 1, sunset: T0 + DAY_MS, replacedBy: { segment: "display", key: "size" } };
      const read = await resolveSegment(db(), { project: "ink", segment: "display", userId: "u1", register: false });
      expect(read.values.theme).toBe("dark");
      expect(read.meta.theme).toEqual({ deprecated });
      const listing = await listDefinitions(db(), "ink");
      expect(listing.preferences.find((p) => p.key === "theme")).toMatchObject({ state: "deprecated", deprecated });

      await retirePreference(db(), THEME, ctx);
      expect((await resolveSegment(db(), { project: "ink", segment: "display", userId: "u1", register: false })).values).not.toHaveProperty("theme");
      await expect(setValues(db(), { project: "ink", segment: "display", userId: "u1", set: { theme: "x" } })).rejects.toMatchObject({ code: "preference_retired" });
      // The stored value is kept while retired, and serves again after a restore.
      await restorePreference(db(), THEME, ctx);
      expect((await resolveSegment(db(), { project: "ink", segment: "display", userId: "u1", register: false })).values.theme).toBe("dark");
    });

    it("moves once when two moves race", async () => {
      const results = await Promise.allSettled(Array.from({ length: 4 }, () => deprecatePreference(db(), THEME, ctx)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "invalid_transition" });
      expect(await db().query("SELECT COUNT(*) AS n FROM audit WHERE action = 'preference.deprecate'")).toEqual([{ n: 1 }]);
    });
  });
}
