import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { str, type Command, type Context } from "../command.js";
import { CliError, EXIT, usage } from "../errors.js";

export type Database = { dialect: "sqlite"; path: string } | { dialect: "postgres"; url: string };

/** `sqlite:<path>`, a plain path, or `postgres://...`: the forms of the server's PREFBASE_DATABASE_URL, plus a plain path. */
export function parseDatabase(text: string): Database {
  if (text.startsWith("sqlite:")) {
    const path = text.slice("sqlite:".length);
    if (path !== "") return { dialect: "sqlite", path };
  } else if (/^postgres(ql)?:\/\//.test(text)) {
    if (URL.canParse(text)) return { dialect: "postgres", url: text };
  } else if (text !== "" && !text.includes("://")) {
    return { dialect: "sqlite", path: text };
  }
  throw usage("the database is not sqlite:<path>, a file path or postgres://...", "give the server's PREFBASE_DATABASE_URL");
}

/**
 * The pg_dump call for a Postgres URL. The password goes in PGPASSWORD, never in the arguments, because the
 * arguments show in `ps`. The custom format restores with pg_restore.
 */
export function pgDumpCall(url: string, out: string, env: Record<string, string | undefined>): { command: string; args: string[]; env: Record<string, string | undefined>; password: string } {
  const u = new URL(url);
  const password = decodeURIComponent(u.password);
  u.password = "";
  return {
    command: "pg_dump",
    args: ["--format=custom", `--file=${out}`, `--dbname=${u.toString()}`],
    env: { ...env, ...(password !== "" ? { PGPASSWORD: password } : {}) },
    password,
  };
}

/** The default file name: prefbase-backup-<UTC time>.db, or .dump for Postgres. */
function defaultOut(db: Database, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `prefbase-backup-${stamp}.${db.dialect === "sqlite" ? "db" : "dump"}`;
}

async function sqliteSnapshot(path: string, out: string): Promise<void> {
  // Loaded here, so the other commands work without the native module.
  const { default: Sqlite } = await import("better-sqlite3");
  let db: InstanceType<typeof Sqlite>;
  try {
    // fileMustExist: a mistyped path must fail, not make an empty database and back that up.
    db = new Sqlite(path, { readonly: true, fileMustExist: true });
  } catch (err) {
    throw new CliError(EXIT.notFound, { error: `cannot open the database ${path}: ${(err as Error).message}`, code: "database_not_found", hint: "run backup on the host that holds the database, with the path the server uses" });
  }
  try {
    db.pragma("busy_timeout = 5000");
    // A consistent copy, also while the server writes. Copying a live WAL file can catch it half-written.
    db.prepare("VACUUM INTO ?").run(out);
  } catch (err) {
    throw new CliError(EXIT.error, { error: `the snapshot failed: ${(err as Error).message}`, code: "backup_failed", hint: "check the free disk space and that the folder of --out is writable" });
  } finally {
    db.close();
  }
  const snap = new Sqlite(out, { readonly: true, fileMustExist: true });
  try {
    const check: unknown = snap.pragma("quick_check", { simple: true });
    if (check !== "ok") throw new CliError(EXIT.error, { error: `the snapshot failed its check: ${String(check)}`, code: "backup_failed", hint: "run backup again. Keep the old backup until a new one passes" });
  } finally {
    snap.close();
  }
}

async function pgDump(c: Context, url: string, out: string): Promise<void> {
  const call = pgDumpCall(url, out, c.io.env);
  c.out.secret(call.password);
  const stderr = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
    const child = spawn(call.command, call.args, { env: call.env, stdio: ["ignore", "ignore", "pipe"] });
    let text = "";
    child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, text }));
  }).catch((err: unknown) => {
    if ((err as { code?: unknown }).code === "ENOENT") {
      throw new CliError(EXIT.error, { error: "pg_dump is not installed on this host", code: "pg_dump_missing", hint: "install the PostgreSQL client tools, at the server's major version or newer" });
    }
    throw err;
  });
  if (stderr.code !== 0) {
    throw new CliError(EXIT.error, { error: `pg_dump failed with exit ${String(stderr.code)}: ${stderr.text.trim()}`, code: "backup_failed", hint: "check the database URL, the network and that pg_dump is at the server's major version or newer" });
  }
}

export const backupCommand: Command = {
  name: "backup",
  summary: "Back up the database. Run it on the host that holds the database.",
  usage: "backup [--database <url>] [--out <file>] [--dry-run]",
  help: [
    "Back up the Prefbase database to a file. The server has no backup route, so this command reads the database itself. Run it on the host that holds the database. For SQLite in a container, give the path of the mounted database file on the host. It needs no URL and no token.",
    "SQLite: it writes a consistent snapshot with VACUUM INTO, also while the server runs, and checks the copy. Restore: stop the server, put the snapshot at the database path, delete the old -wal and -shm files, and start the server.",
    "Postgres: it runs pg_dump in its custom format. The password goes to pg_dump in PGPASSWORD, never in the arguments. Restore: stop the server, run pg_restore --clean --if-exists --dbname=<database> <file>, and start the server.",
  ],
  flags: {
    database: {
      type: "string",
      value: "<url>",
      help: "sqlite:<path>, a file path, or postgres://... Default: PREFBASE_DATABASE_URL. A Postgres password goes in PREFBASE_DATABASE_URL, not here.",
    },
    out: { type: "string", value: "<file>", help: "The backup file. Default: prefbase-backup-<UTC time>.db (.dump for Postgres) here. It must not exist." },
  },
  write: true,
  local: true,
  async run(c) {
    const fromFlag = str(c, "database");
    const text = fromFlag ?? c.io.env.PREFBASE_DATABASE_URL;
    if (text === undefined || text === "") throw usage("no database given", "give --database sqlite:<path>, or set PREFBASE_DATABASE_URL as the server has it");
    const db = parseDatabase(text);
    if (db.dialect === "postgres" && fromFlag !== undefined && new URL(db.url).password !== "") {
      throw usage("a password on the command line shows in ps", "put the Postgres URL in PREFBASE_DATABASE_URL instead of --database");
    }
    const out = str(c, "out") ?? defaultOut(db, new Date());
    if (existsSync(out)) throw new CliError(EXIT.exists, { error: `${out} exists`, code: "already_exists", hint: "give another --out, or move the old file away" });
    if (c.dryRun) {
      c.out.result({ dryRun: true, dialect: db.dialect, out }, () => `Dry run: would back up the ${db.dialect} database to ${out}. Nothing was written.`);
      return;
    }
    if (db.dialect === "sqlite") await sqliteSnapshot(db.path, out);
    else await pgDump(c, db.url, out);
    const bytes = statSync(out).size;
    c.out.result({ dialect: db.dialect, out, bytes }, () => `Backed up the ${db.dialect} database to ${out} (${bytes} bytes).`);
  },
};
