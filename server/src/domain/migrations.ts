import { createHash } from "node:crypto";
import { uuidv7 } from "../db/ids.js";
import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { classifyChange } from "./classify.js";
import { convertValue, parseConverter, type Conversion, type Converter, type Outcome } from "./converters.js";
import { PrefbaseError } from "./errors.js";
import { canonicalJson } from "./etag.js";
import { forAudit, requireInteractive } from "./functions.js";
import { cut } from "./impact.js";
import { DAY_MS, movePreferenceIn, type PreferenceAddress } from "./lifecycle.js";
import {
  DEFINITION_INSERT_COLUMNS,
  definitionFromRow,
  definitionRowValues,
  getPreferenceRow,
  getProject,
  getSegment,
  loadVersion,
  type DefinitionColumns,
  type PreferenceRow,
} from "./lookup.js";
import { publishRevisionIn } from "./revisions.js";
import { invalidTransition } from "./states.js";
import { bumpDefinitionVersion, lockSegmentValues, writeValue } from "./steps.js";
import type { ChangeContext, PreferenceDefinition } from "./types.js";

/** How long a migration's undo copies are kept, in days. Then `expireUndoCopies` deletes them, and the run cannot be undone. */
export const UNDO_DAYS = 30;
const MAX_SAMPLES = 3;

export interface ConversionCounts {
  /** Every stored value the run reads. */
  total: number;
  converted: number;
  unchanged: number;
  defaulted: number;
  dropped: number;
  /** onFail `abort` and the value cannot fit: the real run refuses with `convert_failed`. */
  failed: number;
}

/** A stored value before and after, as JSON text cut to 200 code points. `after` is what a reader gets. No user id. */
export interface ConversionSample {
  before: string;
  after: string;
  outcome: Outcome;
}

/** A migration's dry run, or its result. The real run needs `planHash` as `confirm`. */
export interface MigrationPlan {
  dryRun: boolean;
  key: string;
  /** The version that serves now. */
  fromVersion: number;
  /** The pending revision that the run publishes. */
  toVersion: number;
  converter: Converter;
  counts: ConversionCounts;
  /** Up to three, changed values first. */
  samples: ConversionSample[];
  /** SHA-256 (hex) of the stored values, the definitions and the converter. A write of the preference changes it. */
  planHash: string;
  /** The real run: the `migration_run` id and the project's definition_version after it. */
  runId?: string;
  definitionVersion?: number;
}

export interface UndoPlan {
  dryRun: boolean;
  key: string;
  runId: string;
  /** The version the migration published. It serves now. */
  fromVersion: number;
  /** The new version the undo publishes, with the definition of `restoresVersion`. Versions only go forward. */
  toVersion: number;
  restoresVersion: number;
  /** `kept`: values that a write changed after the migration. The undo leaves them as they are. */
  counts: { restored: number; kept: number };
  /** When the undo copies expire. */
  expiresAt: number;
  planHash: string;
  definitionVersion?: number;
}

export interface ReplacePlan {
  dryRun: boolean;
  from: { segment: string; key: string };
  to: { segment: string; key: string };
  converter: Converter;
  sunsetAt: number;
  /** `skipped`: owners that already have a value of the new preference. A seed never overwrites one. */
  counts: ConversionCounts & { skipped: number };
  samples: ConversionSample[];
  planHash: string;
  runId?: string;
  definitionVersion?: number;
}

export interface MigrationInfo {
  id: string;
  kind: "in_place" | "replace";
  state: "running" | "done" | "failed" | "undone";
  fromVersion: number;
  toVersion: number;
  converter: unknown;
  counts: { converted: number; defaulted: number; dropped: number; failed: number };
  /** A replace: the preference that took over. */
  replacedBy: { segment: string; key: string } | null;
  startedBy: string;
  startedAt: number;
  finishedAt: number | null;
  undoneAt: number | null;
  /** A done in-place run: when its undo copies expire. Else null. */
  undoUntil: number | null;
}

/** One preference that a replace took over: where its writes go, and how they convert. */
export interface Forward {
  targetId: string;
  targetKey: string;
  targetSegmentId: string;
  version: number;
  definition: PreferenceDefinition;
  converter: Converter;
}

interface ValueRow {
  id: string;
  app_user_id: string | null;
  value_json: string;
  checked_version: number;
  updated_at: number;
}

interface Converted {
  row: ValueRow;
  result: Conversion;
}

