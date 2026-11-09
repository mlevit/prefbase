import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { PrefbaseError } from "./errors.js";
import { assertActive, getProject, getSegment } from "./lookup.js";
import { bumpDefinitionVersion, lockProject } from "./steps.js";
import type { ChangeContext, SegmentScope } from "./types.js";

/** A segment as the admin API shows it, with its state. */
export interface SegmentInfo {
  id: string;
  project: string;
  key: string;
  scope: SegmentScope;
  position: number;
  description: string | null;
  state: "active" | "retired";
  retiredAt: number | null;
}

const MAX_DESCRIPTION = 2000;

/**
 * Changes a segment's description, its position, or both. `description: null` removes it. `position` is the
 * 0-based place in the project's list of segments: the segment moves there and the others close up. A position past
 * the end puts it last. A new position adds one to definition_version, because the definitions listing is in this
 * order. A description does not: the /api/v1 listing does not show it.
 */
export async function updateSegment(
  db: Db,
  input: { project: string; segment: string; description?: string | null; position?: number },
  ctx: ChangeContext,
): Promise<SegmentInfo> {
  return db.transaction(async (tx) => updateSegmentIn(tx, input, ctx));
}

/** The steps of `updateSegment`, inside the caller's transaction. */
export async function updateSegmentIn(
  tx: Queryable,
  input: { project: string; segment: string; description?: string | null; position?: number },
  ctx: ChangeContext,
): Promise<SegmentInfo> {
  if (input.description === undefined && input.position === undefined) throw badRequest("the update changes nothing", "send description, position or both");
  if (input.description !== undefined && input.description !== null && input.description.length > MAX_DESCRIPTION) {
    throw badRequest(`a description is at most ${MAX_DESCRIPTION} characters`, "shorten the description");
  }
  if (input.position !== undefined && (!Number.isSafeInteger(input.position) || input.position < 0)) {
    throw badRequest("position is a whole number of 0 or more", "send the 0-based place in the list of segments");
  }
  const t = (ctx.now ?? Date.now)();
  const project = await getProject(tx, input.project);
  // Positions of other segments can change too, so the whole project takes turns.
  await lockProject(tx, project.id, t);
  const segment = await getSegment(tx, project.id, input.segment);
  const before = { description: segment.description, position: segment.position };
  const after = { ...before };

  if (input.description !== undefined && input.description !== segment.description) {
    await tx.run("UPDATE segment SET description = ?, updated_at = ? WHERE id = ?", [input.description, t, segment.id]);
    after.description = input.description;
  }
  let moved = false;
  if (input.position !== undefined) {
    const order = await tx.query<{ id: string; position: number }>("SELECT id, position FROM segment WHERE project_id = ? ORDER BY position, key", [project.id]);
    const others = order.filter((s) => s.id !== segment.id);
    const place = Math.min(input.position, others.length);
    const next = [...others.slice(0, place), { id: segment.id, position: segment.position }, ...others.slice(place)];
    for (const [index, s] of next.entries()) {
      if (s.position === index) continue;
      await tx.run("UPDATE segment SET position = ?, updated_at = ? WHERE id = ?", [index, t, s.id]);
      moved = true;
    }
    after.position = place;
  }
  if (after.description === before.description && !moved) return segmentInfo(tx, segment.id);

  const definitionVersion = moved ? await bumpDefinitionVersion(tx, project.id, t) : project.definition_version;
  await writeAudit(tx, {
    actor: ctx.actor,
    action: "segment.update",
    projectId: project.id,
    targetKind: "segment",
    targetId: segment.id,
    before: { key: segment.key, ...before },
    after: { key: segment.key, ...after, definitionVersion },
    at: t,
    planHash: ctx.planHash,
  });
  return segmentInfo(tx, segment.id);
}

/**
 * Retires a segment. Every preference in it must be retired first (`segment_in_use`), so no reader loses a value
 * without a deprecation. A retired segment leaves the /api/v1 definitions, and takes no new preference and no restore
 * of a preference (`segment_retired`). Adds one to definition_version.
 */
export async function retireSegment(db: Db, input: { project: string; segment: string }, ctx: ChangeContext): Promise<SegmentInfo> {
  return db.transaction(async (tx) => retireSegmentIn(tx, input, ctx));
}

