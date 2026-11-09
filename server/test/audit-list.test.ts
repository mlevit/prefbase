import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { writeAudit } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, T0, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

interface Entry {
  id: string;
  project: string | null;
  actor: string;
  actorName?: string;
  action: string;
  targetKind: string | null;
  createdAt: number;
}
interface Page {
  entries: Entry[];
  next: number | null;
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} the audit log, filtered`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    let cookie: string;
    let h: Harness;

    /**
     * The seed's rows (actor admin:seed, all at T0, so only the id orders them), the setup row of root, a project the
     * admin token "cli" made, and rows of a proxy admin, of a token that no longer exists, and of names with '_'.
     */
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
      h = harness(db(), {}, { tick: true });
      cookie = await setUp(h);
      expect((await h.call("POST", "/api/admin/projects", { token: tokens.ADMIN_TOKEN, body: { key: "made", name: "Made by a token" } })).status).toBe(201);
      // At the seed's time: the token's project.create (a later tick) stays the newest row.
      const at = T0;
      await writeAudit(db(), { actor: "proxy:alice@example.test", action: "admin.login", projectId: null, at });
      await writeAudit(db(), { actor: "token:00000000-0000-7000-8000-000000000000", action: "token.create", projectId: null, at });
      await writeAudit(db(), { actor: "admin:a_b", action: "admin.login", projectId: null, at });
      await writeAudit(db(), { actor: "admin:axb", action: "admin.login", projectId: null, at });
    });

    const list = async (query: string, path = "/api/admin/audit") => {
      const res = await h.call("GET", `${path}${query === "" ? "" : `?${query}`}`, { cookie });
      expect(res.status).toBe(200);
      return json<Page>(res);
    };
    const all = async () => (await db().query<{ n: number }>("SELECT COUNT(*) AS n FROM audit"))[0]?.n ?? 0;

    it("lists every row by default, newest first, each with its project key", async () => {
      const page = await list("limit=200");
      expect(page.entries).toHaveLength(Number(await all()));
      expect(page.next).toBeNull();
      const times = page.entries.map((e) => e.createdAt);
      expect(times).toEqual([...times].sort((a, b) => b - a));
      expect(page.entries[0]).toMatchObject({ action: "project.create", project: "made", actorName: "cli" });
      expect(new Set(page.entries.map((e) => e.project))).toEqual(new Set(["demo", "other", "made", null]));
    });

    it("filters by project, by none, and gives no rows for an unknown key", async () => {
      const demo = await list("project=demo&limit=200");
      expect(demo.entries.length).toBeGreaterThan(0);
      expect(demo.entries.every((e) => e.project === "demo")).toBe(true);
      const none = await list("project=none&limit=200");
      expect(none.entries.map((e) => e.action).sort()).toEqual(["admin.login", "admin.login", "admin.login", "admin.setup", "admin_token.create", "token.create"]);
      expect(none.entries.every((e) => e.project === null)).toBe(true);
      expect(await list("project=gone")).toEqual({ entries: [], next: null });
    });

    it("filters by an action prefix or a whole code, with '%' and '_' as plain characters", async () => {
      const prefix = await list("action=preference.&limit=200");
      expect(prefix.entries.length).toBeGreaterThan(0);
      expect(prefix.entries.every((e) => e.action.startsWith("preference."))).toBe(true);
      const exact = await list("action=preference.publish&limit=200");
      expect(new Set(exact.entries.map((e) => e.action))).toEqual(new Set(["preference.publish"]));
      // '_' is no wildcard: admin_ finds admin_token.create, never admin.setup or admin.login.
      expect((await list("action=admin_")).entries.map((e) => e.action)).toEqual(["admin_token.create"]);
      expect((await list("action=admin%")).entries).toEqual([]);
      // Case-sensitive on both databases.
      expect((await list("action=PREFERENCE.")).entries).toEqual([]);
    });

    it("filters by actor: the actor text, an admin or proxy name, or a token name", async () => {
      const actors = async (q: string) => [...new Set((await list(`actor=${encodeURIComponent(q)}&limit=200`)).entries.map((e) => e.actor))].sort();
      expect(await actors("root")).toEqual(["admin:root"]);
      expect(await actors("admin:ro")).toEqual(["admin:root"]);
      expect(await actors("alice")).toEqual(["proxy:alice@example.test"]);
      expect(await actors("proxy:")).toEqual(["proxy:alice@example.test"]);
      expect(await actors("se")).toEqual(["admin:seed"]);
      // The admin token "cli" made the project: its name finds its rows, and each row names it.
      const byToken = await list("actor=cl");
      expect(byToken.entries.map((e) => [e.action, e.actorName])).toEqual([["project.create", "cli"]]);
      expect(byToken.entries[0]?.actor).toMatch(/^token:/);
      // '_' is no wildcard in an actor either.
      expect(await actors("a_b")).toEqual(["admin:a_b"]);
      expect(await actors("a%")).toEqual([]);
    });

    it("names a token actor only while the token exists, a revoked one included", async () => {
      const rows = (await list("project=none&action=token.create")).entries;
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty("actorName");
      const id = (await db().query<{ id: string }>("SELECT id FROM token WHERE name = 'cli'"))[0]?.id ?? "";
      expect((await h.call("DELETE", `/api/admin/admin-tokens/${id}`, { cookie })).status).toBe(204);
      expect((await list("project=made")).entries.map((e) => e.actorName)).toEqual(["cli"]);
    });

    it("combines the filters", async () => {
      const page = await list("project=demo&action=preference.publish&actor=seed&limit=200");
      expect(page.entries).toHaveLength(6);
      expect(page.entries.every((e) => e.project === "demo" && e.action === "preference.publish" && e.actor === "admin:seed")).toBe(true);
      expect((await list("project=other&action=preference.publish&actor=root")).entries).toEqual([]);
      expect((await list("project=none&actor=alice&action=admin.")).entries.map((e) => e.actor)).toEqual(["proxy:alice@example.test"]);
    });

    it("pages without a gap or a repeat when many rows share one time", async () => {
      const whole = (await list("limit=200")).entries.map((e) => e.id);
      const seen: string[] = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const page: Page = await list(`limit=7&offset=${offset}`);
        seen.push(...page.entries.map((e) => e.id));
        offset = page.next;
      }
      expect(seen).toEqual(whole);
      // The same with a filter on.
      const demo = (await list("project=demo&limit=200")).entries.map((e) => e.id);
      const first = await list("project=demo&limit=5");
      const second = await list("project=demo&limit=5&offset=5");
      expect([...first.entries, ...second.entries].map((e) => e.id)).toEqual(demo.slice(0, 10));
    });

    it("filters a project's own log by action and actor, in the same shape", async () => {
      const path = "/api/admin/projects/demo/audit";
      const page = await list("action=segment.", path);
      expect(page.entries.map((e) => [e.action, e.project])).toEqual([
        ["segment.create", "demo"],
        ["segment.create", "demo"],
      ]);
      expect((await list("actor=root", path)).entries).toEqual([]);
      await expectError(await h.call("GET", "/api/admin/projects/gone/audit", { cookie }), 404, "project_not_found");
    });

    it("is open to an admin token without the functions scope, and to no project token", async () => {
      const res = await h.call("GET", "/api/admin/audit?project=none", { token: tokens.ADMIN_TOKEN });
      expect(res.status).toBe(200);
      expect((await json<Page>(res)).entries.length).toBeGreaterThan(0);
      expect((await h.call("GET", "/api/admin/projects/demo/audit?action=preference.", { token: tokens.ADMIN_TOKEN })).status).toBe(200);
      await expectError(await h.call("GET", "/api/admin/audit"), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/admin/audit", { token: tokens.TOKEN }), 403, "project_token_not_allowed");
      await expectError(await h.call("GET", `/api/admin/audit?action=${"x".repeat(257)}`, { cookie }), 400, "invalid_request");
    });
  });
}