// ---- In-place migration ------------------------------------------------------------------------------------------

/**
 * Converts every stored value of a preference to `to` and hashes what the result depends on. Writes nothing. The
 * definition plan uses it for a `migrate` block, and the migration route through `planInPlace`.
 */
export async function planValues(
  q: Queryable,
  input: { preferenceId: string; fromVersion: number; to: PreferenceDefinition; converter: Converter },
): Promise<{ converted: Converted[]; counts: ConversionCounts; samples: ConversionSample[]; planHash: string }> {
  const rows = await valueRows(q, input.preferenceId);
  const header = { kind: "in_place", preference: input.preferenceId, fromVersion: input.fromVersion, toVersion: input.fromVersion + 1, definition: input.to, converter: input.converter };
  return { ...convertRows(rows, input.converter, input.to), planHash: hashOf(header, rows.map((r) => [r.id, r.value_json])) };
}

/**
 * Migrates the stored values of a preference to its pending revision, then publishes the revision.
 * - Without `confirm`: the dry run. It writes nothing and answers the plan with its `planHash`.
 * - With `confirm`: the real run, in three steps. (1) In its own transaction: plan again, refuse a hash that is not
 *   `confirm` (`plan_changed`), and commit a `running` row: until the run ends, a write of the preference answers 409
 *   `migration_in_progress`. (2) In one transaction: rewrite the values, keep the old ones in `migration_undo` for
 *   `UNDO_DAYS`, publish the revision and mark the run `done`. (3) On any failure: mark the run `failed`.
 * `converter` replaces the one the pending revision holds. `onLocked` is for tests: it runs between steps 1 and 2.
 */
export async function migratePreference(
  db: Db,
  input: PreferenceAddress & { converter?: unknown; confirm?: string; onLocked?: () => Promise<void> },
  ctx: ChangeContext,
): Promise<MigrationPlan> {
  const confirm = input.confirm;
  if (confirm === undefined) return { dryRun: true, ...(await planInPlace(db, input)).plan };
  const runId = await db.transaction(async (tx) => {
    await lockValuesOf(tx, input);
    const p = await planInPlace(tx, input);
    if (p.plan.planHash !== confirm) throw planChanged();
    if (p.plan.counts.failed > 0) throw convertFailed(input.key, p.plan.counts.failed);
    requireInteractive(ctx, p.to, input.key);
    return insertRun(tx, { key: input.key, preferenceId: p.pref.id, targetId: null, kind: "in_place", plan: p.plan, state: "running" }, ctx);
  });
  try {
    await input.onLocked?.();
    return await db.transaction((tx) => migrateIn(tx, input, { planHash: confirm, runId }, ctx));
  } catch (err) {
    await db.run("UPDATE migration_run SET state = 'failed', finished_at = ? WHERE id = ? AND state = 'running'", [(ctx.now ?? Date.now)(), runId]);
    throw err;
  }
}

/**
 * The rewrite and the publish of a migration, inside the caller's transaction: the real run's second step, and a
 * definition apply's `migrate` block. Without `runId` it makes its own run row. It refuses a plan whose hash is not
 * `planHash`.
 */
