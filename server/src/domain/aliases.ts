import { uuidv7 } from "../db/ids.js";
import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { aliasLive } from "./definitions.js";
import { PrefbaseError } from "./errors.js";
import { getPreferenceRow, getProject, getSegment, isLivePreferenceAlias, isLiveSegmentAlias } from "./lookup.js";
import { bumpDefinitionVersion, lockProject, lockSegment } from "./steps.js";
import type { ChangeContext } from "./types.js";
import { validateKey } from "./validate.js";

export interface Renamed {
  key: string;
  /** The alias the rename left behind: the old key, live until `endsAt` (null: until removed). */
  alias: { key: string; endsAt: number | null };
  /** The project's definition_version after the rename. */
  definitionVersion: number;
}

/**
 * Renames a preference. The old key stays as an alias: reads also serve it, and writes to it reach the preference,
 * until `endsAt` (null: until `removeAlias`). No stored value moves. Refused when the new key is a preference of the
 * segment (`key_in_use`) or a live alias (`alias_live`).
 */
export async function renamePreference(
  db: Db,
  input: { project: string; segment: string; key: string; newKey: string; endsAt?: number | null },
  ctx: ChangeContext,
): Promise<Renamed> {
  return db.transaction(async (tx) => renamePreferenceIn(tx, input, ctx));
}

/** The steps of `renamePreference`, inside the caller's transaction. */
export async function renamePreferenceIn(
  tx: Queryable,
  input: { project: string; segment: string; key: string; newKey: string; endsAt?: number | null },
  ctx: ChangeContext,
): Promise<Renamed> {
  const t = (ctx.now ?? Date.now)();
  const endsAt = checkRename(input.key, input.newKey, input.endsAt, "preference", t);
  const project = await getProject(tx, input.project);
  const segment = await getSegment(tx, project.id, input.segment);
  // The lock makes renames and creates in this segment take turns, so the key checks below stay true until commit.
  await lockSegment(tx, segment.id, t);
  const pref = await getPreferenceRow(tx, segment.id, input.key);
  const [taken] = await tx.query("SELECT 1 AS hit FROM preference WHERE segment_id = ? AND key = ?", [segment.id, input.newKey]);
  if (taken) throw keyInUse("preference", input.newKey);
  if (await isLivePreferenceAlias(tx, segment.id, input.newKey, t)) throw aliasLive("preference", input.newKey);

  await tx.run("UPDATE preference SET key = ?, updated_at = ? WHERE id = ?", [input.newKey, t, pref.id]);
  // An ended alias with the old key would block the new one (the index covers ended rows too). It serves nothing.
  await tx.run("DELETE FROM alias WHERE segment_id = ? AND old_key = ? AND preference_id IS NOT NULL AND ends_at IS NOT NULL AND ends_at <= ?", [
    segment.id,
    input.key,
    t,
  ]);
  await tx.run("INSERT INTO alias (id, project_id, segment_id, preference_id, old_key, created_at, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    uuidv7(t),
    project.id,
    segment.id,
    pref.id,
    input.key,
    t,
    endsAt,
  ]);
  const definitionVersion = await bumpDefinitionVersion(tx, project.id, t);
  await writeAudit(tx, {
    actor: ctx.actor,
    action: "preference.rename",
    projectId: project.id,
    targetKind: "preference",
    targetId: pref.id,
    before: { segment: segment.key, key: input.key },
    after: { segment: segment.key, key: input.newKey, alias: { key: input.key, endsAt }, definitionVersion },
    at: t,
    planHash: ctx.planHash,
  });
  return { key: input.newKey, alias: { key: input.key, endsAt }, definitionVersion };
}

/**
 * Renames a segment. The old key stays as a segment alias: reads and writes of the old segment key reach the segment,
 * until `endsAt` (null: until `removeAlias`). Refused when the new key is a segment (`key_in_use`) or a live segment
 * alias (`alias_live`).
 */
