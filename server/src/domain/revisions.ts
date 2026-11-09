import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { classifyChange, convertersFor, type ChangeClass } from "./classify.js";
import { parseConverter, type Converter } from "./converters.js";
import { normalise } from "./definitions.js";
import { PrefbaseError } from "./errors.js";
import { canonicalJson } from "./etag.js";
import { comparableFunction, forAudit, requireInteractive } from "./functions.js";
import type { PreferenceAddress } from "./lifecycle.js";
import { DEFINITION_INSERT_COLUMNS, definitionRowValues, getPreferenceRow, getProject, getSegment, loadVersion, type PreferenceRow } from "./lookup.js";
import { bumpDefinitionVersion } from "./steps.js";
import type { ChangeContext, Constraints, ElementDescriptor, JsonValue, PreferenceDefinition, PreferenceFunctions, PreferenceType } from "./types.js";
import { validateDefinition } from "./validate.js";

/**
 * The fields a revision changes. A field that is present replaces the old one whole (`constraints` too: send every
 * constraint the new version keeps). `null` removes `element`, `constraints` or `description`. `default: null` is a
 * value. A scope change is not a revision: scope belongs to the segment.
 */
export interface RevisionPatch {
  type?: PreferenceType;
  element?: ElementDescriptor | null;
  nullable?: boolean;
  default?: JsonValue;
  constraints?: Constraints | null;
  description?: string | null;
  /** Replaces both functions. `null` removes them. */
  functions?: PreferenceFunctions | null;
}

const PATCH_FIELDS = ["type", "element", "nullable", "default", "constraints", "description", "functions"];

export interface Revision {
  key: string;
  version: number;
  definition: PreferenceDefinition;
  class: ChangeClass;
  reasons: string[];
}

export interface RevisionDiff {
  key: string;
  from: { version: number; definition: PreferenceDefinition };
  to: { version: number; definition: PreferenceDefinition };
  /** One entry per changed field. `constraints.<name>` per constraint. A side that is absent is left out. */
  changes: { field: string; before?: JsonValue; after?: JsonValue }[];
  class: ChangeClass;
  reasons: string[];
}

export interface PublishedRevision {
  key: string;
  version: number;
  class: ChangeClass;
  reasons: string[];
  /** The project's definition_version after the publish. */
  definitionVersion: number;
}

/**
 * Stores version N+1 of a public or deprecated preference as a pending revision (`published_at` NULL): the current
 * published definition with the patch applied. A preference has at most one pending revision (`revision_pending`).
 * Nothing serves it until `publishRevision`.
 */
export async function createRevision(db: Db, input: PreferenceAddress & RevisionInput, ctx: ChangeContext): Promise<Revision> {
  return db.transaction(async (tx) => createRevisionIn(tx, input, ctx));
}

export interface RevisionInput {
  patch: RevisionPatch;
  note?: string;
  /** A migrating change only: the converter its migration runs (`parseConverter`). Stored with the pending revision. */
  converter?: unknown;
}