/** The steps of `retireSegment`, inside the caller's transaction. */
export async function retireSegmentIn(tx: Queryable, input: { project: string; segment: string }, ctx: ChangeContext): Promise<SegmentInfo> {
  const t = (ctx.now ?? Date.now)();
  const project = await getProject(tx, input.project);
  const segment = await getSegment(tx, project.id, input.segment);
  if (segment.state === "retired") throw segmentTransition(segment.key, "retired", "be retired");
  const [count] = await tx.query<{ n: number }>("SELECT COUNT(*) AS n FROM preference WHERE segment_id = ? AND state <> 'retired'", [segment.id]);
  const live = Number(count?.n ?? 0);
  if (live > 0) {
    throw new PrefbaseError({
      code: "segment_in_use",
      status: 409,
      message: `${segment.key}: ${live} preference${live === 1 ? " is" : "s are"} not retired`,
      hint: "deprecate and retire each preference of the segment first",
      key: segment.key,
      expected: "every preference of the segment retired",
    });
  }
  const { changes } = await tx.run("UPDATE segment SET state = 'retired', retired_at = ?, updated_at = ? WHERE id = ? AND state = 'active'", [t, t, segment.id]);
  if (changes === 0) throw segmentTransition(segment.key, "retired", "be retired");
  const definitionVersion = await bumpDefinitionVersion(tx, project.id, t);
  await writeAudit(tx, {
    actor: ctx.actor,
    action: "segment.retire",
    projectId: project.id,
    targetKind: "segment",
    targetId: segment.id,
    before: { key: segment.key, state: "active" },
    after: { key: segment.key, state: "retired", retiredAt: t, definitionVersion },
    at: t,
    planHash: ctx.planHash,
  });
  return segmentInfo(tx, segment.id);
}

/** Brings a retired segment back. Its preferences stay retired: restore each one on its own. Adds one to definition_version. */
export async function restoreSegment(db: Db, input: { project: string; segment: string }, ctx: ChangeContext): Promise<SegmentInfo> {
  const t = (ctx.now ?? Date.now)();
  return db.transaction(async (tx) => {
    const project = await getProject(tx, input.project);
    assertActive(project);
    const segment = await getSegment(tx, project.id, input.segment);
    if (segment.state === "active") throw segmentTransition(segment.key, "active", "be restored");
    const { changes } = await tx.run("UPDATE segment SET state = 'active', retired_at = NULL, updated_at = ? WHERE id = ? AND state = 'retired'", [t, segment.id]);
    if (changes === 0) throw segmentTransition(segment.key, "active", "be restored");
    const definitionVersion = await bumpDefinitionVersion(tx, project.id, t);
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "segment.restore",
      projectId: project.id,
      targetKind: "segment",
      targetId: segment.id,
      before: { key: segment.key, state: "retired" },
      after: { key: segment.key, state: "active", definitionVersion },
      at: t,
    });
    return segmentInfo(tx, segment.id);
  });
}

async function segmentInfo(q: Queryable, id: string): Promise<SegmentInfo> {
  const [row] = await q.query<{
    id: string;
    project: string;
    key: string;
    scope: SegmentScope;
    position: number;
    description: string | null;
    state: "active" | "retired";
    retired_at: number | null;
  }>(
    "SELECT s.id, p.key AS project, s.key, s.scope, s.position, s.description, s.state, s.retired_at FROM segment s JOIN project p ON p.id = s.project_id WHERE s.id = ?",
    [id],
  );
  if (!row) throw new Error("segment row missing right after its change");
  return { id: row.id, project: row.project, key: row.key, scope: row.scope, position: row.position, description: row.description, state: row.state, retiredAt: row.retired_at };
}

/** A segment move that its state does not allow: retire an active one, restore a retired one. */
function segmentTransition(key: string, from: "active" | "retired", what: string): PrefbaseError {
  return new PrefbaseError({
    code: "invalid_transition",
    status: 409,
    message: `${key}: a ${from} segment cannot ${what}`,
    hint: "an active segment can be retired, and a retired segment can be restored",
    key,
    expected: from === "active" ? "from active: retire (to retired)" : "from retired: restore (to active)",
  });
}

function badRequest(message: string, hint: string): PrefbaseError {
  return new PrefbaseError({ code: "invalid_request", status: 400, message, hint });
}
