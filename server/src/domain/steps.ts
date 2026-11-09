import { createHash } from "node:crypto";
import { uuidv7 } from "../db/ids.js";
import type { Queryable } from "../db/types.js";

/** Shared steps of a definition change. Each runs inside the caller's transaction. */

/** Adds one to the project's definition_version and returns the new value. It also takes the project row's lock. */
export async function bumpDefinitionVersion(q: Queryable, projectId: string, at: number): Promise<number> {
  const [row] = await q.query<{ definition_version: number }>(
    "UPDATE project SET definition_version = definition_version + 1, updated_at = ? WHERE id = ? RETURNING definition_version",
    [at, projectId],
  );
  if (!row) throw new Error("project row missing during a definition change");
  return row.definition_version;
}

/**
 * Takes the project row's lock until the transaction ends. On Postgres a second transaction that takes it waits, so
 * key checks and the writes that follow them cannot interleave. SQLite already runs one write transaction at a time.
 */
export async function lockProject(q: Queryable, projectId: string, at: number): Promise<void> {
  await q.run("UPDATE project SET updated_at = ? WHERE id = ?", [at, projectId]);
}

/** Takes the segment row's lock until the transaction ends, like `lockProject`. */
export async function lockSegment(q: Queryable, segmentId: string, at: number): Promise<void> {
  await q.run("UPDATE segment SET updated_at = ? WHERE id = ?", [at, segmentId]);
}

/**
 * Postgres only: an advisory lock on the stored values of each segment, until the transaction ends. A value write takes
 * its segment's lock shared, before it reads any definition. A change that rewrites stored values (a migration's lock
 * step, an undo, a replace, an apply with a migration) takes it exclusive, before anything else, in id order. So it
 * waits for the writes in flight, and the writes after it wait for its commit. SQLite runs one write transaction at a
 * time, so it does nothing there. No row lock is involved, so it cannot form a cycle with the row locks of a write.
 */
export async function lockSegmentValues(q: Queryable, segmentIds: readonly string[], mode: "shared" | "exclusive"): Promise<void> {
  if (q.dialect !== "postgres") return;
  const fn = mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  for (const id of [...new Set(segmentIds)].sort()) await q.query(`SELECT ${fn}(?::bigint)`, [valuesLockKey(id)]);
}

/** `lockSegmentValues` shared, without waiting: false when a change of stored values holds it. SQLite: always true. */
export async function tryLockSegmentValues(q: Queryable, segmentId: string): Promise<boolean> {
  if (q.dialect !== "postgres") return true;
  const [row] = await q.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock_shared(?::bigint) AS ok", [valuesLockKey(segmentId)]);
  return row?.ok === true;
}

function valuesLockKey(segmentId: string): string {
  return createHash("sha256").update(`prefbase:values:${segmentId}`).digest().readBigInt64BE(0).toString();
}

/** Stores one value of a preference: one user's (`appUserId`), or the project's (null). `overwrite: false` keeps an existing value. */
export async function writeValue(
  q: Queryable,
  v: { preferenceId: string; appUserId: string | null; json: string; version: number; at: number; overwrite?: boolean },
): Promise<number> {
  const action = v.overwrite === false ? "DO NOTHING" : "DO UPDATE SET value_json = excluded.value_json, checked_version = excluded.checked_version, updated_at = excluded.updated_at";
  const target = v.appUserId === null ? "(preference_id) WHERE app_user_id IS NULL" : "(app_user_id, preference_id) WHERE app_user_id IS NOT NULL";
  const { changes } = await q.run(
    `INSERT INTO value (id, preference_id, app_user_id, value_json, checked_version, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT ${target} ${action}`,
    [uuidv7(v.at), v.preferenceId, v.appUserId, v.json, v.version, v.at],
  );
  return changes;
}

/** Deletes one stored value of a preference: one user's, or the project's (null). */
export async function deleteValue(q: Queryable, preferenceId: string, appUserId: string | null): Promise<void> {
  if (appUserId === null) await q.run("DELETE FROM value WHERE preference_id = ? AND app_user_id IS NULL", [preferenceId]);
  else await q.run("DELETE FROM value WHERE preference_id = ? AND app_user_id = ?", [preferenceId, appUserId]);
}
