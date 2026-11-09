import { beforeEach, describe, expect, it } from "vitest";
import { createToken } from "../src/auth/store.js";
import { migrate, type Db } from "../src/db/index.js";
import type { Queryable } from "../src/db/types.js";
import {
  createPreference,
  createProject,
  createSegment,
  DAY_MS,
  deprecatePreference,
  publishPreference,
  READ_INTERVAL_MS,
  readyToRetire,
  recordRead,
  usageOf,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const T0 = 1_762_400_000_000;
const ctx = { actor: "admin@example.test", now: () => T0 };

async function seed(db: Db): Promise<void> {
  await createProject(db, { key: "ink", name: "Ink" }, ctx);
  await createSegment(db, { project: "ink", key: "display", scope: "user" }, ctx);
  for (const key of ["theme", "size", "old", "older"]) {
    await createPreference(db, { project: "ink", segment: "display", key, definition: { type: "int", default: 1 } }, ctx);
    await publishPreference(db, { project: "ink", segment: "display", key }, ctx);
  }
}

/** A handle on the same database that counts the statements it runs. Each wrapper is a new handle. */
function counting(db: Db): { q: Queryable; calls: () => number } {
  let n = 0;
  const q: Queryable = {
    dialect: db.dialect,
    query: (sql, params) => {
      n += 1;
      return db.query(sql, params);
    },
    run: (sql, params) => {
      n += 1;
      return db.run(sql, params);
    },
    exec: (sql) => {
      n += 1;
      return db.exec(sql);
    },
  };
  return { q, calls: () => n };
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} usage tracking`, () => {
    const db = freshDb(target);
    let ids: Record<string, string>;
    let tokenId: string;
    beforeEach(async () => {
      await migrate(db());
      await seed(db());
      ids = Object.fromEntries((await db().query<{ id: string; key: string }>("SELECT id, key FROM preference")).map((r) => [r.key, r.id]));
      tokenId = (await createToken(db(), { kind: "project", project: "ink" }, { name: "ink-app", scope: "rw", actor: ctx.actor, at: T0 })).id;
    });

    const lastRead = async (key: string) => (await db().query<{ last_read_at: number | null }>("SELECT last_read_at FROM preference WHERE key = ?", [key]))[0]?.last_read_at;
    const pairs = () => db().query("SELECT preference_id, token_id, last_read_at FROM preference_read ORDER BY preference_id");

    it("writes each pair at most once an hour, and costs no statement while this process wrote it within the hour", async () => {
      const { q, calls } = counting(db());
      const preferenceIds = [ids.theme ?? "", ids.size ?? ""];
      expect(await recordRead(q, { preferenceIds, tokenId, now: () => T0 })).toBe(2);
      // Per pair: one upsert, and one update of the preference because the upsert wrote.
      expect(calls()).toBe(4);
      expect(await lastRead("theme")).toBe(T0);
      expect(await pairs()).toHaveLength(2);

      expect(await recordRead(q, { preferenceIds, tokenId, now: () => T0 + READ_INTERVAL_MS - 1 })).toBe(0);
      expect(calls()).toBe(4);
      expect(await lastRead("theme")).toBe(T0);

      expect(await recordRead(q, { preferenceIds, tokenId, now: () => T0 + READ_INTERVAL_MS })).toBe(2);
      expect(calls()).toBe(8);
      expect(await lastRead("size")).toBe(T0 + READ_INTERVAL_MS);
    });

    it("writes nothing when another process wrote the pair within the hour: one conditional statement, no update", async () => {
      await recordRead(db(), { preferenceIds: [ids.theme ?? ""], tokenId, now: () => T0 });
      const other = counting(db());
      expect(await recordRead(other.q, { preferenceIds: [ids.theme ?? ""], tokenId, now: () => T0 + 1000 })).toBe(0);
      expect(other.calls()).toBe(1);
      expect(await pairs()).toEqual([{ preference_id: ids.theme, token_id: tokenId, last_read_at: T0 }]);
    });

    it("reports the last read and the tokens that read a preference", async () => {
      const other = (await createToken(db(), { kind: "project", project: "ink" }, { name: "tv-app", scope: "ro", actor: ctx.actor, at: T0 })).id;
      await recordRead(db(), { preferenceIds: [ids.theme ?? ""], tokenId, now: () => T0 });
      await recordRead(db(), { preferenceIds: [ids.theme ?? ""], tokenId: other, now: () => T0 + 5 * DAY_MS });
      expect(await usageOf(db(), { project: "ink", segment: "display", key: "theme" })).toEqual({
        key: "theme",
        lastReadAt: T0 + 5 * DAY_MS,
        readers: [
          { name: "tv-app", lastReadAt: T0 + 5 * DAY_MS },
          { name: "ink-app", lastReadAt: T0 },
        ],
      });
      expect(await usageOf(db(), { project: "ink", segment: "display", key: "size" })).toEqual({ key: "size", lastReadAt: null, readers: [] });
    });

    it("lists the deprecated preferences nobody read for quietDays days, counting from the later of deprecation and last read", async () => {
      const at = (t: number) => ({ actor: ctx.actor, now: () => t });
      // old: deprecated long ago and read long ago. older: deprecated long ago, never read. size: deprecated today.
      await recordRead(db(), { preferenceIds: [ids.old ?? ""], tokenId, now: () => T0 + DAY_MS });
      await deprecatePreference(db(), { project: "ink", segment: "display", key: "old" }, at(T0));
      await deprecatePreference(db(), { project: "ink", segment: "display", key: "older" }, at(T0));
      const now = T0 + 40 * DAY_MS;
      await deprecatePreference(db(), { project: "ink", segment: "display", key: "size" }, at(now));
      const ready = await readyToRetire(db(), { project: "ink", quietDays: 30, now: () => now });
      expect(ready).toEqual([
        { segment: "display", key: "old", deprecatedAt: T0, lastReadAt: T0 + DAY_MS },
        { segment: "display", key: "older", deprecatedAt: T0, lastReadAt: null },
      ]);
      // A read 20 days ago keeps old out of a 30-day list.
      await recordRead(db(), { preferenceIds: [ids.old ?? ""], tokenId, now: () => now - 20 * DAY_MS });
      expect((await readyToRetire(db(), { project: "ink", quietDays: 30, now: () => now })).map((r) => r.key)).toEqual(["older"]);
      await expect(readyToRetire(db(), { project: "ink", quietDays: 0 })).rejects.toMatchObject({ code: "invalid_request" });
    });
  });
}