export async function migrateIn(tx: Queryable, input: PreferenceAddress & { converter?: unknown }, run: { planHash: string; runId?: string }, ctx: ChangeContext): Promise<MigrationPlan> {
  const t = (ctx.now ?? Date.now)();
  const p = await planInPlace(tx, input);
  if (p.plan.planHash !== run.planHash) throw planChanged();
  if (p.plan.counts.failed > 0) throw convertFailed(input.key, p.plan.counts.failed);
  requireInteractive(ctx, p.to, input.key);
  const runId = run.runId ?? (await insertRun(tx, { key: input.key, preferenceId: p.pref.id, targetId: null, kind: "in_place", plan: p.plan, state: "running" }, ctx));
  const { toVersion } = p.plan;
  for (const { row, result } of p.converted) {
    if (result.outcome === "unchanged") continue;
    await tx.run(
      "INSERT INTO migration_undo (id, migration_run_id, preference_id, app_user_id, old_value_json, old_version, expires_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [uuidv7(t), runId, p.pref.id, row.app_user_id, row.value_json, row.checked_version, t + UNDO_DAYS * DAY_MS, result.value === undefined ? 1 : 0],
    );
    if (result.value === undefined) await tx.run("DELETE FROM value WHERE id = ?", [row.id]);
    else await tx.run("UPDATE value SET value_json = ?, checked_version = ?, updated_at = ? WHERE id = ?", [JSON.stringify(result.value), toVersion, t, row.id]);
  }
  await tx.run("UPDATE value SET checked_version = ? WHERE preference_id = ?", [toVersion, p.pref.id]);
  // The published version keeps its converter: the export writes it as the file's migrate block.
  await tx.run("UPDATE preference_version SET converter_json = ? WHERE preference_id = ? AND version = ?", [JSON.stringify(p.converter), p.pref.id, toVersion]);
  const published = await publishRevisionIn(tx, input, ctx, { migrationRunId: runId });
  const c = p.plan.counts;
  const { changes } = await tx.run(
    "UPDATE migration_run SET state = 'done', converted_count = ?, defaulted_count = ?, dropped_count = ?, failed_count = ?, finished_at = ? WHERE id = ? AND state = 'running'",
    [c.converted, c.defaulted, c.dropped, c.failed, t, runId],
  );
  // A boot marks a run left running as failed. A run that a second process marked failed meanwhile rolls back.
  if (changes !== 1) throw new Error("the migration run is no longer running");
  await writeAudit(tx, {
    actor: ctx.actor,
    action: "preference.migrate",
    projectId: p.projectId,
    targetKind: "preference",
    targetId: p.pref.id,
    after: { segment: input.segment, key: input.key, runId, fromVersion: p.plan.fromVersion, toVersion, converter: p.converter, counts: c, migrationHash: p.plan.planHash, definitionVersion: published.definitionVersion },
    at: t,
    planHash: ctx.planHash,
  });
  return { dryRun: false, ...p.plan, runId, definitionVersion: published.definitionVersion };
}

interface InPlace {
  projectId: string;
  pref: PreferenceRow;
  to: PreferenceDefinition;
  converter: Converter;
  converted: Converted[];
  plan: Omit<MigrationPlan, "dryRun">;
}

/** The plan of an in-place migration to the pending revision. Read-only. */
async function planInPlace(q: Queryable, input: PreferenceAddress & { converter?: unknown }): Promise<InPlace> {
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const pref = await getPreferenceRow(q, segment.id, input.key);
  if (pref.state === "retired") throw retired(input.key);
  if (pref.current_version === null) throw noPending(input.key);
  const fromVersion = pref.current_version;
  const [pending] = await q.query<DefinitionColumns & { published_at: number | null; converter_json: string | null }>(
    `SELECT type, element_json, nullable, default_json, constraints_json, description, functions_json, published_at, converter_json
       FROM preference_version WHERE preference_id = ? AND version = ?`,
    [pref.id, fromVersion + 1],
  );
  if (pending === undefined || pending.published_at !== null) throw noPending(input.key);
  const current = await loadVersion(q, pref.id, fromVersion);
  if (current === null) throw new Error("current version row missing");
  const to = definitionFromRow(pending);
  const change = classifyChange(current.definition, to);
  if (change.class !== "migrating") {
    throw new PrefbaseError({
      code: "invalid_request",
      status: 400,
      message: `${input.key}: a ${change.class} change needs no migration`,
      hint: "publish the pending revision: it changes no stored value",
      key: input.key,
    });
  }
  const raw = input.converter ?? (pending.converter_json === null ? undefined : (JSON.parse(pending.converter_json) as unknown));
  const converter = parseConverter(raw, current.definition, to, input.key);
  const planned = await planValues(q, { preferenceId: pref.id, fromVersion, to, converter });
  return {
    projectId: project.id,
    pref,
    to,
    converter,
    converted: planned.converted,
    plan: { key: input.key, fromVersion, toVersion: fromVersion + 1, converter, counts: planned.counts, samples: planned.samples, planHash: planned.planHash },
  };
}

// ---- Undo --------------------------------------------------------------------------------------------------------

/**
 * Undoes the latest migration of a preference: the old values come back, and the old definition is published again
 * as a new version (versions only go forward). A value that a write changed after the migration stays as it is.
 * Without `confirm` it is a dry run. With it, one transaction that refuses a hash that is not `confirm`
 * (`plan_changed`). It refuses when a version was published after the migration (`migration_not_undoable`), when the
 * copies expired (`undo_expired`) and while a revision is pending (`revision_pending`).
 */
