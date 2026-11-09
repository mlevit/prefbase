import { AsyncLocalStorage } from "node:async_hooks";
import Database from "better-sqlite3";
import { NestedTransactionError, type Db, type Param, type Queryable, type RunResult } from "./types.js";

/**
 * Opens a SQLite database with WAL, a busy timeout, foreign keys and synchronous=NORMAL.
 *
 * better-sqlite3 is synchronous and holds one connection. Every call goes through one queue, so a
 * transaction that awaits between its statements never interleaves with another call.
 */
export function openSqlite(path: string): Db {
  const conn = new Database(path);
  conn.pragma("busy_timeout = 5000");
  conn.pragma("journal_mode = WAL");
  conn.pragma("foreign_keys = ON");
  conn.pragma("synchronous = NORMAL");

  const inTransaction = new AsyncLocalStorage<true>();
  let tail: Promise<unknown> = Promise.resolve();

  /** Runs `fn` after every call queued before it has settled. */
  function queued<T>(fn: () => Promise<T> | T): Promise<T> {
    if (inTransaction.getStore()) return Promise.reject(new NestedTransactionError());
    const result = tail.then(fn);
    tail = result.catch(() => undefined);
    return result;
  }

  function query<T>(sql: string, params: readonly Param[] = []): T[] {
    const stmt = conn.prepare(sql);
    if (!stmt.reader) {
      stmt.run(...params);
      return [];
    }
    return stmt.all(...params) as T[];
  }

  function run(sql: string, params: readonly Param[] = []): RunResult {
    return { changes: conn.prepare(sql).run(...params).changes };
  }

  const tx: Queryable = {
    dialect: "sqlite",
    query: <T>(sql: string, params?: readonly Param[]) => Promise.resolve().then(() => query<T>(sql, params)),
    run: (sql, params) => Promise.resolve().then(() => run(sql, params)),
    exec: (sql) => Promise.resolve().then(() => void conn.exec(sql)),
  };

  return {
    dialect: "sqlite",
    query: <T>(sql: string, params?: readonly Param[]) => queued(() => query<T>(sql, params)),
    run: (sql, params) => queued(() => run(sql, params)),
    exec: (sql) => queued(() => void conn.exec(sql)),
    transaction: <T>(fn: (tx: Queryable) => Promise<T>) =>
      queued(async () => {
        // IMMEDIATE takes the write lock at BEGIN, so a read-then-write transaction never fails to upgrade.
        conn.exec("BEGIN IMMEDIATE");
        try {
          const result = await inTransaction.run(true, () => fn(tx));
          conn.exec("COMMIT");
          return result;
        } catch (err) {
          if (conn.inTransaction) conn.exec("ROLLBACK");
          throw err;
        }
      }),
    withLock: <T>(_name: string, fn: () => Promise<T>) => fn(),
    close: () => queued(() => void conn.close()),
  };
}
