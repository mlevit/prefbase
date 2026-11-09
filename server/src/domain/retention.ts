import { createHash } from "node:crypto";
import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { PrefbaseError } from "./errors.js";
import { canonicalJson } from "./etag.js";
import { DAY_MS, RESTORE_WINDOW_DAYS } from "./lifecycle.js";
import { getProject } from "./lookup.js";
import type { ChangeContext } from "./types.js";

export interface PurgePlan {
  /** True: nothing was deleted, this is the preview. */
  dryRun: boolean;
  olderThanDays: number;
  /** Each retired preference past the window, with its stored values: counted (preview) or deleted (real run). */
  preferences: { segment: string; key: string; values: number }[];
  total: number;
  /** SHA-256 (hex) of the window and the sorted (preference id, count) pairs. The real run must send it back. */
  planHash: string;
}

/**
 * Deletes the stored values of the project's preferences that were retired more than `olderThanDays` days ago
 * (90 by default, and never less, so a purge never takes values a restore could still bring back).
 * `dryRun` (the default) deletes nothing and returns the plan with its hash. The real run recomputes the plan and
 * refuses with `purge_needs_preview` unless `planHash` is the preview's hash, so the data must not have changed since.
 * Nothing else in the domain deletes stored values.
 */
export async function purgeRetired(
  db: Db,
  input: { project: string; olderThanDays?: number; dryRun?: boolean; planHash?: string },
  ctx: ChangeContext,
): Promise<PurgePlan> {
  const olderThanDays = input.olderThanDays ?? RESTORE_WINDOW_DAYS;
  if (!Number.isSafeInteger(olderThanDays) || olderThanDays < RESTORE_WINDOW_DAYS) {
    throw new PrefbaseError({
      code: "invalid_request",
      status: 400,
      message: `olderThanDays is a whole number of at least ${RESTORE_WINDOW_DAYS}`,
      hint: `a retired preference can be restored for ${RESTORE_WINDOW_DAYS} days, so its values are kept at least that long`,
      expected: `a whole number of at least ${RESTORE_WINDOW_DAYS}`,
    });
  }
  const t = (ctx.now ?? Date.now)();
  if (input.dryRun !== false) return { dryRun: true, ...(await plan(db, input.project, olderThanDays, t)).summary };

  return db.transaction(async (tx) => {
    const { projectId, ids, summary } = await plan(tx, input.project, olderThanDays, t);
    if (input.planHash !== summary.planHash) {
      throw new PrefbaseError({
        code: "purge_needs_preview",
        status: 409,
        message: input.planHash === undefined ? "a purge needs the plan hash of its preview" : "the plan hash does not match: the data changed since the preview, or the preview was another one",
        hint: "run the purge as a dry run, check what it deletes, then send its planHash",
        expected: "the planHash of a dry run with the same olderThanDays",
      });
    }
    let total = 0;
    for (const id of ids) total += (await tx.run("DELETE FROM value WHERE preference_id = ?", [id])).changes;
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "project.purge_retired",
      projectId,
      targetKind: "project",
      targetId: projectId,
      after: { olderThanDays, preferences: summary.preferences, total, planHash: summary.planHash },
      at: t,
    });
    return { dryRun: false, ...summary, total };
  });
}

/** Removes the undo copies of migration runs that expired. They are copies, not live values. Returns how many it removed. */
export async function expireUndoCopies(q: Queryable, input: { now?: () => number } = {}): Promise<number> {
  const { changes } = await q.run("DELETE FROM migration_undo WHERE expires_at <= ?", [(input.now ?? Date.now)()]);
  return changes;
}

async function plan(
  q: Queryable,
  projectKey: string,
  olderThanDays: number,
  now: number,
): Promise<{ projectId: string; ids: string[]; summary: Omit<PurgePlan, "dryRun"> }> {
  const project = await getProject(q, projectKey);
  const rows = await q.query<{ id: string; segment: string; key: string; n: number }>(
    `SELECT p.id, s.key AS segment, p.key, (SELECT COUNT(*) FROM value v WHERE v.preference_id = p.id) AS n
       FROM preference p JOIN segment s ON s.id = p.segment_id
      WHERE s.project_id = ? AND p.state = 'retired' AND p.retired_at < ?
      ORDER BY p.id`,
    [project.id, now - olderThanDays * DAY_MS],
  );
  const counts = rows.map((r) => [r.id, Number(r.n)] as const);
  const planHash = createHash("sha256").update(canonicalJson({ olderThanDays, counts })).digest("hex");
  return {
    projectId: project.id,
    ids: rows.map((r) => r.id),
    summary: {
      olderThanDays,
      preferences: rows.map((r) => ({ segment: r.segment, key: r.key, values: Number(r.n) })),
      total: counts.reduce((sum, [, n]) => sum + n, 0),
      planHash,
    },
  };
}
