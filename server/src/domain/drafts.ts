import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { normalise } from "./definitions.js";
import { PrefbaseError } from "./errors.js";
import { canonicalJson } from "./etag.js";
import { forAudit, requireInteractive } from "./functions.js";
import type { PreferenceAddress } from "./lifecycle.js";
import { assertActive, definitionRowValues, getPreferenceRow, getProject, getSegment, loadVersion } from "./lookup.js";
import { applyPatch, checkPatch, diffFields, type RevisionDiff, type RevisionPatch } from "./revisions.js";
import { allowedMoves } from "./states.js";
import { lockSegment } from "./steps.js";
import type { ChangeContext, PreferenceDefinition, PreferenceState } from "./types.js";
import { validateDefinition } from "./validate.js";

/**
 * A draft is never served, takes no writes and has no stored values, so it can change in place and be discarded
 * (owner's decision, 2026-11-08). Its definition is the unpublished version 1 that `createPreference` made.
 */
const DRAFT_VERSION = 1;

/** A draft after an edit in place. */
export interface DraftUpdate {
  key: string;
  state: "draft";
  /** Always 1: the edit changes the draft's unpublished version and makes no new one. */
  version: number;
  definition: PreferenceDefinition;
  /** Each field the edit changed, as a revision's diff lists them. */
  changes: RevisionDiff["changes"];
}

/** What a discard removed. */
export interface DiscardedDraft {
  segment: string;
  key: string;
  type: string;
  /** The version rows it deleted: 1 for a draft. */
  versions: number;
}

/**
 * Every column that points at a preference, except `preference_version`: a discard deletes the draft's versions. A
 * draft takes no writes and no reads, so most of these are empty for it. Two can hold rows: an alias that a rename of
 * the draft left, and the `replaced_by` of a deprecation that names the draft. A discard refuses while any row points
 * at the draft (`preference_in_use`), and deletes none of them. `test/drafts.test.ts` compares this list with the
 * foreign keys of the schema, so a new table that points at a preference fails it until it is here.
 */
export const DRAFT_REFERENCES = [
  { table: "alias", column: "preference_id", what: "old keys" },
  { table: "preference", column: "replaced_by", what: "deprecated preferences replaced by it" },
  { table: "value", column: "preference_id", what: "stored values" },
  { table: "preference_read", column: "preference_id", what: "reads" },
  { table: "function_result", column: "preference_id", what: "function results" },
  { table: "migration_run", column: "preference_id", what: "migration runs" },
  { table: "migration_run", column: "target_preference_id", what: "replace runs that target it" },
  { table: "migration_undo", column: "preference_id", what: "undo copies" },
] as const;

/**
 * Changes a draft's definition in place: its version 1, with the revision patch rules. Nothing serves a draft, so no
 * new version is made and definition_version stays as it is. Any other state fails with `not_draft`.
 */
export async function updateDraft(db: Db, input: PreferenceAddress & { patch: RevisionPatch; note?: string }, ctx: ChangeContext): Promise<DraftUpdate> {
  return db.transaction(async (tx) => updateDraftIn(tx, input, ctx));
}

/** The steps of `updateDraft`, inside the caller's transaction. A definition apply uses them for a changed draft. */
export async function updateDraftIn(tx: Queryable, input: PreferenceAddress & { patch: RevisionPatch; note?: string }, ctx: ChangeContext): Promise<DraftUpdate> {
  checkPatch(input.patch, input.key);
  const t = (ctx.now ?? Date.now)();
  const project = await getProject(tx, input.project);
  const segment = await getSegment(tx, project.id, input.segment);
  // A retired project or segment takes no new preference, so it takes no change of a draft either.
  assertActive(project, segment);
  await lockSegment(tx, segment.id, t);
  const pref = await getPreferenceRow(tx, segment.id, input.key);
  if (pref.state !== "draft") throw notDraft(input.key, pref.state, "changed in place");
  // The state check is part of the UPDATE, and it takes the row's lock first. So a publish at the same time waits for
  // this edit and then publishes the new definition (it reads the version after its own UPDATE), or it wins and the
  // edit fails here.
  const { changes } = await tx.run("UPDATE preference SET updated_at = ? WHERE id = ? AND state = 'draft'", [t, pref.id]);
  if (changes === 0) throw notDraft(input.key, (await getPreferenceRow(tx, segment.id, input.key)).state, "changed in place");
  const current = await loadVersion(tx, pref.id, DRAFT_VERSION);
  if (current === null || current.publishedAt !== null) throw new Error("a draft has no unpublished version 1");

  const merged = applyPatch(current.definition, input.patch);
  const err = validateDefinition(merged, input.key);
  if (err !== null) throw err;
  const next = normalise(merged);
  // The stored definition may be a version saved before the trim of function source: normalise it too.
  if (canonicalJson(next) === canonicalJson(normalise(current.definition))) {
    throw new PrefbaseError({ code: "invalid_request", status: 400, message: `${input.key}: the edit changes nothing`, hint: "change at least one field", key: input.key });
  }
  requireInteractive(ctx, next, input.key);
  await tx.run(
    `UPDATE preference_version
        SET type = ?, element_json = ?, nullable = ?, default_json = ?, constraints_json = ?, description = ?, functions_json = ?, note = COALESCE(?, note)
      WHERE preference_id = ? AND version = ? AND published_at IS NULL`,
    [...definitionRowValues(next), input.note ?? null, pref.id, DRAFT_VERSION],
  );
  await writeAudit(tx, {
    actor: ctx.actor,
    action: "preference.draft_update",
    projectId: project.id,
    targetKind: "preference",
    targetId: pref.id,
    before: { segment: segment.key, key: input.key, version: DRAFT_VERSION, definition: forAudit(current.definition) },
    after: { segment: segment.key, key: input.key, version: DRAFT_VERSION, definition: forAudit(next), note: input.note ?? null },
    at: t,
    planHash: ctx.planHash,
  });
  return { key: input.key, state: "draft", version: DRAFT_VERSION, definition: next, changes: diffFields(current.definition, next) };
}

