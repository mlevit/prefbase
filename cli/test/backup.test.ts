import { copyFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDatabase, pgDumpCall } from "../src/commands/backup.js";
import { cli, expectFailure, json, printed, scratch, startServer, type Scratch } from "./harness.js";

describe("backup", () => {
  let s: Scratch;
  beforeAll(async () => {
    s = await scratch();
    expect((await cli(s, ["projects", "create", "kept", "--name", "Kept project"])).code).toBe(0);
  });
  afterAll(async () => {
    await s.stop();
    for (const text of printed) expect(text).not.toContain(s.token);
  });

  it("snapshots the SQLite database while the server runs, and the snapshot restores", async () => {
    const out = join(s.dir, "snap.db");
    const r = await cli(s, ["backup", "--out", out, "--json"], { env: { PREFBASE_DATABASE_URL: `sqlite:${s.dbPath ?? ""}`, PREFBASE_URL: undefined, PREFBASE_ADMIN_TOKEN: undefined } });
    expect(r.code, r.stdout).toBe(0);
    expect(json(r)).toMatchObject({ dialect: "sqlite", out, bytes: expect.any(Number) as number });

    // A write after the snapshot is not in it.
    expect((await cli(s, ["projects", "create", "later"])).code).toBe(0);

    // The restore: a server on a copy of the snapshot serves the project.
    const restored = join(s.dir, "restored.db");
    await copyFile(out, restored);
    const second = await startServer({ sqlitePath: restored });
    try {
      const list = await cli({ url: second.url, token: s.token }, ["projects", "list", "--json"]);
      expect(list.code).toBe(0);
      expect(json<{ key: string; name: string }[]>(list).map((p) => `${p.key}:${p.name}`)).toEqual(["kept:Kept project"]);
    } finally {
      await second.stop();
    }
  });

  it("takes a plain path, refuses to overwrite, and fails on a missing database", async () => {
    const out = join(s.dir, "exists.db");
    await writeFile(out, "");
    expectFailure(await cli(s, ["backup", "--database", s.dbPath ?? "", "--out", out, "--json"]), 5, "already_exists");
    expectFailure(await cli(s, ["backup", "--database", join(s.dir, "missing.db"), "--out", join(s.dir, "m.db"), "--json"]), 4, "database_not_found");
    expect(existsSync(join(s.dir, "m.db"))).toBe(false);
    expectFailure(await cli(s, ["backup", "--json"], { env: { PREFBASE_DATABASE_URL: undefined } }), 2, "usage");
    expectFailure(await cli(s, ["backup", "--database", "mysql://x/y", "--json"]), 2, "usage");

    const dry = await cli(s, ["backup", "--database", s.dbPath ?? "", "--out", join(s.dir, "dry.db"), "--dry-run", "--json"]);
    expect(json(dry)).toEqual({ dryRun: true, dialect: "sqlite", out: join(s.dir, "dry.db") });
    expect(existsSync(join(s.dir, "dry.db"))).toBe(false);
    // It needs no server: the help names no --url.
    expect((await cli(s, ["backup", "--help"])).stdout).not.toContain("--url");
  });

  it("gives pg_dump the password in PGPASSWORD, never in its arguments", () => {
    const call = pgDumpCall("postgres://prefbase:s3cr%3Ft@db.internal:5432/prefbase?sslmode=require", "out.dump", { PATH: "/usr/bin" });
    expect(call.command).toBe("pg_dump");
    expect(call.args).toEqual(["--format=custom", "--file=out.dump", "--dbname=postgres://prefbase@db.internal:5432/prefbase?sslmode=require"]);
    expect(call.args.join(" ")).not.toContain("s3cr");
    expect(call.env).toEqual({ PATH: "/usr/bin", PGPASSWORD: "s3cr?t" });
    expect(parseDatabase("postgresql://u@h/d")).toEqual({ dialect: "postgres", url: "postgresql://u@h/d" });
    expect(parseDatabase("sqlite:/data/prefbase.db")).toEqual({ dialect: "sqlite", path: "/data/prefbase.db" });
  });

  it("refuses a Postgres password on the command line", async () => {
    const r = expectFailure(await cli(s, ["backup", "--database", "postgres://u:hunter2@127.0.0.1:1/d", "--json"]), 2, "usage");
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });
});
