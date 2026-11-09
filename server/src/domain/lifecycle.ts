import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { publishDraft } from "./definitions.js";
import { PrefbaseError } from "./errors.js";
import { functionHashes, requireInteractive } from "./functions.js";
import { assertActive, getPreferenceRow, getProject, getSegment, loadVersion, type PreferenceRow } from "./lookup.js";
import { invalidTransition, MOVES, type MoveVerb } from "./states.js";
import { bumpDefinitionVersion } from "./steps.js";
import type { ChangeContext, PreferenceState } from "./types.js";

export const DAY_MS = 86_400_000;
/** A retired preference can be restored for this many days after it was retired. Its stored values are kept at least as long. */
export const RESTORE_WINDOW_DAYS = 90;

export interface PreferenceAddress {
  project: string;
  segment: string;
  key: string;
}

/** Where a deprecation points: a sunset time and the preference that replaces this one. */
export interface DeprecateOptions {
  /** Milliseconds since the epoch, later than now. A sunset retires nothing by itself. */
  sunsetAt?: number | null;
  /** A preference of the same project, by its segment and key. Not the preference itself. */
  replacedBy?: { segment: string; key: string } | null;
}

/** A preference's state and lifecycle times after a move. */
export interface LifecycleState {
  key: string;
  state: PreferenceState;
  deprecatedAt: number | null;
  sunsetAt: number | null;
  replacedBy: { segment: string; key: string } | null;
  retiredAt: number | null;
  /** The project's definition_version after the move. */
  definitionVersion: number;
}

/**
 * Moves a preference to the state `to`, if `MOVES` allows it from the current state. Every other move fails with
 * `invalid_transition`, whose `expected` names the allowed moves. A draft goes to public through `publishPreference`'s
 * steps. Every other move writes an audit row with the state before and after, and adds one to definition_version.
 */
export async function movePreference(db: Db, input: PreferenceAddress & DeprecateOptions & { to: PreferenceState }, ctx: ChangeContext): Promise<LifecycleState> {
  return db.transaction(async (tx) => movePreferenceIn(tx, input, ctx));
}

/** The steps of `movePreference`, inside the caller's transaction. */
export async function movePreferenceIn(tx: Queryable, input: PreferenceAddress & DeprecateOptions & { to: PreferenceState }, ctx: ChangeContext): Promise<LifecycleState> {
  return moveIn(tx, input, { to: () => input.to, what: `move to ${input.to}` }, ctx);
}

/** public to deprecated, with an optional sunset time and replacement. */
export async function deprecatePreference(db: Db, input: PreferenceAddress & DeprecateOptions, ctx: ChangeContext): Promise<LifecycleState> {
  return move(db, input, { to: () => "deprecated", verb: "deprecate", what: "be deprecated" }, ctx);
}

/** deprecated to retired. The stored values are kept: only `purgeRetired` deletes them. */
export async function retirePreference(db: Db, input: PreferenceAddress, ctx: ChangeContext): Promise<LifecycleState> {
  return move(db, input, { to: () => "retired", verb: "retire", what: "be retired" }, ctx);
}

/**
 * One step back: deprecated to public, or retired to deprecated. A retired preference can be restored only within
 * `RESTORE_WINDOW_DAYS` of its retirement (`restore_window_over`).
 */
export async function restorePreference(db: Db, input: PreferenceAddress, ctx: ChangeContext): Promise<LifecycleState> {
  const to = (from: PreferenceState) => (from === "deprecated" ? "public" : from === "retired" ? "deprecated" : null);
  return move(db, input, { to, verb: "restore", what: "be restored" }, ctx);
}

/**
 * The move a call asks for: the target state from the current one, and for a named move its verb. A named move
 * only takes the move with its own verb, so deprecating a retired preference does not restore it.
 */
interface MoveRequest {
  to: (from: PreferenceState) => PreferenceState | null;
  verb?: MoveVerb;
  /** The refused move, for the error message: "be deprecated". */
  what: string;
}

function move(db: Db, input: PreferenceAddress & DeprecateOptions, request: MoveRequest, ctx: ChangeContext): Promise<LifecycleState> {
  return db.transaction(async (tx) => moveIn(tx, input, request, ctx));
}

