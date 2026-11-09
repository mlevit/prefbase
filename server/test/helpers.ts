import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach } from "vitest";
import { openDb } from "../src/db/index.js";
import type { Db, Dialect } from "../src/db/types.js";

/** Set by scripts/with-postgres.sh. Without it, the Postgres half of each suite is skipped. */
export const POSTGRES_URL = process.env.PREFBASE_TEST_POSTGRES_URL ?? "";

// CI sets PREFBASE_TEST_REQUIRE_POSTGRES=1, so a run that would skip Postgres fails instead.
if (process.env.PREFBASE_TEST_REQUIRE_POSTGRES === "1" && POSTGRES_URL === "") {
  throw new Error(
    "PREFBASE_TEST_REQUIRE_POSTGRES=1, but PREFBASE_TEST_POSTGRES_URL is not set, so the Postgres tests would be skipped. " +
      "Run the tests through scripts/with-postgres.sh.",
  );
}
if (POSTGRES_URL === "") {
  console.warn("Postgres tests skipped: PREFBASE_TEST_POSTGRES_URL is not set. scripts/with-postgres.sh sets it.");
}

export interface Target {
  dialect: Dialect;
  /** False when the target is not available here: the suite is then skipped. */
  available: boolean;
  /** An empty database: a new SQLite file, or a new Postgres database. */
  open(): Promise<Fresh>;
}

export interface Fresh {
  db: Db;
  cleanup(): Promise<void>;
}

const sqlite: Target = {
  dialect: "sqlite",
  available: true,
  async open() {
    const dir = await mkdtemp(join(tmpdir(), "prefbase-test-"));
    const db = openDb({ dialect: "sqlite", path: join(dir, "test.db") });
    return {
      db,
      async cleanup() {
        await db.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  },
};

const postgres: Target = {
  dialect: "postgres",
  available: POSTGRES_URL !== "",
  async open() {
    const name = `prefbase_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: POSTGRES_URL });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
    } finally {
      await admin.end();
    }
    const url = new URL(POSTGRES_URL);
    url.pathname = `/${name}`;
    const db = openDb({ dialect: "postgres", url: url.toString() });
    return {
      db,
      async cleanup() {
        await db.close();
        const drop = new pg.Client({ connectionString: POSTGRES_URL });
        await drop.connect();
        try {
          await drop.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        } finally {
          await drop.end();
        }
      },
    };
  },
};

export const TARGETS: Target[] = [sqlite, postgres];

/** Gives each test in the calling suite its own empty database, and removes it after the test. */
export function freshDb(target: Target): () => Db {
  let fresh: Fresh | undefined;
  beforeEach(async () => {
    fresh = await target.open();
  });
  afterEach(async () => {
    await fresh?.cleanup();
    fresh = undefined;
  });
  return () => {
    if (!fresh) throw new Error("no database: call the getter inside a test");
    return fresh.db;
  };
}

/** The tables in the database, sorted. */
export async function listTables(db: Db): Promise<string[]> {
  const sql =
    db.dialect === "sqlite"
      ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      : "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()";
  const rows = await db.query<{ name: string }>(sql);
  return rows.map((r) => r.name).sort();
}
