import { beforeEach, describe, expect, it } from "vitest";
import { uuidv7 } from "../src/db/ids.js";
import { migrate } from "../src/db/index.js";
import type { Db } from "../src/db/types.js";
import { deleteProject, PROJECT_TABLES } from "../src/domain/index.js";
import { freshDb, listTables, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, T0, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const DEMO = "/api/admin/projects/demo";
const HOUR = 3_600_000;

type Counts = Record<string, number>;
type Row = Record<string, unknown>;

/** Every table that reaches `project` through its foreign keys, read from the schema itself. */
async function tablesReachingProject(db: Db): Promise<string[]> {
  const edges: { child: string; parent: string }[] = [];
  if (db.dialect === "sqlite") {
    for (const table of await listTables(db)) {
      for (const fk of await db.query<{ parent: string }>('SELECT "table" AS parent FROM pragma_foreign_key_list(?)', [table])) edges.push({ child: table, parent: fk.parent });
    }
  } else {
    edges.push(
      ...(await db.query<{ child: string; parent: string }>(
        `SELECT tc.table_name AS child, ccu.table_name AS parent
           FROM information_schema.table_constraints tc
           JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.constraint_schema = tc.constraint_schema
          WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = current_schema()`,
      )),
    );
  }
  const reach = new Set(["project"]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const { child, parent } of edges) {
      if (reach.has(parent) && !reach.has(child)) {
        reach.add(child);
        grew = true;
      }
    }
  }
  reach.delete("project");
  return [...reach].sort();
}