async function moveIn(tx: Queryable, input: PreferenceAddress & DeprecateOptions, request: MoveRequest, ctx: ChangeContext): Promise<LifecycleState> {
  const what = request.what;
  const t = (ctx.now ?? Date.now)();
  const sunsetAt = input.sunsetAt ?? null;
  const replacedBy = input.replacedBy ?? null;
  if (sunsetAt !== null && (!Number.isSafeInteger(sunsetAt) || sunsetAt <= t)) {
    throw badRequest("sunsetAt is a time in milliseconds later than now", "send a future time, or leave sunsetAt out");
  }

  const project = await getProject(tx, input.project);
  const segment = await getSegment(tx, project.id, input.segment);
  const pref = await getPreferenceRow(tx, segment.id, input.key);
  const from = pref.state;
  const to = request.to(from);
  const allowed = MOVES[from].find((m) => m.to === to && (request.verb === undefined || m.verb === request.verb));
  if (to === null || allowed === undefined) throw invalidTransition(input.key, from, what);
  // Only a retirement is allowed in a retired project or segment: nothing comes back into service there.
  if (to !== "retired") assertActive(project, segment);
  if ((sunsetAt !== null || replacedBy !== null) && to !== "deprecated") {
    throw badRequest("sunsetAt and replacedBy go with a deprecation only", "leave them out of this move");
  }
  if ((sunsetAt !== null || replacedBy !== null) && from !== "public") {
    throw badRequest("sunsetAt and replacedBy are set when a public preference is deprecated, not on a restore", "leave them out of the restore");
  }

  if (from === "draft") {
    const published = await publishDraft(tx, input, ctx, t);
    return { key: input.key, state: "public", deprecatedAt: null, sunsetAt: null, replacedBy: null, retiredAt: null, definitionVersion: published.definitionVersion };
  }

  if (from === "retired" && pref.retired_at !== null && t - pref.retired_at > RESTORE_WINDOW_DAYS * DAY_MS) {
    throw new PrefbaseError({
      code: "restore_window_over",
      status: 409,
      message: `${input.key}: the preference was retired more than ${RESTORE_WINDOW_DAYS} days ago, so it can no longer be restored`,
      hint: "create a new preference instead",
      key: input.key,
      expected: `a restore within ${RESTORE_WINDOW_DAYS} days of the retirement`,
    });
  }

  // A restore serves the preference's function source again, so it needs a person, like a publish.
  const current = allowed.verb === "restore" && pref.current_version !== null ? await loadVersion(tx, pref.id, pref.current_version) : null;
  if (current !== null) requireInteractive(ctx, current.definition, input.key);
  const functions = current === null ? undefined : functionHashes(current.definition);

  const replacementId = replacedBy === null ? null : await replacementIdOf(tx, project.id, pref, replacedBy);
  const next = { deprecated_at: pref.deprecated_at, sunset_at: pref.sunset_at, replaced_by: pref.replaced_by, retired_at: pref.retired_at };
  if (from === "public" && to === "deprecated") Object.assign(next, { deprecated_at: t, sunset_at: sunsetAt, replaced_by: replacementId });
  else if (from === "deprecated" && to === "retired") next.retired_at = t;
  else if (from === "deprecated" && to === "public") Object.assign(next, { deprecated_at: null, sunset_at: null, replaced_by: null });
  else if (from === "retired" && to === "deprecated") next.retired_at = null;

  // The state check is part of the UPDATE, so two moves at the same time cannot both succeed.
  const { changes } = await tx.run(
    "UPDATE preference SET state = ?, deprecated_at = ?, sunset_at = ?, replaced_by = ?, retired_at = ?, updated_at = ? WHERE id = ? AND state = ?",
    [to, next.deprecated_at, next.sunset_at, next.replaced_by, next.retired_at, t, pref.id, from],
  );
  if (changes === 0) {
    const now = await getPreferenceRow(tx, segment.id, input.key);
    throw invalidTransition(input.key, now.state, what);
  }
  const definitionVersion = await bumpDefinitionVersion(tx, project.id, t);
  const verb = allowed.verb;
  const before = await describe(tx, from, pref);
  const after = await describe(tx, to, { ...pref, ...next });
  await writeAudit(tx, {
    actor: ctx.actor,
    action: `preference.${verb}`,
    projectId: project.id,
    targetKind: "preference",
    targetId: pref.id,
    before: { segment: segment.key, key: input.key, ...before },
    after: { segment: segment.key, key: input.key, ...after, definitionVersion, ...(functions !== undefined ? { functions } : {}) },
    at: t,
    planHash: ctx.planHash,
  });
  return { key: input.key, ...after, definitionVersion };
}

type Lifecycle = Omit<LifecycleState, "key" | "definitionVersion">;

async function describe(q: Queryable, state: PreferenceState, row: Pick<PreferenceRow, "deprecated_at" | "sunset_at" | "replaced_by" | "retired_at">): Promise<Lifecycle> {
  return {
    state,
    deprecatedAt: row.deprecated_at,
    sunsetAt: row.sunset_at,
    replacedBy: row.replaced_by === null ? null : await addressOf(q, row.replaced_by),
    retiredAt: row.retired_at,
  };
}

/** The segment and key of a preference, by id. */
async function addressOf(q: Queryable, preferenceId: string): Promise<{ segment: string; key: string } | null> {
  const [row] = await q.query<{ segment: string; key: string }>(
    "SELECT s.key AS segment, p.key FROM preference p JOIN segment s ON s.id = p.segment_id WHERE p.id = ?",
    [preferenceId],
  );
  return row ?? null;
}

/** The id of the replacement: a preference of the same project that is not the deprecated one. */
async function replacementIdOf(q: Queryable, projectId: string, pref: PreferenceRow, replacedBy: { segment: string; key: string }): Promise<string> {
  const [row] = await q.query<{ id: string }>(
    "SELECT p.id FROM preference p JOIN segment s ON s.id = p.segment_id WHERE s.project_id = ? AND s.key = ? AND p.key = ?",
    [projectId, replacedBy.segment, replacedBy.key],
  );
  if (!row) {
    throw new PrefbaseError({
      code: "preference_not_found",
      status: 404,
      message: "replacedBy names no preference of this project",
      hint: "name the replacement by its segment and key, in the same project",
      key: replacedBy.key,
    });
  }
  if (row.id === pref.id) throw badRequest("a preference cannot replace itself", "name another preference in replacedBy, or leave it out");
  return row.id;
}

function badRequest(message: string, hint: string): PrefbaseError {
  return new PrefbaseError({ code: "invalid_request", status: 400, message, hint });
}
