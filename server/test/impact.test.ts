import { beforeEach, describe, expect, it } from "vitest";
import { createToken } from "../src/auth/store.js";
import { migrate, type Db } from "../src/db/index.js";
import {
  createPreference,
  createProject,
  createSegment,
  DAY_MS,
  impactPreview,
  publishPreference,
  recordRead,
  resolveSegment,
  setValues,
  type PreferenceDefinition,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T0 = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T0 };
const SIZE: PreferenceDefinition = { type: "int", default: 12, constraints: { min: 8, max: 40 } };

/** Users write in turn, a millisecond apart, so the value ids (and so the samples) come in this order. */
async function seed(db: Db): Promise<void> {
  await createProject(db, { key: "ink", name: "Ink" }, ctx);
  await createSegment(db, { project: "ink", key: "display", scope: "user" }, ctx);
  await createSegment(db, { project: "ink", key: "global", scope: "project" }, ctx);
  await createPreference(db, { project: "ink", segment: "display", key: "size", definition: SIZE }, ctx);
  await publishPreference(db, { project: "ink", segment: "display", key: "size" }, ctx);
  await createPreference(db, { project: "ink", segment: "global", key: "motd", definition: { type: "string", nullable: true, default: null } }, ctx);
  await publishPreference(db, { project: "ink", segment: "global", key: "motd" }, ctx);
  let t = T0;
  for (const [user, size] of [
    ["user-secret-1", 10],
    ["user-secret-2", 30],
    ["user-secret-3", 39],
    ["user-secret-5", 20],
  ] as const) {
    t += 1;
    const now = t;
    await setValues(db, { project: "ink", segment: "display", userId: user, set: { size }, now: () => now });
  }
  // A user who never changed size follows the default.
  await resolveSegment(db, { project: "ink", segment: "display", userId: "user-secret-4", register: true, now: () => T0 });
}

const SIZE_AT = { project: "ink", segment: "display", key: "size" };

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} impact preview`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
      await seed(db());
    });

    it("counts the stored values, the ones that fail the new rules and the users on the default, with samples failing first", async () => {
      const preview = await impactPreview(db(), { ...SIZE_AT, definition: { ...SIZE, default: 14, constraints: { min: 8, max: 25 } }, now: () => T0 });
      expect(preview).toEqual({
        key: "size",
        class: "migrating",
        reasons: ["migrating: max lowered from 40 to 25", "safe: default changed"],
        stored: { users: 4, project: 0 },
        failing: 2,
        followingDefault: 1,
        samples: [
          { before: "30", after: "14", fits: false },
          { before: "39", after: "14", fits: false },
          { before: "10", after: "10", fits: true },
        ],
        readers: [],
      });
      expect(JSON.stringify(preview)).not.toContain("user-secret");
    });

    it("fails no stored value for a widening change", async () => {
      const preview = await impactPreview(db(), { ...SIZE_AT, definition: { ...SIZE, type: "double", constraints: { min: 0, max: 100 } } });
      expect(preview.class).toBe("widening");
      expect(preview.failing).toBe(0);
      expect(preview.stored.users).toBe(4);
    });

    it("counts a project value, cuts a long sample to 200 characters, and counts nobody on the default once a value is stored", async () => {
      const motd = { project: "ink", segment: "global", key: "motd" };
      expect((await impactPreview(db(), { ...motd, definition: { type: "string", nullable: true, default: "hi" } })).followingDefault).toBe(1);
      await setValues(db(), { project: "ink", segment: "global", set: { motd: "é".repeat(300) } });
      const preview = await impactPreview(db(), { ...motd, definition: { type: "string", nullable: true, default: null, constraints: { maxLength: 10 } } });
      expect(preview).toMatchObject({ stored: { users: 0, project: 1 }, failing: 1, followingDefault: 0 });
      const sample = preview.samples[0];
      expect([...(sample?.before ?? "")]).toHaveLength(200);
      expect(sample?.before.endsWith("…")).toBe(true);
      expect(sample?.after).toBe("null");
    });

    it("names the tokens that read the preference in the last 30 days", async () => {
      const app = await createToken(db(), { kind: "project", project: "ink" }, { name: "ink-app", scope: "rw", actor: ctx.actor, at: T0 });
      const old = await createToken(db(), { kind: "project", project: "ink" }, { name: "old-app", scope: "ro", actor: ctx.actor, at: T0 });
      const sizeId = (await db().query<{ id: string }>("SELECT id FROM preference WHERE key = 'size'"))[0]?.id ?? "";
      const now = T0 + 40 * DAY_MS;
      await recordRead(db(), { preferenceIds: [sizeId], tokenId: old.id, now: () => now - 31 * DAY_MS });
      await recordRead(db(), { preferenceIds: [sizeId], tokenId: app.id, now: () => now - 2 * DAY_MS });
      expect((await impactPreview(db(), { ...SIZE_AT, definition: SIZE, now: () => now })).readers).toEqual(["ink-app"]);
    });

    it("writes nothing and refuses a definition that does not hold", async () => {
      const counts = async () =>
        db().query("SELECT (SELECT COUNT(*) FROM audit) AS audit, (SELECT COUNT(*) FROM value) AS value, (SELECT COUNT(*) FROM preference_version) AS versions, (SELECT COUNT(*) FROM app_user) AS users");
      const before = await counts();
      await impactPreview(db(), { ...SIZE_AT, definition: { ...SIZE, default: 9 } });
      expect(await counts()).toEqual(before);
      await expect(impactPreview(db(), { ...SIZE_AT, definition: { type: "int", default: 99, constraints: { max: 50 } } })).rejects.toMatchObject({ code: "invalid_default" });
      await expect(impactPreview(db(), { ...SIZE_AT, key: "nope", definition: SIZE })).rejects.toMatchObject({ code: "preference_not_found" });
    });
  });
}
