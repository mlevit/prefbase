export type Dialect = "sqlite" | "postgres";

/** A value bound to a `?` placeholder. Store booleans as 0 or 1, times as integer milliseconds and JSON as text. */
export type Param = string | number | null;

export interface RunResult {
  /** The number of rows the statement inserted, updated or deleted. */
  changes: number;
}

/** The statements a transaction handle can run. */
export interface Queryable {
  readonly dialect: Dialect;
  /** Runs one statement with `?` placeholders and returns its rows. */
  query<T = Record<string, unknown>>(sql: string, params?: readonly Param[]): Promise<T[]>;
  /** Runs one statement with `?` placeholders and returns the number of rows it changed. */
  run(sql: string, params?: readonly Param[]): Promise<RunResult>;
  /** Runs a script of one or more statements with no parameters, such as a migration file. */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /**
   * Runs `fn` in one transaction: it commits when `fn` resolves and rolls back when `fn` throws.
   * Inside `fn`, use the `tx` handle only. A call on the outer `Db` inside `fn` throws.
   */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /**
   * Holds a lock named `name` across processes while `fn` runs.
   * Postgres takes a session advisory lock on one connection. SQLite runs `fn` as is:
   * a SQLite write transaction already excludes every other writer.
   */
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type DatabaseConfig = { dialect: "sqlite"; path: string } | { dialect: "postgres"; url: string };

export interface OpenOptions {
  /** Called when an idle Postgres connection fails. Log the message only: it can name the host. */
  onError?: (err: Error) => void;
}

export class NestedTransactionError extends Error {
  constructor() {
    super("the outer Db was called inside a transaction: use the tx handle that transaction() passes to the callback");
    this.name = "NestedTransactionError";
  }
}
