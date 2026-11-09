import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, MigrationError, uuidv7 } from "../src/db/index.js";
import { freshDb, listTables, TARGETS } from "./helpers.js";

const TABLES = [
  "admin_session",
  "admin_user",
  "alias",
  "app_user",
  "audit",
  "function_result",
  "migration_run",
  "migration_undo",
  "preference",
  "preference_read",
  "preference_version",
  "project",
  "schema_migration",
  "segment",
  "segment_revision",
  "token",
  "value",
];
const SHIPPED = ["0001_initial.sql", "0002_admin.sql", "0003_functions.sql", "0004_migrations.sql", "0005_token_functions.sql"];

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "prefbase-migrations-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes migration files into the test's own folder. */
async function files(entries: Record<string, string>): Promise<string> {
  for (const [name, sql] of Object.entries(entries)) await writeFile(join(dir, name), sql);
  return dir;
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} migrations`, () => {
    const db = freshDb(target);

    it("creates the whole data model from 0001 to 0005", async () => {
      const { applied } = await migrate(db());
      expect(applied.map((m) => m.file)).toEqual(SHIPPED);
      expect(await listTables(db())).toEqual(TABLES);
      expect(await db().query("SELECT id, name, checksum FROM schema_migration ORDER BY id")).toEqual([
        { id: 1, name: "initial", checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown },
        { id: 2, name: "admin", checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown },
        { id: 3, name: "functions", checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown },
        { id: 4, name: "migrations", checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown },
        { id: 5, name: "token_functions", checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown },
      ]);
    });

    it("applies nothing on a second run", async () => {
      await migrate(db());
      expect((await migrate(db())).applied).toEqual([]);
      expect(await db().query("SELECT id FROM schema_migration ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    });

    it("applies each migration once when two runs race", async () => {
      const [a, b] = await Promise.all([migrate(db()), migrate(db())]);
      expect([...a.applied, ...b.applied].map((m) => m.file).sort()).toEqual(SHIPPED);
      expect(await db().query("SELECT id FROM schema_migration ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    });

    it("gives an admin token made before 0005 no functions scope", async () => {
      const shipped = new URL("../migrations/", import.meta.url);
      const before = SHIPPED.slice(0, 4);
      const d = await files(Object.fromEntries(await Promise.all(before.map(async (f) => [f, await readFile(new URL(f, shipped), "utf8")] as const))));
      await migrate(db(), { dir: d });
      await db().run("INSERT INTO token (id, kind, scope, name, hash, created_by, created_at) VALUES ('t', 'admin', 'rw', 'cli', 'h', 'test', 1)");
      expect((await migrate(db())).applied.map((m) => m.file)).toEqual(["0005_token_functions.sql"]);
      expect(await db().query("SELECT id, functions FROM token")).toEqual([{ id: "t", functions: 0 }]);
      await expect(db().run("UPDATE token SET functions = 2 WHERE id = 't'")).rejects.toThrow();
    });

    it("adds 0003 to a database that has 0001 and 0002, and keeps one result per function and version", async () => {
      // A database made before 0003: copy the two shipped files into the test's folder and apply them alone.
      const shipped = new URL("../migrations/", import.meta.url);
      const d = await files({
        "0001_initial.sql": await readFile(new URL("0001_initial.sql", shipped), "utf8"),
        "0002_admin.sql": await readFile(new URL("0002_admin.sql", shipped), "utf8"),
      });
      await migrate(db(), { dir: d });
      expect((await migrate(db())).applied.map((m) => m.file)).toEqual(["0003_functions.sql", "0004_migrations.sql", "0005_token_functions.sql"]);
      const t = 1_762_400_000_000;
      await db().run("INSERT INTO project (id, key, name, created_at, updated_at) VALUES ('p', 'p', 'P', ?, ?)", [t, t]);
      await db().run("INSERT INTO segment (id, project_id, key, scope, created_at, updated_at) VALUES ('s', 'p', 's', 'user', ?, ?)", [t, t]);
      await db().run("INSERT INTO preference (id, segment_id, key, created_at, updated_at) VALUES ('f', 's', 'f', ?, ?)", [t, t]);
      await db().run("INSERT INTO preference_version (preference_id, version, type, functions_json, created_by, created_at) VALUES ('f', 1, 'string', '{}', 'test', ?)", [t]);
      const row = "INSERT INTO function_result (preference_id, version, kind, source_hash, expires_at, duration_ms, updated_at) VALUES ('f', 1, ?, 'h', ?, 5, ?)";
      await db().run(row, ["options", t, t]);
      await expect(db().run(row, ["options", t, t])).rejects.toThrow();
      await expect(db().run(row, ["other", t, t])).rejects.toThrow();
      expect(await db().query("SELECT kind, error_count, value_json FROM function_result")).toEqual([{ kind: "options", error_count: 0, value_json: null }]);
    });

    it("keeps admin user names in lower case, and cascades a user's sessions", async () => {
      await migrate(db());
      await expect(
        db().run("INSERT INTO admin_user (id, username, password_hash, created_at) VALUES ('u1', 'Alice', 'x', 1)"),
      ).rejects.toThrow();
      await db().run("INSERT INTO admin_user (id, username, password_hash, created_at) VALUES ('u1', 'alice', 'x', 1)");
      await db().run("INSERT INTO admin_session (id, admin_user_id, created_at, expires_at, last_seen_at) VALUES ('s1', 'u1', 1, 2, 1)");
      await db().run("DELETE FROM admin_user WHERE id = 'u1'");
      expect(await db().query("SELECT id FROM admin_session")).toEqual([]);
    });

    it("refuses to run when an applied migration changed", async () => {
      const d = await files({ "0001_one.sql": "CREATE TABLE one (id INTEGER)" });
      await migrate(db(), { dir: d });
      await writeFile(join(d, "0001_one.sql"), "CREATE TABLE one (id INTEGER, extra TEXT)");
      await expect(migrate(db(), { dir: d })).rejects.toThrow(/0001_one\.sql changed after it was applied/);
    });

    it("refuses a database that has a migration this build lacks", async () => {
      const d = await files({ "0001_one.sql": "CREATE TABLE one (id INTEGER)", "0002_two.sql": "CREATE TABLE two (id INTEGER)" });
      await migrate(db(), { dir: d });
      await rm(join(d, "0002_two.sql"));
      await expect(migrate(db(), { dir: d })).rejects.toThrow(/has migration 0002_two, which this build does not have/);
    });

    it("refuses a new migration numbered below an applied one", async () => {
      const d = await files({ "0002_two.sql": "CREATE TABLE two (id INTEGER)" });
      await migrate(db(), { dir: d });
      await writeFile(join(d, "0001_one.sql"), "CREATE TABLE one (id INTEGER)");
      await expect(migrate(db(), { dir: d })).rejects.toBeInstanceOf(MigrationError);
      expect(await listTables(db())).not.toContain("one");
    });

    it("runs the dialect's override file instead of the shared one", async () => {
      const d = await files({
        "0001_pick.sql": "CREATE TABLE from_shared (id INTEGER)",
        "0001_pick.sqlite.sql": "CREATE TABLE from_sqlite (id INTEGER)",
        "0001_pick.postgres.sql": "CREATE TABLE from_postgres (id INTEGER)",
        "0002_plain.sql": "CREATE TABLE plain (id INTEGER)",
      });
      const { applied } = await migrate(db(), { dir: d });
      expect(applied.map((m) => m.file)).toEqual([`0001_pick.${target.dialect}.sql`, "0002_plain.sql"]);
      expect(await listTables(db())).toEqual([`from_${target.dialect}`, "plain", "schema_migration"]);
      // The recorded checksum is the override's, so a second run passes.
      expect((await migrate(db(), { dir: d })).applied).toEqual([]);
    });

    it("rolls back a failed migration and keeps the ones before it", async () => {
      const d = await files({
        "0001_good.sql": "CREATE TABLE good (id INTEGER)",
        "0002_bad.sql": "CREATE TABLE half (id INTEGER);\nTHIS IS NOT SQL;",
      });
      await expect(migrate(db(), { dir: d })).rejects.toThrow();
      expect(await listTables(db())).toEqual(["good", "schema_migration"]);
      expect(await db().query("SELECT id FROM schema_migration")).toEqual([{ id: 1 }]);
    });

    it("rejects badly named files and an id with two names", async () => {
      await expect(migrate(db(), { dir: await files({ "1_short.sql": "SELECT 1" }) })).rejects.toThrow(/NNNN_name\.sql/);
      await rm(join(dir, "1_short.sql"));
      await files({ "0001_a.sql": "SELECT 1", "0001_b.sql": "SELECT 1" });
      await expect(migrate(db(), { dir })).rejects.toThrow(/two names/);
    });

    it("enforces keys and checks, and upserts values with and without a user", async () => {
      await migrate(db());
      const t = Date.now();
      const [project, segment, user, pref] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
      await db().transaction(async (tx) => {
        await tx.run("INSERT INTO project (id, key, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [project, "ink", "Ink", t, t]);
        await tx.run("INSERT INTO segment (id, project_id, key, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [
          segment,
          project,
          "display",
          "user",
          t,
          t,
        ]);
        await tx.run("INSERT INTO preference (id, segment_id, key, state, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
          pref,
          segment,
          "theme",
          "public",
          1,
          t,
          t,
        ]);
        await tx.run(
          "INSERT INTO preference_version (preference_id, version, type, default_json, constraints_json, created_by, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [pref, 1, "string", '"light"', '{"enum":["light","dark"]}', "admin", t, t],
        );
        await tx.run("INSERT INTO app_user (id, project_id, user_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)", [user, project, "u-1", t, t]);
      });

      const forUser =
        "INSERT INTO value (id, preference_id, app_user_id, value_json, checked_version, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (app_user_id, preference_id) WHERE app_user_id IS NOT NULL DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at";
      await db().run(forUser, [uuidv7(), pref, user, '"dark"', 1, t]);
      await db().run(forUser, [uuidv7(), pref, user, '"light"', 1, t + 1]);

      const forProject =
        "INSERT INTO value (id, preference_id, app_user_id, value_json, checked_version, updated_at) VALUES (?, ?, NULL, ?, ?, ?) " +
        "ON CONFLICT (preference_id) WHERE app_user_id IS NULL DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at";
      await db().run(forProject, [uuidv7(), pref, '"dark"', 1, t]);
      await db().run(forProject, [uuidv7(), pref, '"dark"', 1, t + 2]);

      expect(
        await db().query("SELECT app_user_id, value_json, updated_at FROM value ORDER BY updated_at"),
      ).toEqual([
        { app_user_id: user, value_json: '"light"', updated_at: t + 1 },
        { app_user_id: null, value_json: '"dark"', updated_at: t + 2 },
      ]);

      // A foreign key, a CHECK and the token kind rule each refuse a bad row.
      await expect(
        db().run("INSERT INTO value (id, preference_id, value_json, checked_version, updated_at) VALUES (?, ?, ?, ?, ?)", [uuidv7(), "missing", "1", 1, t]),
      ).rejects.toThrow();
      await expect(db().run("UPDATE preference SET state = ? WHERE id = ?", ["gone", pref])).rejects.toThrow();
      await expect(
        db().run("INSERT INTO token (id, kind, scope, name, hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
          uuidv7(),
          "project",
          "rw",
          "no-project",
          "h1",
          "admin",
          t,
        ]),
      ).rejects.toThrow();
    });
  });
}
