import { openPostgres } from "./postgres.js";
import { openSqlite } from "./sqlite.js";
import type { DatabaseConfig, Db, OpenOptions } from "./types.js";

export { uuidv7 } from "./ids.js";
export { migrate, MigrationError } from "./migrate.js";
export type { DatabaseConfig, Db, Dialect, OpenOptions, Param, Queryable, RunResult } from "./types.js";
export { NestedTransactionError } from "./types.js";

export function openDb(config: DatabaseConfig, options: OpenOptions = {}): Db {
  return config.dialect === "sqlite" ? openSqlite(config.path) : openPostgres(config.url, options);
}
