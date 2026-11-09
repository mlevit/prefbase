import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import type { Db, Param } from "../src/db/types.js";
import { DAY_MS, READ_INTERVAL_MS, renamePreference } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, T0 } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

// What a read through /api/v1 leaves in the usage tables ("Usage" in the upstream design notes).

const USER = "/api/v1/projects/demo/users/alice/segments/prefs";
const SITE = "/api/v1/projects/demo/segments/site";
const ADMIN = "/api/admin/projects/demo";
const THEME = `${ADMIN}/segments/prefs/preferences/theme`;
const LEGACY = `${ADMIN}/segments/prefs/preferences/legacy_mode`;
/** The preferences of `prefs` that a read serves. `beta` is a draft. */
const SERVED = ["font_size", "legacy_mode", "tags", "theme"];

interface ReadRow {
  key: string;
  token: string;
  last_read_at: number;
}

/** The statements that write usage, counted: a Proxy over the handle, so the app and the domain use the counting one. */
function countingDb(db: Db): { db: Db; usageWrites: () => number } {
  let n = 0;
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (prop !== "run") return value;
      return (sql: string, params?: readonly Param[]) => {
        if (/preference_read|last_read_at/.test(sql)) n += 1;
        return target.run(sql, params);
      };
    },
  });
  return { db: wrapped, usageWrites: () => n };
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} /api/v1 usage`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });

    const reads = () =>
      db().query<ReadRow>(
        `SELECT p.key, t.name AS token, r.last_read_at FROM preference_read r
           JOIN preference p ON p.id = r.preference_id JOIN token t ON t.id = r.token_id ORDER BY p.key, t.name`,
      );
    const lastReadAt = () => db().query<{ key: string; last_read_at: number }>("SELECT key, last_read_at FROM preference WHERE last_read_at IS NOT NULL ORDER BY key");
    const written = (rows: ReadRow[], at: number) => rows.map((r) => ({ ...r, last_read_at: at }));

    it("records the served preferences of a user segment once, for the token that read, and not the draft", async () => {
      const h = harness(db());
      expect((await h.call("GET", USER, { token: tokens.TOKEN })).status).toBe(200);
      expect(await reads()).toEqual(SERVED.map((key) => ({ key, token: "demo-app", last_read_at: T0 })));
      expect(await lastReadAt()).toEqual(SERVED.map((key) => ({ key, last_read_at: T0 })));
    });

    it("records the preferences of a project-scope segment, and each token on its own", async () => {
      const h = harness(db());
      expect((await h.call("GET", SITE, { token: tokens.TOKEN })).status).toBe(200);
      expect((await h.call("GET", SITE, { token: tokens.RO_TOKEN })).status).toBe(200);
      expect(await reads()).toEqual(
        ["maintenance", "motd"].flatMap((key) => ["demo-app", "demo-reader"].map((token) => ({ key, token, last_read_at: T0 }))),
      );
    });

    it("costs no statement for a second read inside the hour, and records again once the hour is over", async () => {
      const counted = countingDb(db());
      const h = harness(counted.db);
      await h.call("GET", USER, { token: tokens.TOKEN });
      const first = counted.usageWrites();
      expect(first).toBeGreaterThan(0);
      const rows = await reads();
      expect(rows).toHaveLength(SERVED.length);

      // 59 minutes later, and again at the end of the minute before the hour: nothing is written.
      h.clock.t = T0 + 59 * 60_000;
      await h.call("GET", USER, { token: tokens.TOKEN });
      h.clock.t = T0 + READ_INTERVAL_MS - 1;
      await h.call("GET", USER, { token: tokens.TOKEN });
      expect(counted.usageWrites()).toBe(first);
      expect(await reads()).toEqual(rows);

      // Exactly one hour after the write, the pair is due.
      h.clock.t = T0 + READ_INTERVAL_MS;
      await h.call("GET", USER, { token: tokens.TOKEN });
      expect(counted.usageWrites()).toBeGreaterThan(first);
      expect(await reads()).toEqual(written(rows, T0 + READ_INTERVAL_MS));
      expect(await lastReadAt()).toEqual(SERVED.map((key) => ({ key, last_read_at: T0 + READ_INTERVAL_MS })));
    });

    it("counts an answer of 304 as a read, because the client still uses the preferences", async () => {
      const h = harness(db());
      const first = await h.call("GET", USER, { token: tokens.TOKEN });
      const etag = first.headers.get("etag") ?? "";
      expect(etag).not.toBe("");
      h.clock.t = T0 + READ_INTERVAL_MS;
      const again = await h.call("GET", USER, { token: tokens.TOKEN, headers: { "if-none-match": etag } });
      expect(again.status).toBe(304);
      expect((await reads()).map((r) => r.last_read_at)).toEqual(SERVED.map(() => T0 + READ_INTERVAL_MS));
    });

    it("does not count explain, definitions, a write or any admin read", async () => {
      const h = harness(db());
      const ok = async (res: Promise<Response>) => expect((await res).status).toBe(200);
      await ok(h.call("GET", `${USER}/explain/theme`, { token: tokens.TOKEN }));
      await ok(h.call("GET", `${SITE}/explain/motd`, { token: tokens.TOKEN }));
      await ok(h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN }));
      await ok(h.call("PATCH", USER, { token: tokens.TOKEN, body: { set: { theme: "dark" } } }));
      const admin = { token: tokens.ADMIN_TOKEN };
      await ok(h.call("GET", THEME, admin));
      await ok(h.call("GET", `${ADMIN}/definitions`, admin));
      await ok(h.call("GET", `${ADMIN}/definition`, admin));
      await ok(h.call("GET", `${ADMIN}/users`, admin));
      await ok(h.call("GET", `${ADMIN}/usage`, admin));
      expect(await reads()).toEqual([]);
      expect(await lastReadAt()).toEqual([]);
    });

    it("does not record a read that is refused: a missing user id, an unknown segment or another project", async () => {
      const h = harness(db());
      await expectError(await h.call("GET", "/api/v1/projects/demo/segments/prefs", { token: tokens.TOKEN }), 400, "user_required");
      await expectError(await h.call("GET", "/api/v1/projects/demo/users/alice/segments/nope", { token: tokens.TOKEN }), 404, "segment_not_found");
      await expectError(await h.call("GET", "/api/v1/projects/other/users/alice/segments/prefs", { token: tokens.TOKEN }), 403, "forbidden_project");
      expect(await reads()).toEqual([]);
    });

    it("shows the token name in the preference detail and the impact, and moves readyToRetire", async () => {
      const h = harness(db());
      const admin = { token: tokens.ADMIN_TOKEN };
      // legacy_mode was deprecated 40 days ago and nobody has read it since.
      h.clock.t = T0 - 40 * DAY_MS;
      expect((await h.call("POST", `${LEGACY}/move`, { ...admin, body: { to: "deprecated" } })).status).toBe(200);
      h.clock.t = T0;
      const ready = async (quietDays: number) => (await json<{ readyToRetire: { key: string; lastReadAt: number | null }[] }>(await h.call("GET", `${ADMIN}/usage?quietDays=${quietDays}`, admin))).readyToRetire;
      expect(await ready(30)).toEqual([expect.objectContaining({ key: "legacy_mode", lastReadAt: null }) as unknown]);

      // Two apps read the segment, one of them an hour later.
      await h.call("GET", USER, { token: tokens.TOKEN });
      h.clock.t = T0 + READ_INTERVAL_MS;
      await h.call("GET", USER, { token: tokens.RO_TOKEN });

      expect(await ready(30)).toEqual([]);
      const detail = await json<{ usage: unknown }>(await h.call("GET", LEGACY, admin));
      expect(detail.usage).toEqual({
        lastReadAt: T0 + READ_INTERVAL_MS,
        readers: [
          { name: "demo-reader", lastReadAt: T0 + READ_INTERVAL_MS },
          { name: "demo-app", lastReadAt: T0 },
        ],
      });
      const theme = await json<{ usage: { readers: { name: string }[] } }>(await h.call("GET", THEME, admin));
      expect(theme.usage.readers.map((r) => r.name)).toEqual(["demo-reader", "demo-app"]);

      // A pending revision lists the tokens that read the preference in the last 30 days.
      const made = await h.call("POST", `${THEME}/revision`, { ...admin, body: { patch: { default: "dark" } } });
      expect(made.status).toBe(201);
      expect((await json<{ impact: { readers: string[] } }>(made)).impact.readers.sort()).toEqual(["demo-app", "demo-reader"]);

      // Thirty-one days of quiet bring it back.
      h.clock.t = T0 + READ_INTERVAL_MS + 31 * DAY_MS;
      expect((await ready(30)).map((r) => r.key)).toEqual(["legacy_mode"]);
    });

    it("records a preference once when a read serves it under its key and its alias", async () => {
      await renamePreference(db(), { project: "demo", segment: "prefs", key: "theme", newKey: "colour" }, { actor: "admin:test", now: () => T0 });
      const h = harness(db());
      const res = await h.call("GET", USER, { token: tokens.TOKEN });
      expect(Object.keys((await json<{ values: object }>(res)).values)).toEqual(expect.arrayContaining(["colour", "theme"]));
      expect(await reads()).toEqual(["colour", "font_size", "legacy_mode", "tags"].map((key) => ({ key, token: "demo-app", last_read_at: T0 })));
    });

    it("answers 200 with the values when the record fails, and logs one short line with no token or value", async () => {
      // The table is gone, so the write of the record fails for real.
      await db().exec("DROP TABLE preference_read");
      const h = harness(db());
      const res = await h.call("GET", USER, { token: tokens.TOKEN });
      expect(res.status).toBe(200);
      expect((await json<{ values: Record<string, unknown> }>(res)).values).toMatchObject({ theme: "light", font_size: 14 });
      const failed = h.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => String(l.msg).startsWith("could not record a read"));
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ level: 40, msg: "could not record a read, so usage lags" });
      expect(JSON.stringify(failed[0])).not.toContain(tokens.TOKEN);
      expect(JSON.stringify(failed[0])).not.toContain("alice");
      expect(h.lines.join("\n")).not.toContain(tokens.TOKEN);
    });

    it("answers 200 when the record throws at once, and when it rejects", async () => {
      const throwing = harness(db(), {}, { extra: { recordRead: () => { throw new Error("boom"); } } });
      expect((await throwing.call("GET", USER, { token: tokens.TOKEN })).status).toBe(200);
      expect(throwing.lines.filter((l) => l.includes("could not record a read"))).toHaveLength(1);

      const rejecting = harness(db(), {}, { extra: { recordRead: () => Promise.reject(new Error("no")) } });
      expect((await rejecting.call("GET", SITE, { token: tokens.TOKEN })).status).toBe(200);
      expect(rejecting.lines.filter((l) => l.includes("could not record a read"))).toHaveLength(1);
      expect(await reads()).toEqual([]);
    });

    it("does not wait for the record: the answer arrives while the write is still pending", async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<number>((resolve) => {
        release = () => resolve(0);
      });
      const h = harness(db(), {}, { extra: { recordRead: () => gate } });
      const res = await h.app.request(`http://prefbase.test${USER}`, { headers: { authorization: `Bearer ${tokens.TOKEN}` } });
      expect(res.status).toBe(200);
      expect((await json<{ revision: number }>(res)).revision).toBe(0);
      release();
      await h.settle();
    });
  });
}
