import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db, Dialect } from "./types.js";

/** The migrations folder of this package: `migrations/`, two levels above `src/db/` and `dist/db/`. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));

/** `0001_name.sql` is shared. `0001_name.sqlite.sql` or `0001_name.postgres.sql` replaces it for one dialect. */
const FILE = /^(\d{4})_([a-z0-9_]+?)(?:\.(sqlite|postgres))?\.sql$/;

const LOCK = "prefbase.schema_migration";

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS schema_migration (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL,
  applied_at BIGINT NOT NULL
)`;

export interface Migration {
  id: number;
  name: string;
  /** The file this dialect runs. */
  file: string;
  sql: string;
  /** The SHA-256 of the file, in hex. */
  checksum: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

/** Reads the migrations that `dialect` runs, in order. */
export async function loadMigrations(dir: string, dialect: Dialect): Promise<Migration[]> {
  const groups = new Map<number, { name: string; shared?: string; sqlite?: string; postgres?: string }>();
  for (const file of (await readdir(dir)).sort()) {
    if (!file.endsWith(".sql")) continue;
    const m = FILE.exec(file);
    if (!m) throw new MigrationError(`${file}: a migration file is named NNNN_name.sql, NNNN_name.sqlite.sql or NNNN_name.postgres.sql`);
    const [, num = "", name = "", variant] = m;
    const id = Number(num);
    const group = groups.get(id) ?? { name };
    if (group.name !== name) throw new MigrationError(`migration ${num} has two names: ${group.name} and ${name}`);
    const slot = variant === "sqlite" || variant === "postgres" ? variant : "shared";
    if (group[slot]) throw new MigrationError(`migration ${num} has two ${slot} files`);
    group[slot] = file;
    groups.set(id, group);
  }

  const migrations: Migration[] = [];
  for (const [id, group] of [...groups].sort(([a], [b]) => a - b)) {
    const file = group[dialect] ?? group.shared;
    if (!file) throw new MigrationError(`migration ${pad(id)}_${group.name} has no file for ${dialect}`);
    const bytes = await readFile(join(dir, file));
    migrations.push({
      id,
      name: group.name,
      file,
      sql: bytes.toString("utf8"),
      checksum: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return migrations;
}

export interface MigrateOptions {
  dir?: string;
  now?: () => number;
}

/**
 * Brings the schema up to date. Each pending migration runs in its own transaction.
 * It refuses to run when an applied migration changed on disk, is missing on disk, or is newer than a pending one.
 * Running it again applies nothing.
 */
export async function migrate(db: Db, options: MigrateOptions = {}): Promise<{ applied: Migration[] }> {
  const migrations = await loadMigrations(options.dir ?? MIGRATIONS_DIR, db.dialect);
  const now = options.now ?? Date.now;

  return db.withLock(LOCK, async () => {
    await db.exec(CREATE_TABLE);
    const rows = await db.query<{ id: number; name: string; checksum: string }>(
      "SELECT id, name, checksum FROM schema_migration ORDER BY id",
    );
    const byId = new Map(migrations.map((m) => [m.id, m]));
    for (const row of rows) {
      const m = byId.get(row.id);
      if (!m) {
        throw new MigrationError(
          `the database has migration ${pad(row.id)}_${row.name}, which this build does not have: run a newer build`,
        );
      }
      if (m.checksum !== row.checksum) {
        throw new MigrationError(
          `${m.file} changed after it was applied (sha256 ${row.checksum.slice(0, 12)} applied, ${m.checksum.slice(0, 12)} on disk): ` +
            "put the change in a new migration and restore the applied file",
        );
      }
    }

    const newest = rows.at(-1)?.id ?? 0;
    const done = new Set(rows.map((r) => r.id));
    const pending = migrations.filter((m) => !done.has(m.id));
    const early = pending.find((m) => m.id < newest);
    if (early) {
      throw new MigrationError(`${early.file} is new, but the newer migration ${pad(newest)} is already applied: renumber it after ${pad(newest)}`);
    }

    const applied: Migration[] = [];
    for (const m of pending) {
      const ran = await db.transaction(async (tx) => {
        // Another process may have applied it since the read above (SQLite has no advisory lock).
        const again = await tx.query("SELECT id FROM schema_migration WHERE id = ?", [m.id]);
        if (again.length > 0) return false;
        await tx.exec(m.sql);
        await tx.run("INSERT INTO schema_migration (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)", [
          m.id,
          m.name,
          m.checksum,
          now(),
        ]);
        return true;
      });
      if (ran) applied.push(m);
    }
    return { applied };
  });
}

function pad(id: number): string {
  return String(id).padStart(4, "0");
}
