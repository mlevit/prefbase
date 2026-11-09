import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import pg from "pg";
import { toPostgresPlaceholders } from "./placeholders.js";
import { NestedTransactionError, type Db, type OpenOptions, type Param, type Queryable } from "./types.js";

const INT8_OID = 20;

/**
 * Opens a Postgres pool. Statements use `?` placeholders, which this driver rewrites as `$1..$n`.
 * BIGINT columns (times in milliseconds, counts) come back as numbers, not strings.
 */
export function openPostgres(url: string, options: OpenOptions = {}): Db {
  const types = new pg.TypeOverrides();
  types.setTypeParser(INT8_OID, "text", Number);
  const pool = new pg.Pool({ connectionString: url, types });
  pool.on("error", (err) => options.onError?.(err));

  const inTransaction = new AsyncLocalStorage<true>();
  function guard(): void {
    if (inTransaction.getStore()) throw new NestedTransactionError();
  }

  function on(client: pg.Pool | pg.PoolClient): Queryable {
    return {
      dialect: "postgres",
      async query<T>(sql: string, params: readonly Param[] = []) {
        const result = await client.query(toPostgresPlaceholders(sql), [...params]);
        return result.rows as T[];
      },
      async run(sql, params = []) {
        const result = await client.query(toPostgresPlaceholders(sql), [...params]);
        return { changes: result.rowCount ?? 0 };
      },
      async exec(sql) {
        // No parameters: the simple query protocol runs every statement in the script.
        await client.query(sql);
      },
    };
  }

  const direct = on(pool);

  return {
    dialect: "postgres",
    async query<T>(sql: string, params?: readonly Param[]) {
      guard();
      return direct.query<T>(sql, params);
    },
    async run(sql, params) {
      guard();
      return direct.run(sql, params);
    },
    async exec(sql) {
      guard();
      return direct.exec(sql);
    },
    async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      guard();
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query("BEGIN");
        const result = await inTransaction.run(true, () => fn(on(client)));
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {
          broken = true;
        });
        throw err;
      } finally {
        client.release(broken);
      }
    },
    async withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
      guard();
      // A session lock belongs to one connection, so lock and unlock run on the same client.
      const key = lockKey(name);
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query("SELECT pg_advisory_lock($1::bigint)", [key]);
        try {
          return await fn();
        } finally {
          await client.query("SELECT pg_advisory_unlock($1::bigint)", [key]).catch(() => {
            broken = true;
          });
        }
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

/** A signed 64-bit advisory lock key from the first 8 bytes of the name's SHA-256, as a decimal string. */
function lockKey(name: string): string {
  return createHash("sha256").update(name).digest().readBigInt64BE(0).toString();
}