export async function undoMigration(db: Db, input: PreferenceAddress & { confirm?: string }, ctx: ChangeContext): Promise<UndoPlan> {
  const now = ctx.now ?? Date.now;
  const confirm = input.confirm;
  if (confirm === undefined) return { dryRun: true, ...(await planUndo(db, input, now())).plan };
  return db.transaction(async (tx) => {
    const t = now();
    await lockValuesOf(tx, input);
    const u = await planUndo(tx, input, t);
    if (u.plan.planHash !== confirm) throw planChanged();
    requireInteractive(ctx, u.old, input.key);
    const version = u.plan.toVersion;
    await tx.run(
      `INSERT INTO preference_version (preference_id, version, ${DEFINITION_INSERT_COLUMNS}, note, created_by, created_at, published_by, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [u.pref.id, version, ...definitionRowValues(u.old), `undo of migration ${u.plan.runId}`, ctx.actor, t, ctx.actor, t],
    );
    const { changes } = await tx.run("UPDATE preference SET current_version = ?, updated_at = ? WHERE id = ? AND current_version = ? AND state IN ('public', 'deprecated')", [
      version,
      t,
      u.pref.id,
      u.plan.fromVersion,
    ]);
    if (changes === 0) throw notUndoable(input.key);
    const definitionVersion = await bumpDefinitionVersion(tx, u.projectId, t);
    for (const copy of u.restore) await writeValue(tx, { preferenceId: u.pref.id, appUserId: copy.app_user_id, json: copy.old_value_json, version, at: t });
    await tx.run("DELETE FROM migration_undo WHERE migration_run_id = ?", [u.plan.runId]);
    await tx.run("UPDATE migration_run SET state = 'undone', undone_at = ? WHERE id = ? AND state = 'done'", [t, u.plan.runId]);
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "preference.migration.undo",
      projectId: u.projectId,
      targetKind: "preference",
      targetId: u.pref.id,
      before: { segment: input.segment, key: input.key, version: u.plan.fromVersion, definition: forAudit(u.current) },
      after: { segment: input.segment, key: input.key, version, definition: forAudit(u.old), runId: u.plan.runId, counts: u.plan.counts, definitionVersion },
      at: t,
    });
    return { ...u.plan, dryRun: false, definitionVersion };
  });
}

interface UndoCopy {
  app_user_id: string | null;
  old_value_json: string;
  deleted: number;
}

async function planUndo(
  q: Queryable,
  input: PreferenceAddress,
  now: number,
): Promise<{ projectId: string; pref: PreferenceRow; current: PreferenceDefinition; old: PreferenceDefinition; restore: UndoCopy[]; plan: Omit<UndoPlan, "dryRun"> }> {
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const pref = await getPreferenceRow(q, segment.id, input.key);
  if (pref.state === "retired") throw retired(input.key);
  const [run] = await q.query<{ id: string; from_version: number; to_version: number; finished_at: number | null }>(
    "SELECT id, from_version, to_version, finished_at FROM migration_run WHERE preference_id = ? AND kind = 'in_place' AND state = 'done' ORDER BY started_at DESC, id DESC LIMIT 1",
    [pref.id],
  );
  if (run === undefined) {
    throw new PrefbaseError({ code: "migration_not_found", status: 404, message: `${input.key}: the preference has no migration to undo`, hint: "list its migrations: an undone one cannot be undone again", key: input.key });
  }
  if (pref.current_version !== run.to_version) throw notUndoable(input.key);
  const finishedAt = run.finished_at ?? 0;
  const expiresAt = finishedAt + UNDO_DAYS * DAY_MS;
  if (now >= expiresAt) {
    throw new PrefbaseError({
      code: "undo_expired",
      status: 410,
      message: `${input.key}: the migration's undo copies were kept for ${UNDO_DAYS} days, and that time is over`,
      hint: "make a revision with the old definition and migrate the values back with a converter",
      key: input.key,
    });
  }
  const pending = await loadVersion(q, pref.id, run.to_version + 1);
  if (pending !== null) {
    throw new PrefbaseError({ code: "revision_pending", status: 409, message: `${input.key}: the preference has a pending revision`, hint: "discard the pending revision first", key: input.key });
  }
  const current = await loadVersion(q, pref.id, run.to_version);
  const old = await loadVersion(q, pref.id, run.from_version);
  if (current === null || old === null) throw new Error("a migrated version row is missing");
  const copies = await q.query<UndoCopy & { id: string }>("SELECT id, app_user_id, old_value_json, deleted FROM migration_undo WHERE migration_run_id = ? ORDER BY id", [run.id]);
  const rows = await valueRows(q, pref.id);
  const byOwner = new Map(rows.map((r) => [r.app_user_id ?? "", r]));
  // A copy comes back unless a write changed the value after the run: a value where the run deleted one, an unset
  // where the run rewrote one, or a newer write.
  const restore = copies.filter((c) => {
    const live = byOwner.get(c.app_user_id ?? "");
    return Number(c.deleted) === 1 ? live === undefined : live !== undefined && live.updated_at <= finishedAt;
  });
  const lines = [...copies.map((c) => ["copy", c.id, c.app_user_id, c.old_value_json, Number(c.deleted)]), ...rows.map((r) => ["value", r.id, r.app_user_id, r.value_json, r.updated_at])];
  return {
    projectId: project.id,
    pref,
    current: current.definition,
    old: old.definition,
    restore,
    plan: {
      key: input.key,
      runId: run.id,
      fromVersion: run.to_version,
      toVersion: run.to_version + 1,
      restoresVersion: run.from_version,
      counts: { restored: restore.length, kept: copies.length - restore.length },
      expiresAt,
      planHash: hashOf({ kind: "undo", run: run.id, preference: pref.id, version: run.to_version }, lines),
    },
  };
}