export async function renameSegment(
  db: Db,
  input: { project: string; segment: string; newKey: string; endsAt?: number | null },
  ctx: ChangeContext,
): Promise<Renamed> {
  const t = (ctx.now ?? Date.now)();
  const endsAt = checkRename(input.segment, input.newKey, input.endsAt, "segment", t);
  return db.transaction(async (tx) => {
    const project = await getProject(tx, input.project);
    // The lock makes segment renames and creates in this project take turns.
    await lockProject(tx, project.id, t);
    const segment = await getSegment(tx, project.id, input.segment);
    const [taken] = await tx.query("SELECT 1 AS hit FROM segment WHERE project_id = ? AND key = ?", [project.id, input.newKey]);
    if (taken) throw keyInUse("segment", input.newKey);
    if (await isLiveSegmentAlias(tx, project.id, input.newKey, t)) throw aliasLive("segment", input.newKey);

    await tx.run("UPDATE segment SET key = ?, updated_at = ? WHERE id = ?", [input.newKey, t, segment.id]);
    await tx.run("DELETE FROM alias WHERE project_id = ? AND old_key = ? AND preference_id IS NULL AND ends_at IS NOT NULL AND ends_at <= ?", [
      project.id,
      input.segment,
      t,
    ]);
    await tx.run("INSERT INTO alias (id, project_id, segment_id, preference_id, old_key, created_at, ends_at) VALUES (?, ?, ?, NULL, ?, ?, ?)", [
      uuidv7(t),
      project.id,
      segment.id,
      input.segment,
      t,
      endsAt,
    ]);
    const definitionVersion = await bumpDefinitionVersion(tx, project.id, t);
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "segment.rename",
      projectId: project.id,
      targetKind: "segment",
      targetId: segment.id,
      before: { key: input.segment },
      after: { key: input.newKey, alias: { key: input.segment, endsAt }, definitionVersion },
      at: t,
    });
    return { key: input.newKey, alias: { key: input.segment, endsAt }, definitionVersion };
  });
}

/**
 * Removes an alias, live or ended. With `key`: the preference alias `key` in segment `segment` (the segment by its
 * current key). Without `key`: the segment alias whose old key is `segment`. Fails with `alias_not_found`.
 * `of` (with `key`): the current key of the preference the alias must point to. An alias of another preference is
 * then `alias_not_found` too.
 */
export async function removeAlias(db: Db, input: { project: string; segment: string; key?: string; of?: string }, ctx: ChangeContext): Promise<void> {
  const t = (ctx.now ?? Date.now)();
  await db.transaction(async (tx) => {
    const project = await getProject(tx, input.project);
    let changes: number;
    let target: { kind: string; id: string };
    if (input.key !== undefined) {
      const segment = await getSegment(tx, project.id, input.segment);
      if (input.of !== undefined) {
        const pref = await getPreferenceRow(tx, segment.id, input.of);
        ({ changes } = await tx.run("DELETE FROM alias WHERE segment_id = ? AND old_key = ? AND preference_id = ?", [segment.id, input.key, pref.id]));
      } else {
        ({ changes } = await tx.run("DELETE FROM alias WHERE segment_id = ? AND old_key = ? AND preference_id IS NOT NULL", [segment.id, input.key]));
      }
      target = { kind: "segment", id: segment.id };
    } else {
      ({ changes } = await tx.run("DELETE FROM alias WHERE project_id = ? AND old_key = ? AND preference_id IS NULL", [project.id, input.segment]));
      target = { kind: "project", id: project.id };
    }
    if (changes === 0) {
      throw new PrefbaseError({
        code: "alias_not_found",
        status: 404,
        message: "no alias has this key",
        hint: "check the old key: a preference alias needs its segment and key, a segment alias only its old segment key",
        key: input.key ?? input.segment,
      });
    }
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "alias.remove",
      projectId: project.id,
      targetKind: target.kind,
      targetId: target.id,
      before: input.key !== undefined ? { segment: input.segment, alias: input.key } : { alias: input.segment },
      at: t,
    });
  });
}

/** Checks the keys and the end time of a rename. Returns the end time, or null. */
function checkRename(oldKey: string, newKey: string, endsAt: number | null | undefined, what: "segment" | "preference", t: number): number | null {
  const err = validateKey(newKey, what);
  if (err !== null) throw err;
  const bad = (message: string, hint: string) => new PrefbaseError({ code: "invalid_request", status: 400, message, hint, key: newKey });
  if (newKey === oldKey) throw bad("the new key is the old key", "choose another key");
  if (endsAt === undefined || endsAt === null) return null;
  if (!Number.isSafeInteger(endsAt) || endsAt <= t) throw bad("endsAt is a time in milliseconds later than now", "send a future time, or leave endsAt out");
  return endsAt;
}

function keyInUse(what: "segment" | "preference", key: string): PrefbaseError {
  return new PrefbaseError({
    code: "key_in_use",
    status: 409,
    message: `a ${what} with the new key already exists`,
    hint: "choose another key",
    key,
  });
}