/** Every row of every table, each table's rows as sorted JSON text. */
async function snapshot(db: Db): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of await listTables(db)) out[table] = (await db.query<Row>(`SELECT * FROM ${table}`)).map((r) => JSON.stringify(r, Object.keys(r).sort())).sort();
  return out;
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} project delete`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });

    const projectId = async (key: string) => (await db().query<{ id: string }>("SELECT id FROM project WHERE key = ?", [key]))[0]?.id ?? "";

    /**
     * Gives the project a row in every table that holds project rows: users and values (user and project scope),
     * revisions, reads, aliases of a preference and a segment, a replaced_by, a pending revision, a migration run and
     * its undo copy.
     */
    async function fill(h: Harness, cookie: string, project: string, token: string): Promise<void> {
      const v1 = `/api/v1/projects/${project}`;
      expect((await h.call("GET", `${v1}/users/alice/segments/prefs`, { token })).status).toBe(200);
      expect((await h.call("PATCH", `${v1}/users/alice/segments/prefs`, { token, body: { set: { theme: "dark" } } })).status).toBe(200);
      expect((await h.call("PATCH", `${v1}/users/bob/segments/prefs`, { token, body: { set: { theme: "dark" } } })).status).toBe(200);
      const admin = `/api/admin/projects/${project}`;
      if (project === "demo") {
        expect((await h.call("PATCH", `${v1}/segments/site`, { token, body: { set: { motd: "hello" } } })).status).toBe(200);
        expect((await h.call("POST", `${admin}/segments/prefs/preferences/legacy_mode/move`, { cookie, body: { to: "deprecated", replacedBy: { segment: "prefs", key: "theme" } } })).status).toBe(200);
        expect((await h.call("POST", `${admin}/segments/prefs/preferences/font_size/rename`, { cookie, body: { newKey: "size" } })).status).toBe(200);
        expect((await h.call("POST", `${admin}/segments/site/rename`, { cookie, body: { newKey: "shared" } })).status).toBe(200);
      } else {
        expect((await h.call("POST", `${admin}/segments/prefs/rename`, { cookie, body: { newKey: "ui" } })).status).toBe(200);
      }
      const segment = project === "demo" ? "prefs" : "ui";
      expect((await h.call("POST", `${admin}/segments/${segment}/preferences/theme/revision`, { cookie, body: { patch: { description: "Next" } } })).status).toBe(201);
      // No route writes a migration run yet, so the test writes one and its undo copy by hand.
      const [pref] = await db().query<{ id: string }>("SELECT p.id FROM preference p JOIN segment s ON s.id = p.segment_id JOIN project j ON j.id = s.project_id WHERE j.key = ? AND p.key = 'theme'", [project]);
      const [user] = await db().query<{ id: string }>("SELECT u.id FROM app_user u JOIN project j ON j.id = u.project_id WHERE j.key = ? AND u.user_id = 'alice'", [project]);
      const run = uuidv7(T0);
      await db().run(
        "INSERT INTO migration_run (id, preference_id, kind, from_version, to_version, converter_json, plan_hash, state, started_by, started_at) VALUES (?, ?, 'in_place', 1, 2, '{}', 'hash', 'done', 'admin:seed', ?)",
        [run, pref?.id ?? "", T0],
      );
      await db().run("INSERT INTO migration_undo (id, migration_run_id, preference_id, app_user_id, old_value_json, old_version, expires_at) VALUES (?, ?, ?, ?, '\"light\"', 1, ?)", [
        uuidv7(T0),
        run,
        pref?.id ?? "",
        user?.id ?? "",
        T0 + 30 * 24 * HOUR,
      ]);
      // A function result needs a published function and a run. The function tests cover those, so the test writes the row.
      await db().run("INSERT INTO function_result (preference_id, version, kind, source_hash, value_json, fetched_at, expires_at, duration_ms, updated_at) VALUES (?, 1, 'options', 'h', '[]', ?, ?, 5, ?)", [
        pref?.id ?? "",
        T0,
        T0 + HOUR,
        T0,
      ]);
    }

    it("covers every table that reaches a project through a foreign key", async () => {
      // A new table with a chain of foreign keys to project fails here until deleteProject covers it.
      expect(await tablesReachingProject(db())).toEqual([...PROJECT_TABLES.map((t) => t.table), "audit"].sort());
    });

    it("deletes one project and leaves every row of the other project, its tokens and its audit rows as they were", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      await fill(h, cookie, "demo", tokens.TOKEN);
      await fill(h, cookie, "other", tokens.OTHER_TOKEN);
      const demo = await projectId("demo");
      const other = await projectId("other");

      // The ids of demo's rows, found without the code under test.
      const demoIds = new Set<string>([demo]);
      const collect = async (sql: string) => (await db().query<{ id: string }>(sql, [demo])).forEach((r) => demoIds.add(r.id));
      await collect("SELECT id FROM segment WHERE project_id = ?");
      await collect("SELECT p.id FROM preference p JOIN segment s ON s.id = p.segment_id WHERE s.project_id = ?");
      await collect("SELECT id FROM app_user WHERE project_id = ?");
      await collect("SELECT id FROM token WHERE project_id = ?");
      await collect("SELECT m.id FROM migration_run m JOIN preference p ON p.id = m.preference_id JOIN segment s ON s.id = p.segment_id WHERE s.project_id = ?");
      const auditBefore = await db().query<Row>("SELECT * FROM audit ORDER BY id");
      const before = await snapshot(db());

      const preview = await json<{ removes: Counts; keeps: Counts; tokensUsedRecently: number }>(await h.call("GET", `${DEMO}/delete-preview`, { cookie }));
      // Every kind of row is there, so the delete below proves each step.
      for (const [kind, n] of Object.entries(preview.removes)) expect([kind, n > 0]).toEqual([kind, true]);
      expect(preview.removes).toMatchObject({ segments: 2, preferences: 7, versions: 8, users: 2, values: 3, revisions: 3, tokens: 3, aliases: 2, migrationRuns: 1, undoCopies: 1, functionResults: 1 });
      expect(preview.keeps.audit).toBe(auditBefore.filter((r) => r.project_id === demo).length);
      expect(preview.tokensUsedRecently).toBe(1);

      const res = await h.call("DELETE", DEMO, { cookie, body: { confirm: "demo" } });
      expect(res.status).toBe(200);
      const deleted = await json<{ key: string; name: string; removed: Counts; kept: Counts }>(res);
      expect(deleted).toEqual({ key: "demo", name: "Demo", removed: preview.removes, kept: preview.keeps });

      const after = await snapshot(db());
      for (const table of Object.keys(before)) {
        if (table === "audit") continue;
        // No row changed: each row after the delete was there before it.
        const kept = new Set(before[table]);
        expect(after[table]?.filter((r) => !kept.has(r))).toEqual([]);
        // No row that is left names one of demo's ids.
        const stale = (after[table] ?? []).filter((r) => Object.values(JSON.parse(r) as Row).some((v) => typeof v === "string" && demoIds.has(v)));
        expect([table, stale]).toEqual([table, []]);
      }
      const removedRows = Object.fromEntries(Object.keys(before).map((t) => [t, (before[t]?.length ?? 0) - (after[t]?.length ?? 0)]));
      for (const { table, count } of PROJECT_TABLES) expect([table, removedRows[table]]).toEqual([table, deleted.removed[count]]);
      expect(removedRows.project).toBe(1);

      // Audit: other's rows as they were, demo's rows kept with no project, and one project.delete row.
      const auditAfter = await db().query<Row>("SELECT * FROM audit ORDER BY id");
      expect(auditAfter.filter((r) => r.project_id === other)).toEqual(auditBefore.filter((r) => r.project_id === other));
      const byId = new Map(auditAfter.map((r) => [r.id, r]));
      for (const row of auditBefore.filter((r) => r.project_id === demo)) expect(byId.get(row.id)).toEqual({ ...row, project_id: null });
      const added = auditAfter.filter((r) => !auditBefore.some((b) => b.id === r.id));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ project_id: null, actor: "admin:root", action: "project.delete", target_kind: "project", target_id: demo });
      expect(JSON.parse(String(added[0]?.after_json))).toEqual({ key: "demo", name: "Demo", removed: deleted.removed, keptAudit: deleted.kept.audit });

      // The other project still works through its token.
      const read = await h.call("GET", "/api/v1/projects/other/users/alice/segments/ui", { token: tokens.OTHER_TOKEN });
      expect(read.status).toBe(200);
      expect((await json<{ values: Record<string, unknown> }>(read)).values.theme).toBe("dark");
    });

    it("lists the audit rows with no project, the delete among them", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      expect((await h.call("DELETE", DEMO, { token: tokens.ADMIN_TOKEN, body: { confirm: "demo" } })).status).toBe(200);
      const page = await json<{ entries: { action: string; actor: string; after: unknown }[]; next: number | null }>(await h.call("GET", "/api/admin/audit?project=none&limit=200", { cookie }));
      expect(page.entries[0]).toMatchObject({ action: "project.delete", actor: expect.stringMatching(/^token:/) as unknown, after: { key: "demo", name: "Demo" } });
      // Demo's own rows stay, with no project, next to setup.
      expect(page.entries.map((e) => e.action)).toEqual(expect.arrayContaining(["admin.setup", "project.create", "segment.create", "token.create", "token.revoke"]));
      expect(page.entries.some((e) => (e.after as { key?: string } | null)?.key === "other")).toBe(false);
      await expectError(await h.call("GET", "/api/admin/audit"), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/admin/audit", { token: tokens.OTHER_TOKEN }), 403, "project_token_not_allowed");
    });

    it("revokes the project's tokens and frees its key for a new project", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      expect((await h.call("GET", "/api/v1/projects/demo/users/alice/segments/prefs", { token: tokens.TOKEN })).status).toBe(200);
      expect((await h.call("DELETE", DEMO, { cookie, body: { confirm: "demo" } })).status).toBe(200);
      await expectError(await h.call("GET", "/api/v1/projects/demo/users/alice/segments/prefs", { token: tokens.TOKEN }), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.RO_TOKEN }), 401, "unauthorized");
      await expectError(await h.call("GET", DEMO, { cookie }), 404, "project_not_found");
      expect((await json<{ key: string }[]>(await h.call("GET", "/api/admin/projects", { cookie }))).map((p) => p.key)).toEqual(["other"]);

      const made = await h.call("POST", "/api/admin/projects", { cookie, body: { key: "demo", name: "Demo again" } });
      expect(made.status).toBe(201);
      // The new project starts empty: none of the old project's rows or audit rows come back to it.
      const audit = await json<{ entries: { action: string }[] }>(await h.call("GET", `${DEMO}/audit`, { cookie }));
      expect(audit.entries.map((e) => e.action)).toEqual(["project.create"]);
      expect((await json<{ segments: unknown[] }>(await h.call("GET", `${DEMO}/definitions`, { cookie }))).segments).toEqual([]);
      await expectError(await h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN }), 401, "unauthorized");
    });

    it("deletes a retired project, with no need to retire it first", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      const theme = "/api/admin/projects/other/segments/prefs/preferences/theme";
      expect((await h.call("POST", `${theme}/move`, { cookie, body: { to: "deprecated" } })).status).toBe(200);
      expect((await h.call("POST", `${theme}/move`, { cookie, body: { to: "retired" } })).status).toBe(200);
      expect((await h.call("POST", "/api/admin/projects/other/retire", { cookie })).status).toBe(200);
      expect(await json(await h.call("GET", "/api/admin/projects/other/delete-preview", { cookie }))).toMatchObject({ key: "other", state: "retired" });
      expect((await h.call("DELETE", "/api/admin/projects/other", { cookie, body: { confirm: "other" } })).status).toBe(200);
      // demo was active and had public preferences: a delete does not ask for a retire.
      expect((await h.call("DELETE", DEMO, { cookie, body: { confirm: "demo" } })).status).toBe(200);
      expect(await db().query("SELECT id FROM project")).toEqual([]);
    });

    it("counts only live tokens used within the last 24 hours", async () => {
      const h = harness(db());
      // An admin token, because a session ends after 12 hours.
      const recent = async () => (await json<{ tokensUsedRecently: number }>(await h.call("GET", `${DEMO}/delete-preview`, { token: tokens.ADMIN_TOKEN }))).tokensUsedRecently;
      expect(await recent()).toBe(0);
      expect((await h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN })).status).toBe(200);
      expect((await h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.RO_TOKEN })).status).toBe(200);
      expect(await recent()).toBe(2);
      h.clock.t += 23 * HOUR;
      expect(await recent()).toBe(2);
      h.clock.t += 2 * HOUR;
      expect(await recent()).toBe(0);
    });

    it("refuses a delete without a credential, with a project token, cross-origin, with a wrong confirm, and for an unknown project", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      // The admin token's first use sets its last_used_at. The clock stands still, so later uses change nothing.
      expect((await h.call("GET", "/api/admin/me", { token: tokens.ADMIN_TOKEN })).status).toBe(200);
      const before = await snapshot(db());
      const body = { confirm: "demo" };
      for (const [method, path, withBody] of [
        ["GET", `${DEMO}/delete-preview`, {}],
        ["DELETE", DEMO, { body }],
      ] as const) {
        await expectError(await h.call(method, path, withBody), 401, "unauthorized");
        await expectError(await h.call(method, path, { ...withBody, token: tokens.TOKEN }), 403, "project_token_not_allowed");
        await expectError(await h.call(method, path, { ...withBody, token: "pba_unknown" }), 401, "unauthorized");
      }
      await expectError(await h.call("DELETE", DEMO, { cookie, body, origin: "http://evil.test" }), 403, "cross_origin");
      await expectError(await h.call("DELETE", DEMO, { cookie, body, origin: null }), 403, "cross_origin");
      await expectError(await h.call("DELETE", DEMO, { cookie, body, origin: null, headers: { "sec-fetch-site": "cross-site" } }), 403, "cross_origin");

      const wrong = await expectError(await h.call("DELETE", DEMO, { cookie, body: { confirm: "Demo" } }), 409, "confirm_mismatch");
      expect(wrong).toMatchObject({ error: "confirm is not the project key", expected: "the project key" });
      await expectError(await h.call("DELETE", DEMO, { cookie, body: {} }), 409, "confirm_mismatch");
      await expectError(await h.call("DELETE", DEMO, { token: tokens.ADMIN_TOKEN, body: { confirm: "other" } }), 409, "confirm_mismatch");
      await expectError(await h.call("DELETE", DEMO, { cookie, body: { confirm: "demo", force: true } }), 400, "invalid_request");
      // No body at all is not JSON: the route plumbing answers 415 before the handler runs.
      await expectError(await h.call("DELETE", DEMO, { cookie }), 415, "unsupported_media_type");

      await expectError(await h.call("GET", "/api/admin/projects/nope/delete-preview", { cookie }), 404, "project_not_found");
      await expectError(await h.call("DELETE", "/api/admin/projects/nope", { cookie, body: { confirm: "nope" } }), 404, "project_not_found");
      expect(await snapshot(db())).toEqual(before);
    });

    it.skipIf(target.dialect !== "postgres")("waits for a concurrent insert into the project, then deletes that row too", async () => {
      // The app registers a new user while the delete starts: the delete waits for it, then removes it.
      const demo = await projectId("demo");
      let inserted!: () => void;
      const insertedYet = new Promise<void>((resolve) => (inserted = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const app = db().transaction(async (tx) => {
        await tx.run("INSERT INTO app_user (id, project_id, user_id, first_seen_at, last_seen_at) VALUES (?, ?, 'late', ?, ?)", [uuidv7(T0), demo, T0, T0]);
        inserted();
        await gate;
      });
      await insertedYet;
      const deleting = deleteProject(db(), { project: "demo", confirm: "demo" }, { actor: "admin:root", now: () => T0 });
      // Wait on the real condition: a session of this database waits for a lock.
      for (let i = 0; i < 500; i++) {
        const [row] = await db().query<{ n: number }>("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (Number(row?.n) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      release();
      await app;
      expect((await deleting).removed.users).toBe(1);
      expect(await db().query("SELECT id FROM app_user WHERE project_id = ?", [demo])).toEqual([]);
    });
  });
}