// ---- Replace -----------------------------------------------------------------------------------------------------

/**
 * A public preference of the same project and scope (`by`) takes over from this public one. The converter (default:
 * keep each value that fits, drop the rest) seeds `by` once, for each owner that has no value of it yet. This one is
 * deprecated with `replacedBy` and `sunsetAt`. Until it is retired, a write of it is converted forward into `by`
 * (`loadForwards`). The sync never runs backward. Without `confirm` it is a dry run.
 */
export async function replacePreference(
  db: Db,
  input: PreferenceAddress & { by: { segment: string; key: string }; converter?: unknown; sunsetAt: number; confirm?: string },
  ctx: ChangeContext,
): Promise<ReplacePlan> {
  const now = ctx.now ?? Date.now;
  const confirm = input.confirm;
  if (confirm === undefined) return { dryRun: true, ...(await planReplace(db, input, now())).plan };
  return db.transaction(async (tx) => {
    const t = now();
    const project = await getProject(tx, input.project);
    const segments = [await getSegment(tx, project.id, input.segment), await getSegment(tx, project.id, input.by.segment)];
    await lockSegmentValues(tx, segments.map((s) => s.id), "exclusive");
    const r = await planReplace(tx, input, t);
    if (r.plan.planHash !== confirm) throw planChanged();
    if (r.plan.counts.failed > 0) throw convertFailed(input.key, r.plan.counts.failed);
    await refuseRunning(tx, new Map([[r.pref.id, input.key], [r.target.id, input.by.key]]));
    for (const { row, result } of r.converted) {
      if (result.value === undefined) continue;
      await writeValue(tx, { preferenceId: r.target.id, appUserId: row.app_user_id, json: JSON.stringify(result.value), version: r.toVersion, at: t, overwrite: false });
    }
    const moved = await movePreferenceIn(tx, { project: input.project, segment: input.segment, key: input.key, to: "deprecated", sunsetAt: input.sunsetAt, replacedBy: input.by }, ctx);
    const runId = await insertRun(
      tx,
      {
        key: input.key,
        preferenceId: r.pref.id,
        targetId: r.target.id,
        kind: "replace",
        plan: { fromVersion: r.fromVersion, toVersion: r.toVersion, converter: r.plan.converter, counts: r.plan.counts, planHash: r.plan.planHash },
        state: "done",
      },
      ctx,
    );
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "preference.replace",
      projectId: project.id,
      targetKind: "preference",
      targetId: r.pref.id,
      after: { from: r.plan.from, to: r.plan.to, runId, converter: r.plan.converter, sunsetAt: input.sunsetAt, counts: r.plan.counts, migrationHash: r.plan.planHash },
      at: t,
    });
    return { ...r.plan, dryRun: false, runId, definitionVersion: moved.definitionVersion };
  });
}

