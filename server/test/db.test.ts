import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { NestedTransactionError } from "../src/db/index.js";
import { freshDb, TARGETS } from "./helpers.js";

const KV = "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT, n BIGINT)";
const T = 1_762_400_000_000; // a time in milliseconds, past 2^31

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} driver`, () => {
    const db = freshDb(target);

    it("runs a script of several statements", async () => {
      await db().exec(`${KV}; INSERT INTO kv (k, v, n) VALUES ('a', 'x', 1)`);
      expect(await db().query("SELECT k FROM kv")).toEqual([{ k: "a" }]);
    });

    it("binds ? placeholders in order and leaves a quoted ? alone", async () => {
      await db().exec(KV);
      await db().run("INSERT INTO kv (k, v, n) VALUES (?, ?, ?)", ["a", "is it? 'yes'", T]);
      const rows = await db().query("SELECT k, v, n FROM kv WHERE k = ? AND v <> '?' -- a comment?", ["a"]);
      expect(rows).toEqual([{ k: "a", v: "is it? 'yes'", n: T }]);
    });

    it("returns BIGINT values and counts as numbers", async () => {
      await db().exec(KV);
      await db().run("INSERT INTO kv (k, n) VALUES (?, ?), (?, ?)", ["a", T, "b", T + 1]);
      expect(await db().query("SELECT COUNT(*) AS c, MAX(n) AS m FROM kv")).toEqual([{ c: 2, m: T + 1 }]);
    });

    it("reports the rows a statement changed", async () => {
      await db().exec(`${KV}; INSERT INTO kv (k, n) VALUES ('a', 1), ('b', 1), ('c', 2)`);
      expect(await db().run("UPDATE kv SET v = ? WHERE n = ?", ["x", 1])).toEqual({ changes: 2 });
      expect(await db().run("DELETE FROM kv WHERE k = ?", ["zz"])).toEqual({ changes: 0 });
    });

    it("upserts with ON CONFLICT ... DO UPDATE", async () => {
      await db().exec(KV);
      const upsert = "INSERT INTO kv (k, v, n) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, n = kv.n + excluded.n";
      await db().run(upsert, ["a", "first", 1]);
      await db().run(upsert, ["a", "second", 5]);
      expect(await db().query("SELECT k, v, n FROM kv")).toEqual([{ k: "a", v: "second", n: 6 }]);
    });

    it("returns rows from INSERT ... RETURNING", async () => {
      await db().exec(KV);
      expect(await db().query("INSERT INTO kv (k, n) VALUES (?, ?) RETURNING k, n", ["a", 3])).toEqual([{ k: "a", n: 3 }]);
    });

    it("commits a transaction", async () => {
      await db().exec(KV);
      const result = await db().transaction(async (tx) => {
        await tx.run("INSERT INTO kv (k) VALUES (?)", ["a"]);
        await tx.run("INSERT INTO kv (k) VALUES (?)", ["b"]);
        return "done";
      });
      expect(result).toBe("done");
      expect(await db().query("SELECT k FROM kv ORDER BY k")).toEqual([{ k: "a" }, { k: "b" }]);
    });

    it("rolls a transaction back when the callback throws", async () => {
      await db().exec(KV);
      await expect(
        db().transaction(async (tx) => {
          await tx.run("INSERT INTO kv (k) VALUES (?)", ["a"]);
          throw new Error("stop");
        }),
      ).rejects.toThrow("stop");
      expect(await db().query("SELECT k FROM kv")).toEqual([]);
    });

    it("rolls back when a statement in the transaction fails", async () => {
      await db().exec(KV);
      await expect(
        db().transaction(async (tx) => {
          await tx.run("INSERT INTO kv (k) VALUES (?)", ["a"]);
          await tx.run("INSERT INTO kv (k) VALUES (?)", ["a"]);
        }),
      ).rejects.toThrow();
      expect(await db().query("SELECT k FROM kv")).toEqual([]);
      // The connection is usable after the failed transaction.
      await db().run("INSERT INTO kv (k) VALUES (?)", ["b"]);
      expect(await db().query("SELECT k FROM kv")).toEqual([{ k: "b" }]);
    });

    it("refuses a call on the outer Db inside a transaction", async () => {
      await db().exec(KV);
      const outer = db();
      await expect(
        outer.transaction(async (tx) => {
          await tx.run("INSERT INTO kv (k) VALUES (?)", ["a"]);
          await outer.query("SELECT k FROM kv");
        }),
      ).rejects.toBeInstanceOf(NestedTransactionError);
      await expect(outer.transaction(() => outer.transaction(() => Promise.resolve(1)))).rejects.toBeInstanceOf(
        NestedTransactionError,
      );
      expect(await outer.query("SELECT k FROM kv")).toEqual([]);
    });

    it("loses no update when transactions run at the same time", async () => {
      await db().exec(`${KV}; INSERT INTO kv (k, n) VALUES ('c', 0)`);
      await Promise.all(
        Array.from({ length: 20 }, () =>
          db().transaction(async (tx) => {
            await tx.run("UPDATE kv SET n = n + 1 WHERE k = ?", ["c"]);
          }),
        ),
      );
      expect(await db().query("SELECT n FROM kv")).toEqual([{ n: 20 }]);
    });

    it.runIf(target.dialect === "sqlite")("never interleaves two SQLite transactions", async () => {
      await db().exec(`${KV}; INSERT INTO kv (k, n) VALUES ('c', 0)`);
      // A read, a wait, then a write: only safe when no other transaction runs in between.
      await Promise.all(
        Array.from({ length: 10 }, () =>
          db().transaction(async (tx) => {
            const [row] = await tx.query<{ n: number }>("SELECT n FROM kv WHERE k = ?", ["c"]);
            await tick();
            await tx.run("UPDATE kv SET n = ? WHERE k = ?", [(row?.n ?? 0) + 1, "c"]);
          }),
        ),
      );
      expect(await db().query("SELECT n FROM kv")).toEqual([{ n: 10 }]);
    });

    it.runIf(target.dialect === "sqlite")("opens SQLite with WAL, a busy timeout, foreign keys and synchronous=NORMAL", async () => {
      expect(await db().query("PRAGMA journal_mode")).toEqual([{ journal_mode: "wal" }]);
      expect(await db().query("PRAGMA busy_timeout")).toEqual([{ timeout: 5000 }]);
      expect(await db().query("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }]);
      expect(await db().query("PRAGMA synchronous")).toEqual([{ synchronous: 1 }]);
    });

    it.runIf(target.dialect === "postgres")("holds a Postgres advisory lock until the callback ends", async () => {
      const events: string[] = [];
      const hold = (name: string) =>
        db().withLock("prefbase.test", async () => {
          events.push(`${name} in`);
          await new Promise((resolve) => setTimeout(resolve, 200));
          events.push(`${name} out`);
        });
      await Promise.all([hold("a"), hold("b")]);
      expect([
        ["a in", "a out", "b in", "b out"],
        ["b in", "b out", "a in", "a out"],
      ]).toContainEqual(events);
    });
  });
}