/** The steps of `createRevision`, inside the caller's transaction. */
export async function createRevisionIn(tx: Queryable, input: PreferenceAddress & RevisionInput, ctx: ChangeContext): Promise<Revision> {
  checkPatch(input.patch, input.key);
  const t = (ctx.now ?? Date.now)();
  const { project, pref } = await locate(tx, input);
  const current = await publishedDefinition(tx, pref, input.key);
  const merged = applyPatch(current, input.patch);
  const err = validateDefinition(merged, input.key);
  if (err !== null) throw err;
  const next = normalise(merged);
  // `current` may be a version saved before the trim, with blank lines at the ends of its source: normalise it too.
  if (canonicalJson(next) === canonicalJson(normalise(current))) {
    throw new PrefbaseError({ code: "invalid_request", status: 400, message: `${input.key}: the revision changes nothing`, hint: "change at least one field", key: input.key });
  }
  requireInteractive(ctx, next, input.key);
  const change = classifyChange(current, next);
  let converter: Converter | null = null;
  if (input.converter !== undefined) {
    if (change.class !== "migrating") {
      throw new PrefbaseError({
        code: "invalid_converter",
        status: 422,
        message: `${input.key}: a ${change.class} change needs no converter`,
        hint: "leave the converter out: only a migrating change has one",
        key: input.key,
      });
    }
    converter = parseConverter(input.converter, current, next, input.key);
  }
  // Version N+1 of the current version N: a second pending revision would take the same primary key, so it fails.
  const version = (pref.current_version ?? 0) + 1;
  const { changes } = await tx.run(
    `INSERT INTO preference_version (preference_id, version, ${DEFINITION_INSERT_COLUMNS}, note, created_by, created_at, converter_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    [pref.id, version, ...definitionRowValues(next), input.note ?? null, ctx.actor, t, converter === null ? null : JSON.stringify(converter)],
  );
  if (changes === 0) {
    throw new PrefbaseError({
      code: "revision_pending",
      status: 409,
      message: `${input.key}: the preference already has a pending revision`,
      hint: "publish or discard the pending revision first",
      key: input.key,
    });
  }
  await writeAudit(tx, {
    actor: ctx.actor,
    action: "preference.revision.create",
    projectId: project.id,
    targetKind: "preference",
    targetId: pref.id,
    after: { segment: input.segment, key: input.key, version, definition: forAudit(next), note: input.note ?? null, class: change.class, ...(converter !== null ? { converter } : {}) },
    at: t,
    planHash: ctx.planHash,
  });
  return { key: input.key, version, definition: next, class: change.class, reasons: change.reasons };
}

/** Deletes the pending revision. A published version is never deleted. */
export async function discardRevision(db: Db, input: PreferenceAddress, ctx: ChangeContext): Promise<{ key: string; version: number }> {
  const t = (ctx.now ?? Date.now)();
  return db.transaction(async (tx) => {
    const { project, pref } = await locate(tx, input);
    const { version, definition } = await pendingOf(tx, pref, input.key);
    const { changes } = await tx.run("DELETE FROM preference_version WHERE preference_id = ? AND version = ? AND published_at IS NULL", [pref.id, version]);
    if (changes === 0) throw noPending(input.key);
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "preference.revision.discard",
      projectId: project.id,
      targetKind: "preference",
      targetId: pref.id,
      before: { segment: input.segment, key: input.key, version, definition: forAudit(definition) },
      at: t,
      planHash: ctx.planHash,
    });
    return { key: input.key, version };
  });
}

/** The pending revision against the current version: each changed field, and the change class. Read-only. */
export async function diffRevision(q: Queryable, input: PreferenceAddress): Promise<RevisionDiff> {
  const { pref } = await locate(q, input);
  const pending = await pendingOf(q, pref, input.key);
  const currentVersion = pending.version - 1;
  const current = await loadVersion(q, pref.id, currentVersion);
  if (current === null) throw new Error("current version row missing");
  const change = classifyChange(current.definition, pending.definition);
  return {
    key: input.key,
    from: { version: currentVersion, definition: current.definition },
    to: { version: pending.version, definition: pending.definition },
    changes: diffFields(current.definition, pending.definition),
    class: change.class,
    reasons: change.reasons,
  };
}

/**
 * Publishes the pending revision: it becomes the current version, and the project's definition_version goes up by one.
 * Only a `safe` or `widening` change publishes. A `migrating` change fails with `needs_migration`, and the hint names
 * the converter kinds that fit. A published version is never changed again.
 */
export async function publishRevision(db: Db, input: PreferenceAddress, ctx: ChangeContext): Promise<PublishedRevision> {
  return db.transaction(async (tx) => publishRevisionIn(tx, input, ctx));
}

/**
 * The steps of `publishRevision`, inside the caller's transaction. `migrationRunId`: a migration run has rewritten the
 * stored values in this transaction, so a migrating change publishes too ("Migrations of stored values" in the upstream design notes).
 */
export async function publishRevisionIn(tx: Queryable, input: PreferenceAddress, ctx: ChangeContext, options: { migrationRunId?: string } = {}): Promise<PublishedRevision> {
  const t = (ctx.now ?? Date.now)();
  const { project, pref } = await locate(tx, input);
  if (pref.state === "retired") throw retired(input.key);
  const pending = await pendingOf(tx, pref, input.key);
  const currentVersion = pending.version - 1;
  const current = await loadVersion(tx, pref.id, currentVersion);
  if (current === null) throw new Error("current version row missing");
  const err = validateDefinition(pending.definition, input.key);
  if (err !== null) throw err;
  requireInteractive(ctx, pending.definition, input.key);
  const change = classifyChange(current.definition, pending.definition);
  if (change.class === "migrating" && options.migrationRunId === undefined) {
    throw needsMigration(input.key, convertersFor(current.definition, pending.definition), change.reasons);
  }
  // The version check is part of the UPDATE, so two publishes at the same time publish once.
  const { changes } = await tx.run(
    "UPDATE preference SET current_version = ?, updated_at = ? WHERE id = ? AND current_version = ? AND state IN ('public', 'deprecated')",
    [pending.version, t, pref.id, currentVersion],
  );
  if (changes === 0) throw noPending(input.key);
  await tx.run("UPDATE preference_version SET published_at = ?, published_by = ? WHERE preference_id = ? AND version = ? AND published_at IS NULL", [
    t,
    ctx.actor,
    pref.id,
    pending.version,
  ]);
  const definitionVersion = await bumpDefinitionVersion(tx, project.id, t);
  await writeAudit(tx, {
    actor: ctx.actor,
    action: "preference.revision.publish",
    projectId: project.id,
    targetKind: "preference",
    targetId: pref.id,
    before: { segment: input.segment, key: input.key, version: currentVersion, definition: forAudit(current.definition) },
    after: {
      segment: input.segment,
      key: input.key,
      version: pending.version,
      definition: forAudit(pending.definition),
      class: change.class,
      definitionVersion,
      ...(options.migrationRunId !== undefined ? { migrationRunId: options.migrationRunId } : {}),
    },
    at: t,
    planHash: ctx.planHash,
  });
  return { key: input.key, version: pending.version, class: change.class, reasons: change.reasons, definitionVersion };
}

/**
 * The refusal of a `migrating` change: 422 `needs_migration`, with the converter kinds that fit (`convertersFor`) in the
 * hint. `fix` says how to run the migration: by default the route, in a definition plan the `migrate` block to add.
 */
export function needsMigration(key: string, converters: readonly string[], reasons: string[], fix?: string): PrefbaseError {
  return new PrefbaseError({
    code: "needs_migration",
    status: 422,
    message: `${key}: the change can fail stored values, so it needs a migration (${reasons.filter((r) => r.startsWith("migrating")).join("; ")})`,
    hint: `a converter must rewrite the stored values first, and these kinds fit: ${converters.join(", ")}. ${
      fix ?? "Migrate it: POST .../revision/migrate with a converter is a dry run that answers a planHash, and the same call with confirm set to it runs"
    }`,
    key,
    expected: "a safe or widening change",
  });
}

async function locate(q: Queryable, input: PreferenceAddress): Promise<{ project: { id: string }; pref: PreferenceRow }> {
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  return { project, pref: await getPreferenceRow(q, segment.id, input.key) };
}

/** The current published definition of a public or deprecated preference. A draft or a retired one has none to revise. */
async function publishedDefinition(q: Queryable, pref: PreferenceRow, key: string): Promise<PreferenceDefinition> {
  if (pref.state === "draft") {
    throw new PrefbaseError({
      code: "preference_draft",
      status: 409,
      message: `${key}: a draft has no published definition to revise`,
      hint: "publish the draft first, then make a revision",
      key,
    });
  }
  if (pref.state === "retired") throw retired(key);
  const current = pref.current_version === null ? null : await loadVersion(q, pref.id, pref.current_version);
  if (current === null) throw new Error("a published preference has no current version row");
  return current.definition;
}

/** The pending revision: version current + 1, not yet published. Fails with `no_pending_revision`. */
async function pendingOf(q: Queryable, pref: PreferenceRow, key: string): Promise<{ version: number; definition: PreferenceDefinition }> {
  if (pref.current_version === null) throw noPending(key);
  const version = pref.current_version + 1;
  const row = await loadVersion(q, pref.id, version);
  if (row === null || row.publishedAt !== null) throw noPending(key);
  return { version, definition: row.definition };
}

/** Refuses a patch that is not an object of definition fields (`invalid_definition`). A revision and a draft edit share it. */
export function checkPatch(patch: unknown, key: string): void {
  const bad = (message: string, hint: string) => new PrefbaseError({ code: "invalid_definition", status: 422, message: `${key}: ${message}`, hint, key });
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw bad("a patch is an object of definition fields", `use the fields ${PATCH_FIELDS.join(", ")}`);
  const fields = Object.keys(patch);
  if (fields.length === 0) throw bad("the patch is empty", `change at least one of ${PATCH_FIELDS.join(", ")}`);
  for (const field of fields) {
    if (field === "scope") {
      throw bad(
        "scope belongs to the segment, so a revision cannot change it",
        "create the preference in a segment of the other scope, and deprecate this one with replacedBy",
      );
    }
    if (!PATCH_FIELDS.includes(field)) throw bad(`unknown patch field "${field}"`, `use only: ${PATCH_FIELDS.join(", ")}`);
  }
}

/** The definition with the patch applied: a field replaces the old one whole, and `null` removes an optional field. */
export function applyPatch(current: PreferenceDefinition, patch: RevisionPatch): PreferenceDefinition {
  const out: PreferenceDefinition = { ...current };
  if ("type" in patch && patch.type !== undefined) out.type = patch.type;
  if ("element" in patch) {
    if (patch.element === null || patch.element === undefined) delete out.element;
    else out.element = patch.element;
  }
  if ("nullable" in patch && patch.nullable !== undefined) out.nullable = patch.nullable;
  if ("default" in patch) out.default = patch.default as JsonValue;
  if ("constraints" in patch) {
    if (patch.constraints === null || patch.constraints === undefined) delete out.constraints;
    else out.constraints = patch.constraints;
  }
  if ("description" in patch) {
    if (patch.description === null || patch.description === undefined) delete out.description;
    else out.description = patch.description;
  }
  if ("functions" in patch) {
    if (patch.functions === null || patch.functions === undefined) delete out.functions;
    else out.functions = patch.functions;
  }
  return out;
}

const CONSTRAINT_NAMES: (keyof Constraints)[] = ["enum", "min", "max", "pattern", "maxLength", "maxItems"];

/** Each field that differs between two definitions: `constraints.<name>` per constraint. A side that is absent is left out. */
export function diffFields(a: PreferenceDefinition, b: PreferenceDefinition): RevisionDiff["changes"] {
  const out: RevisionDiff["changes"] = [];
  const compare = (field: string, before: unknown, after: unknown) => {
    if (canonicalJson(before ?? null) === canonicalJson(after ?? null) && (before === undefined) === (after === undefined)) return;
    const entry: RevisionDiff["changes"][number] = { field };
    if (before !== undefined) entry.before = before as JsonValue;
    if (after !== undefined) entry.after = after as JsonValue;
    out.push(entry);
  };
  compare("type", a.type, b.type);
  compare("element", a.element, b.element);
  compare("nullable", a.nullable === true, b.nullable === true);
  compare("default", a.default, b.default);
  for (const name of CONSTRAINT_NAMES) compare(`constraints.${name}`, a.constraints?.[name], b.constraints?.[name]);
  compare("description", a.description, b.description);
  // A function is compared with the blank lines at the ends of its source trimmed: a version saved before the trim is
  // still padded. The entry shows the sides as stored.
  for (const kind of ["options", "default"] as const) {
    const before = a.functions?.[kind];
    const after = b.functions?.[kind];
    if (canonicalJson(comparableFunction(before) ?? null) !== canonicalJson(comparableFunction(after) ?? null)) compare(`functions.${kind}`, before, after);
  }
  return out;
}

function noPending(key: string): PrefbaseError {
  return new PrefbaseError({
    code: "no_pending_revision",
    status: 404,
    message: `${key}: the preference has no pending revision`,
    hint: "create a revision first",
    key,
  });
}

function retired(key: string): PrefbaseError {
  return new PrefbaseError({
    code: "preference_retired",
    status: 410,
    message: `${key}: the preference is retired`,
    hint: "restore the preference first",
    key,
  });
}