async function planReplace(
  q: Queryable,
  input: PreferenceAddress & { by: { segment: string; key: string }; converter?: unknown; sunsetAt: number },
  now: number,
): Promise<{ pref: PreferenceRow; target: PreferenceRow; fromVersion: number; toVersion: number; converted: Converted[]; plan: Omit<ReplacePlan, "dryRun"> }> {
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const pref = await getPreferenceRow(q, segment.id, input.key);
  if (pref.state !== "public") throw invalidTransition(input.key, pref.state, "be replaced: only a public preference can");
  const targetSegment = await getSegment(q, project.id, input.by.segment);
  const target = await getPreferenceRow(q, targetSegment.id, input.by.key);
  const bad = (message: string, hint: string) => new PrefbaseError({ code: "invalid_request", status: 400, message: `${input.key}: ${message}`, hint, key: input.key });
  if (target.id === pref.id) throw bad("a preference cannot replace itself", "name another preference in by");
  if (target.state !== "public") {
    throw new PrefbaseError({
      code: "invalid_transition",
      status: 409,
      message: `${input.by.key}: the replacement must be public, and it is ${target.state}`,
      hint: "publish the replacement first: a person publishes function source in the admin UI",
      key: input.by.key,
    });
  }
  if (targetSegment.scope !== segment.scope) {
    throw bad(`a replace keeps the scope, and ${input.segment} is ${segment.scope} while ${input.by.segment} is ${targetSegment.scope}`, "name a replacement in a segment of the same scope");
  }
  if (!Number.isSafeInteger(input.sunsetAt) || input.sunsetAt <= now) throw bad("sunsetAt is a time in milliseconds later than now", "send the planned retirement of the old preference");
  const fromVersion = pref.current_version ?? 0;
  const toVersion = target.current_version ?? 0;
  const from = await loadVersion(q, pref.id, fromVersion);
  const to = await loadVersion(q, target.id, toVersion);
  if (from === null || to === null) throw new Error("a current version row is missing");
  const converter = parseConverter(input.converter ?? { kind: "default", onFail: "drop" }, from.definition, to.definition, input.key);
  const rows = await valueRows(q, pref.id);
  const owners = new Set((await q.query<{ app_user_id: string | null }>("SELECT app_user_id FROM value WHERE preference_id = ?", [target.id])).map((r) => r.app_user_id ?? ""));
  const seeds = rows.filter((r) => !owners.has(r.app_user_id ?? ""));
  const { converted, counts, samples } = convertRows(seeds, converter, to.definition);
  const header = { kind: "replace", from: pref.id, to: target.id, fromVersion, toVersion, converter, sunsetAt: input.sunsetAt };
  const lines = [...rows.map((r) => ["value", r.id, r.value_json]), ...[...owners].sort().map((o) => ["target", o])];
  return {
    pref,
    target,
    fromVersion,
    toVersion,
    converted,
    plan: {
      from: { segment: input.segment, key: input.key },
      to: { segment: input.by.segment, key: input.by.key },
      converter,
      sunsetAt: input.sunsetAt,
      counts: { ...counts, total: rows.length, skipped: rows.length - seeds.length },
      samples,
      planHash: hashOf(header, lines),
    },
  };
}

/**
 * The forward of each preference that a replace took over: while it is deprecated with that `replacedBy` and the
 * replacement is served, a write of it also writes the replacement, converted. Keyed by the old preference's id.
 */
export async function loadForwards(q: Queryable, preferenceIds: readonly string[]): Promise<Map<string, Forward>> {
  const out = new Map<string, Forward>();
  if (preferenceIds.length === 0) return out;
  const rows = await q.query<DefinitionColumns & { from_id: string; converter_json: string; target_id: string; target_key: string; segment_id: string; version: number }>(
    `SELECT r.preference_id AS from_id, r.converter_json, t.id AS target_id, t.key AS target_key, t.segment_id, v.version,
            v.type, v.element_json, v.nullable, v.default_json, v.constraints_json, v.description, v.functions_json
       FROM migration_run r
       JOIN preference p ON p.id = r.preference_id AND p.replaced_by = r.target_preference_id
       JOIN preference t ON t.id = r.target_preference_id AND t.state IN ('public', 'deprecated')
       JOIN preference_version v ON v.preference_id = t.id AND v.version = t.current_version
      WHERE r.kind = 'replace' AND r.state = 'done' AND r.preference_id IN (${preferenceIds.map(() => "?").join(", ")})
      ORDER BY r.started_at DESC, r.id DESC`,
    [...preferenceIds],
  );
  for (const row of rows) {
    if (out.has(row.from_id)) continue;
    out.set(row.from_id, {
      targetId: row.target_id,
      targetKey: row.target_key,
      targetSegmentId: row.segment_id,
      version: row.version,
      definition: definitionFromRow(row),
      converter: JSON.parse(row.converter_json) as Converter,
    });
  }
  return out;
}

