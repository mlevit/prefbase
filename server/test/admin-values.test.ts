import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { resolveSegment } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, T0, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const DEMO = "/api/admin/projects/demo";
const SITE = `${DEMO}/segments/site/values`;
const ALICE = `${DEMO}/users/alice/segments/prefs/values`;

interface AuditEntry {
  action: string;
  actor: string;
  targetKind: string | null;
  before: unknown;
  after: unknown;
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} /api/admin value routes`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });

    const count = async (table: string) => (await db().query(`SELECT * FROM ${table}`)).length;
    const valueAudit = async (h: Harness, cookie: string) =>
      (await json<{ entries: AuditEntry[] }>(await h.call("GET", `${DEMO}/audit`, { cookie }))).entries.filter((e) => e.action === "values.update");

    it("refuses each route without a credential, with a project token, cross-origin with a cookie, and for an unknown project", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      await resolveSegment(db(), { project: "demo", segment: "prefs", userId: "alice", register: true, now: () => T0 });
      const before = { audit: await count("audit"), values: await count("value"), users: await count("app_user") };
      const routes = (project: string): [string, string, unknown?][] => [
        ["GET", `/api/admin/projects/${project}/segments/site/values`],
        ["PATCH", `/api/admin/projects/${project}/segments/site/values`, { set: { maintenance: true } }],
        ["GET", `/api/admin/projects/${project}/users/alice/segments/prefs/values`],
        ["PATCH", `/api/admin/projects/${project}/users/alice/segments/prefs/values`, { set: { theme: "dark" } }],
      ];
      for (const [method, path, body] of routes("demo")) {
        const withBody = body === undefined ? {} : { body };
        await expectError(await h.call(method, path, withBody), 401, "unauthorized");
        await expectError(await h.call(method, path, { ...withBody, token: tokens.TOKEN }), 403, "project_token_not_allowed");
        if (method !== "GET") {
          await expectError(await h.call(method, path, { ...withBody, cookie, origin: "http://evil.test" }), 403, "cross_origin");
          await expectError(await h.call(method, path, { ...withBody, cookie, origin: null }), 403, "cross_origin");
        }
      }
      for (const [method, path, body] of routes("nope")) {
        await expectError(await h.call(method, path, { ...(body === undefined ? {} : { body }), token: tokens.ADMIN_TOKEN }), 404, "project_not_found");
      }
      // Apps write values through /api/v1 only: a project token never reaches an admin write.
      expect({ audit: await count("audit"), values: await count("value"), users: await count("app_user") }).toEqual(before);
    });

    it("reads and writes a project-scope segment in the /api/v1 shape, and audits each key's value before and after", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      const first = await h.call("GET", SITE, { cookie });
      expect(first.status).toBe(200);
      const read = await json(first);
      expect(read).toEqual({ values: { motd: null, maintenance: false }, sources: { motd: "default", maintenance: "default" }, meta: {}, revision: 0 });
      expect(read).toEqual(await json(await h.call("GET", "/api/v1/projects/demo/segments/site", { token: tokens.TOKEN })));

      const set = await h.call("PATCH", SITE, { cookie, body: { set: { maintenance: true, motd: "Back at five" }, ifRevision: 0 } });
      expect(set.status).toBe(200);
      expect(await json(set)).toEqual({
        values: { motd: "Back at five", maintenance: true },
        sources: { motd: "project", maintenance: "project" },
        meta: {},
        revision: 1,
      });
      // Apps read the change through /api/v1.
      expect(await json(await h.call("GET", "/api/v1/projects/demo/segments/site", { token: tokens.TOKEN }))).toMatchObject({ values: { maintenance: true }, revision: 1 });

      // Reset to default is unset.
      const reset = await h.call("PATCH", SITE, { cookie, body: { unset: ["motd"], ifRevision: 1 } });
      expect(await json(reset)).toMatchObject({ values: { motd: null }, sources: { motd: "default", maintenance: "project" }, revision: 2 });

      // An app wrote since the admin's read: the write answers 412 and writes nothing.
      await expectError(await h.call("PATCH", SITE, { cookie, body: { set: { maintenance: false }, ifRevision: 1 } }), 412, "revision_mismatch");
      const bad = await expectError(await h.call("PATCH", SITE, { cookie, body: { set: { maintenance: "yes" } } }), 422, "invalid_type");
      expect(bad.key).toBe("maintenance");
      await expectError(await h.call("PATCH", SITE, { cookie, body: { set: { nope: 1 } } }), 422, "unknown_preference");
      await expectError(await h.call("PATCH", SITE, { cookie, body: {} }), 400, "invalid_request");
      await expectError(await h.call("PATCH", SITE, { cookie, body: { set: { maintenance: true }, ifMatch: 2 } }), 400, "invalid_request");
      await expectError(await h.call("PATCH", SITE, { cookie, body: { set: { maintenance: true }, ifRevision: -1 } }), 400, "invalid_request");
      await expectError(await h.call("GET", `${DEMO}/segments/nope/values`, { cookie }), 404, "segment_not_found");

      // Newest first. The 412 and the refused writes left no row.
      const audit = await valueAudit(h, cookie);
      expect(audit.map(({ actor, targetKind, before, after }) => ({ actor, targetKind, before, after }))).toEqual([
        {
          actor: "admin:root",
          targetKind: "segment",
          before: { segment: "site", values: { motd: "Back at five" } },
          after: { segment: "site", scope: "project", set: [], unset: ["motd"], values: { motd: null } },
        },
        {
          actor: "admin:root",
          targetKind: "segment",
          before: { segment: "site", values: { maintenance: false, motd: null } },
          after: { segment: "site", scope: "project", set: ["maintenance", "motd"], unset: [], values: { maintenance: true, motd: "Back at five" } },
        },
      ]);
    });

    it("refuses a user on a project-scope segment, and a project path for a user-scope segment", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      await expectError(await h.call("GET", `${DEMO}/users/alice/segments/site/values`, { cookie }), 400, "user_not_allowed");
      await expectError(await h.call("PATCH", `${DEMO}/users/alice/segments/site/values`, { cookie, body: { set: { maintenance: true } } }), 400, "user_not_allowed");
      await expectError(await h.call("GET", `${DEMO}/segments/prefs/values`, { cookie }), 400, "user_required");
      await expectError(await h.call("PATCH", `${DEMO}/segments/prefs/values`, { cookie, body: { set: { theme: "dark" } } }), 400, "user_required");
    });

    it("shows an unknown user the defaults and never creates the user, on a read or a write", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const read = await h.call("GET", ALICE, { cookie });
      expect(await json(read)).toEqual({
        values: { theme: "light", font_size: 14, tags: [], legacy_mode: false },
        sources: { theme: "default", font_size: "default", tags: "default", legacy_mode: "default" },
        meta: {},
        revision: 0,
        registered: false,
        firstSeenAt: null,
        lastSeenAt: null,
      });
      const before = await count("audit");
      const missing = await expectError(await h.call("PATCH", ALICE, { cookie, body: { set: { theme: "dark" } } }), 404, "user_not_found");
      expect(JSON.stringify(missing)).not.toContain("alice");
      expect({ users: await count("app_user"), revisions: await count("segment_revision"), values: await count("value"), audit: await count("audit") }).toEqual({
        users: 0,
        revisions: 0,
        values: 0,
        audit: before,
      });
    });

    it("writes a known user's values without moving last_seen_at, and audits the keys only", async () => {
      // tick: each call moves the clock 1 ms, so the audit rows sort in call order.
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      expect((await h.call("GET", "/api/v1/projects/demo/users/alice/segments/prefs", { token: tokens.TOKEN })).status).toBe(200);
      const seen = h.clock.t;
      h.clock.t = T0 + 10 * 60_000;

      const read = await json(await h.call("GET", ALICE, { cookie }));
      expect(read).toMatchObject({ registered: true, firstSeenAt: seen, lastSeenAt: seen, revision: 0 });
      const written = await h.call("PATCH", ALICE, { cookie, body: { set: { theme: "dark", tags: ["secret-tag-xyz"] }, ifRevision: 0 } });
      expect(written.status).toBe(200);
      expect(await json(written)).toEqual({
        values: { theme: "dark", font_size: 14, tags: ["secret-tag-xyz"], legacy_mode: false },
        sources: { theme: "user", font_size: "default", tags: "user", legacy_mode: "default" },
        meta: {},
        revision: 1,
        registered: true,
        firstSeenAt: seen,
        lastSeenAt: seen,
      });
      expect(await json(await h.call("PATCH", ALICE, { cookie, body: { unset: ["tags"], ifRevision: 1 } }))).toMatchObject({ values: { tags: [] }, revision: 2 });
      expect((await db().query<{ t: number }>("SELECT last_seen_at AS t FROM app_user"))[0]?.t).toBe(seen);

      const audit = await valueAudit(h, cookie);
      expect(audit.map((e) => [e.before, e.after])).toEqual([
        [null, { segment: "prefs", scope: "user", set: [], unset: ["tags"] }],
        [null, { segment: "prefs", scope: "user", set: ["theme", "tags"], unset: [] }],
      ]);
      const rows = JSON.stringify(await db().query("SELECT * FROM audit"));
      expect(rows).not.toContain("secret-tag-xyz");
      expect(rows).not.toContain("alice");
    });

    it("records no read and registers no one on an admin read", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      await resolveSegment(db(), { project: "demo", segment: "prefs", userId: "alice", register: true, now: () => T0 });
      h.clock.t = T0 + 10 * 60_000;
      expect((await h.call("GET", SITE, { cookie })).status).toBe(200);
      expect((await h.call("GET", ALICE, { cookie })).status).toBe(200);
      expect((await h.call("GET", `${DEMO}/users/bob/segments/prefs/values`, { cookie })).status).toBe(200);
      expect(await count("preference_read")).toBe(0);
      expect(await db().query("SELECT key FROM preference WHERE last_read_at IS NOT NULL")).toEqual([]);
      expect(await db().query("SELECT user_id, last_seen_at FROM app_user")).toEqual([{ user_id: "alice", last_seen_at: T0 }]);
    });
  });
}