/**
 * Deletes a draft: its version rows and its preference row, in one transaction. `confirm` must be the preference key
 * (`confirm_mismatch`). Any other state fails with `not_draft`. A row that points at the draft (`DRAFT_REFERENCES`)
 * stops it with `preference_in_use`. The key is free afterwards. The audit rows stay.
 */
export async function discardDraft(db: Db, input: PreferenceAddress & { confirm?: string }, ctx: ChangeContext): Promise<DiscardedDraft> {
  const t = (ctx.now ?? Date.now)();
  return db.transaction(async (tx) => {
    const project = await getProject(tx, input.project);
    const segment = await getSegment(tx, project.id, input.segment);
    // The same lock as a create and a rename in this segment: the key checks of those wait for the discard.
    await lockSegment(tx, segment.id, t);
    const pref = await getPreferenceRow(tx, segment.id, input.key);
    if (pref.state !== "draft") throw notDraft(input.key, pref.state, "discarded");
    if (input.confirm !== input.key) {
      throw new PrefbaseError({
        code: "confirm_mismatch",
        status: 409,
        message: `${input.key}: confirm is not the preference key`,
        hint: 'send { "confirm": "<the preference key>" } to discard the draft',
        key: input.key,
        expected: "the preference key",
      });
    }
    // Postgres: the row's lock makes a concurrent foreign key to it (a deprecation's replacedBy) wait, and then fail
    // once the draft is gone, instead of the discard failing. An UPDATE would take a lock that such a check does not
    // wait for. SQLite runs one write transaction at a time.
    const [locked] = await tx.query<{ state: PreferenceState }>(`SELECT state FROM preference WHERE id = ?${tx.dialect === "postgres" ? " FOR UPDATE" : ""}`, [pref.id]);
    if (locked?.state !== "draft") throw notDraft(input.key, locked?.state ?? pref.state, "discarded");

    const used: string[] = [];
    for (const { table, column, what } of DRAFT_REFERENCES) {
      const [row] = await tx.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, [pref.id]);
      const n = Number(row?.n ?? 0);
      if (n > 0) used.push(`${what}: ${n}`);
    }
    if (used.length > 0) {
      throw new PrefbaseError({
        code: "preference_in_use",
        status: 409,
        message: `${input.key}: other rows point at the draft (${used.join(", ")}), so it is not discarded`,
        hint: "remove the draft's old keys, and restore each preference whose replacedBy names it. Then discard it again",
        key: input.key,
        expected: "a draft that nothing points at",
      });
    }
    const draft = await loadVersion(tx, pref.id, DRAFT_VERSION);
    if (draft === null) throw new Error("a draft has no version 1");
    // A draft has no published version, so this deletes every version row of it.
    const { changes: versions } = await tx.run("DELETE FROM preference_version WHERE preference_id = ? AND published_at IS NULL", [pref.id]);
    await tx.run("DELETE FROM preference WHERE id = ? AND state = 'draft'", [pref.id]);
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "preference.discard",
      projectId: project.id,
      targetKind: "preference",
      targetId: pref.id,
      before: { segment: segment.key, key: input.key, state: "draft", type: draft.definition.type },
      at: t,
      planHash: ctx.planHash,
    });
    return { segment: segment.key, key: input.key, type: draft.definition.type, versions };
  });
}

/** Only a draft can change in place or be discarded. A published preference changes through a revision, and is retired, not deleted. */
function notDraft(key: string, state: PreferenceState, what: "changed in place" | "discarded"): PrefbaseError {
  const hint =
    what === "discarded"
      ? "a published preference is never deleted: deprecate it, then retire it"
      : state === "retired"
        ? "a retired preference does not change: restore it, then make a revision"
        : "change a published preference with a revision (POST .../revision)";
  return new PrefbaseError({ code: "not_draft", status: 409, message: `${key}: only a draft can be ${what}, and this preference is ${state}`, hint, key, expected: allowedMoves(state) });
}