// ---- Shared ------------------------------------------------------------------------------------------------------

/** Refuses a write while a migration of one of these preferences runs: 409 `migration_in_progress`. Keys by preference id. */
export async function refuseRunning(q: Queryable, keyOf: ReadonlyMap<string, string>): Promise<void> {
  const ids = [...keyOf.keys()];
  if (ids.length === 0) return;
  const [row] = await q.query<{ preference_id: string }>(
    `SELECT preference_id FROM migration_run WHERE state = 'running' AND preference_id IN (${ids.map(() => "?").join(", ")}) LIMIT 1`,
    ids,
  );
  if (row !== undefined) throw migrationInProgress(keyOf.get(row.preference_id) ?? "");
}

export function migrationInProgress(key: string): PrefbaseError {
  return new PrefbaseError({
    code: "migration_in_progress",
    status: 409,
    message: `${key}: a migration of this preference's stored values is running`,
    hint: "retry the write when the migration ends: it rewrites the values and publishes the new version in one step",
    key,
  });
}

/** A forwarded write that cannot convert, and the replace's converter says abort: 422 `convert_failed`. */
export function forwardFailed(key: string, targetKey: string): PrefbaseError {
  return new PrefbaseError({
    code: "convert_failed",
    status: 422,
    message: `${key}: the value cannot be converted to ${targetKey}, which replaces this preference, and the converter says abort`,
    hint: `write a value that converts, or write ${targetKey} itself`,
    key,
  });
}

/** The runs of a preference, the newest first: its own migrations and the replace that took it over. */
export async function listMigrations(q: Queryable, input: PreferenceAddress): Promise<MigrationInfo[]> {
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const pref = await getPreferenceRow(q, segment.id, input.key);
  const rows = await q.query<{
    id: string;
    kind: MigrationInfo["kind"];
    state: MigrationInfo["state"];
    from_version: number;
    to_version: number;
    converter_json: string;
    converted_count: number;
    defaulted_count: number;
    dropped_count: number;
    failed_count: number;
    target_segment: string | null;
    target_key: string | null;
    started_by: string;
    started_at: number;
    finished_at: number | null;
    undone_at: number | null;
  }>(
    `SELECT r.id, r.kind, r.state, r.from_version, r.to_version, r.converter_json, r.converted_count, r.defaulted_count, r.dropped_count,
            r.failed_count, s.key AS target_segment, t.key AS target_key, r.started_by, r.started_at, r.finished_at, r.undone_at
       FROM migration_run r LEFT JOIN preference t ON t.id = r.target_preference_id LEFT JOIN segment s ON s.id = t.segment_id
      WHERE r.preference_id = ? ORDER BY r.started_at DESC, r.id DESC`,
    [pref.id],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    state: r.state,
    fromVersion: r.from_version,
    toVersion: r.to_version,
    converter: JSON.parse(r.converter_json) as unknown,
    counts: { converted: r.converted_count, defaulted: r.defaulted_count, dropped: r.dropped_count, failed: r.failed_count },
    replacedBy: r.target_segment !== null && r.target_key !== null ? { segment: r.target_segment, key: r.target_key } : null,
    startedBy: r.started_by,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    undoneAt: r.undone_at,
    undoUntil: r.kind === "in_place" && r.state === "done" && r.finished_at !== null ? r.finished_at + UNDO_DAYS * DAY_MS : null,
  }));
}

/**
 * Marks every run left `running` as failed, so its preference takes writes again. The boot calls it: a run that a
 * stopped process left between its lock and its end would lock its preference until then.
 * shortcut: with two server processes on one Postgres, a boot also fails the other process's live run. That run then
 * rolls back (its end checks the state), so no data is lost. Upgrade to a lease time when Prefbase runs more than one process.
 */
export async function failStaleRuns(q: Queryable, now: () => number = Date.now): Promise<number> {
  return (await q.run("UPDATE migration_run SET state = 'failed', finished_at = ? WHERE state = 'running'", [now()])).changes;
}

/** Takes the exclusive values lock of the preference's segment ("lockSegmentValues"). */
async function lockValuesOf(tx: Queryable, input: PreferenceAddress): Promise<void> {
  const project = await getProject(tx, input.project);
  const segment = await getSegment(tx, project.id, input.segment);
  await lockSegmentValues(tx, [segment.id], "exclusive");
}

async function insertRun(
  tx: Queryable,
  r: {
    key: string;
    preferenceId: string;
    targetId: string | null;
    kind: "in_place" | "replace";
    plan: { fromVersion: number; toVersion: number; converter: Converter; planHash: string; counts: ConversionCounts };
    state: "running" | "done";
  },
  ctx: ChangeContext,
): Promise<string> {
  const t = (ctx.now ?? Date.now)();
  const id = uuidv7(t);
  const c = r.plan.counts;
  const done = r.state === "done";
  const { changes } = await tx.run(
    `INSERT INTO migration_run (id, preference_id, target_preference_id, kind, from_version, to_version, converter_json, plan_hash, state,
                                converted_count, defaulted_count, dropped_count, failed_count, started_by, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (preference_id) WHERE state = 'running' DO NOTHING`,
    [
      id,
      r.preferenceId,
      r.targetId,
      r.kind,
      r.plan.fromVersion,
      r.plan.toVersion,
      JSON.stringify(r.plan.converter),
      r.plan.planHash,
      r.state,
      done ? c.converted + c.unchanged : 0,
      done ? c.defaulted : 0,
      done ? c.dropped : 0,
      done ? c.failed : 0,
      ctx.actor,
      t,
      done ? t : null,
    ],
  );
  // The unique index of running rows is the lock: a second run of the same preference finds it taken.
  if (changes === 0) throw migrationInProgress(r.key);
  return id;
}

async function valueRows(q: Queryable, preferenceId: string): Promise<ValueRow[]> {
  return q.query<ValueRow>("SELECT id, app_user_id, value_json, checked_version, updated_at FROM value WHERE preference_id = ? ORDER BY id", [preferenceId]);
}

function convertRows(rows: ValueRow[], converter: Converter, to: PreferenceDefinition): { converted: Converted[]; counts: ConversionCounts; samples: ConversionSample[] } {
  const counts: ConversionCounts = { total: rows.length, converted: 0, unchanged: 0, defaulted: 0, dropped: 0, failed: 0 };
  const converted = rows.map((row) => ({ row, result: convertValue(converter, row.value_json, to) }));
  for (const c of converted) counts[c.result.outcome] += 1;
  const ordered = [...converted.filter((c) => c.result.outcome !== "unchanged"), ...converted.filter((c) => c.result.outcome === "unchanged")];
  const samples = ordered.slice(0, MAX_SAMPLES).map(({ row, result }) => ({
    before: cut(row.value_json),
    after: cut(result.outcome === "failed" ? row.value_json : JSON.stringify(result.value ?? to.default)),
    outcome: result.outcome,
  }));
  return { converted, counts, samples };
}

/** SHA-256 (hex) of the canonical JSON of `header`, then one JSON line per row. */
function hashOf(header: unknown, lines: readonly unknown[][]): string {
  const h = createHash("sha256").update(canonicalJson(header));
  for (const line of lines) h.update(`\n${JSON.stringify(line)}`);
  return h.digest("hex");
}

function planChanged(): PrefbaseError {
  return new PrefbaseError({
    code: "plan_changed",
    status: 409,
    message: "the plan hash does not match: the stored values, the definitions or the converter changed since the dry run, or confirm is not its planHash",
    hint: "run the dry run again (leave confirm out), read it, then send its planHash as confirm",
    expected: "the planHash of a dry run with the same converter",
  });
}

function convertFailed(key: string, failed: number): PrefbaseError {
  return new PrefbaseError({
    code: "convert_failed",
    status: 422,
    message: `${key}: ${failed} stored value${failed === 1 ? "" : "s"} cannot be converted, and the converter's onFail is abort`,
    hint: 'choose onFail "default" (the reader gets the new default) or "drop", or another converter',
    key,
  });
}

function notUndoable(key: string): PrefbaseError {
  return new PrefbaseError({
    code: "migration_not_undoable",
    status: 409,
    message: `${key}: a version was published after the migration, so the migration cannot be undone`,
    hint: "make a revision with the old definition, and migrate the values with a converter",
    key,
  });
}

function noPending(key: string): PrefbaseError {
  return new PrefbaseError({ code: "no_pending_revision", status: 404, message: `${key}: the preference has no pending revision`, hint: "create a revision first", key });
}

function retired(key: string): PrefbaseError {
  return new PrefbaseError({ code: "preference_retired", status: 410, message: `${key}: the preference is retired`, hint: "restore the preference first", key });
}
