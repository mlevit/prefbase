import { uuidv7 } from "../db/ids.js";
import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { PrefbaseError } from "./errors.js";
import { forAudit, functionHashes, normaliseFunctions, requireInteractive } from "./functions.js";
import {
  ALL_STATES,
  assertActive,
  DEFINITION_INSERT_COLUMNS,
  definitionRowValues,
  getProject,
  getSegment,
  isLivePreferenceAlias,
  isLiveSegmentAlias,
  loadPreferences,
  loadVersion,
  SERVED_STATES,
  type Deprecation,
} from "./lookup.js";
import { allowedMoves } from "./states.js";
import { bumpDefinitionVersion, lockProject, lockSegment } from "./steps.js";
import { SEGMENT_SCOPES, type ChangeContext, type PreferenceDefinition, type PreferenceState, type SegmentScope } from "./types.js";
import { validateDefinition, validateKey } from "./validate.js";

export interface Project {
  id: string;
  key: string;
  name: string;
  description: string | null;
  definitionVersion: number;
}

export interface Segment {
  id: string;
  project: string;
  key: string;
  scope: SegmentScope;
  position: number;
  description: string | null;
}

export interface Preference {
  id: string;
  project: string;
  segment: string;
  key: string;
  state: PreferenceState;
  version: number;
}

export interface Published {
  key: string;
  state: "public";
  version: number;
  /** The project's definition_version after this publish. */
  definitionVersion: number;
}

export interface DefinitionListing {
  project: { key: string; name: string; description: string | null; definitionVersion: number };
  /** `state` is `retired` only in the admin view (`includeDrafts`): the default lists active segments. */
  segments: { key: string; scope: SegmentScope; position: number; description: string | null; state: "active" | "retired" }[];
  preferences: {
    /** The preference's stable id, for the function results of `/api/v1` definitions. */
    id: string;
    segment: string;
    scope: SegmentScope;
    key: string;
    state: PreferenceState;
    version: number;
    definition: PreferenceDefinition;
    deprecated?: Deprecation;
  }[];
}

const MAX_NAME = 200;

export async function createProject(db: Db, input: { key: string; name: string; description?: string }, ctx: ChangeContext): Promise<Project> {
  return db.transaction(async (tx) => createProjectIn(tx, input, ctx));
}

/** The steps of `createProject`, inside the caller's transaction. */
export async function createProjectIn(tx: Queryable, input: { key: string; name: string; description?: string }, ctx: ChangeContext): Promise<Project> {
  orThrow(validateKey(input.key, "project"));
  if (typeof input.name !== "string" || input.name.length === 0 || input.name.length > MAX_NAME) {
    throw invalid(`a project needs a name of 1 to ${MAX_NAME} characters`, "set name");
  }
  const t = (ctx.now ?? Date.now)();
  const project: Project = { id: uuidv7(t), key: input.key, name: input.name, description: input.description ?? null, definitionVersion: 0 };
  const { changes } = await tx.run(
    "INSERT INTO project (id, key, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    [project.id, project.key, project.name, project.description, t, t],
  );
  if (changes === 0) throw exists("project", project.key);
  await audit(tx, ctx, t, project.id, "project.create", "project", project.id, {
    key: project.key,
    name: project.name,
    description: project.description,
  });
  return project;
}

export async function createSegment(
  db: Db,
  input: { project: string; key: string; scope: SegmentScope; description?: string },
  ctx: ChangeContext,
): Promise<Segment> {
  return db.transaction(async (tx) => createSegmentIn(tx, input, ctx));
}

/** The steps of `createSegment`, inside the caller's transaction. A retired project takes no new segment. */
export async function createSegmentIn(
  tx: Queryable,
  input: { project: string; key: string; scope: SegmentScope; description?: string },
  ctx: ChangeContext,
): Promise<Segment> {
  orThrow(validateKey(input.key, "segment"));
  if (!(SEGMENT_SCOPES as readonly unknown[]).includes(input.scope)) throw invalid("scope is user or project", "set scope to user or project");
  const t = (ctx.now ?? Date.now)();
  const project = await getProject(tx, input.project);
  assertActive(project);
  // The lock makes this check and a segment rename take turns, so a key is never both a segment and a live alias.
  await lockProject(tx, project.id, t);
  if (await isLiveSegmentAlias(tx, project.id, input.key, t)) throw aliasLive("segment", input.key);
  // A new segment goes after the others.
  const [last] = await tx.query<{ next: number }>("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM segment WHERE project_id = ?", [project.id]);
  const segment: Segment = {
    id: uuidv7(t),
    project: project.key,
    key: input.key,
    scope: input.scope,
    position: Number(last?.next ?? 0),
    description: input.description ?? null,
  };
  const { changes } = await tx.run(
    "INSERT INTO segment (id, project_id, key, scope, position, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    [segment.id, project.id, segment.key, segment.scope, segment.position, segment.description, t, t],
  );
  if (changes === 0) throw exists("segment", segment.key);
  await audit(tx, ctx, t, project.id, "segment.create", "segment", segment.id, {
    key: segment.key,
    scope: segment.scope,
    position: segment.position,
    description: segment.description,
  });
  return segment;
}

/** Creates a preference in the `draft` state with an unpublished version 1. Nothing serves it until it is published. */
export async function createPreference(
  db: Db,
  input: { project: string; segment: string; key: string; definition: PreferenceDefinition; note?: string },
  ctx: ChangeContext,
): Promise<Preference> {
  return db.transaction(async (tx) => createPreferenceIn(tx, input, ctx));
}

/** The steps of `createPreference`, inside the caller's transaction. A retired project or segment takes no new preference. */
export async function createPreferenceIn(
  tx: Queryable,
  input: { project: string; segment: string; key: string; definition: PreferenceDefinition; note?: string },
  ctx: ChangeContext,
): Promise<Preference> {
  orThrow(validateKey(input.key, "preference"));
  orThrow(validateDefinition(input.definition, input.key));
  const def = normalise(input.definition);
  requireInteractive(ctx, def, input.key);
  const t = (ctx.now ?? Date.now)();
  const project = await getProject(tx, input.project);
  const segment = await getSegment(tx, project.id, input.segment);
  assertActive(project, segment);
  // The lock makes this check and a preference rename take turns, so a key is never both a preference and a live alias.
  await lockSegment(tx, segment.id, t);
  if (await isLivePreferenceAlias(tx, segment.id, input.key, t)) throw aliasLive("preference", input.key);
  const id = uuidv7(t);
  const { changes } = await tx.run(
    "INSERT INTO preference (id, segment_id, key, state, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?) ON CONFLICT DO NOTHING",
    [id, segment.id, input.key, t, t],
  );
  if (changes === 0) throw exists("preference", input.key);
  await tx.run(
    `INSERT INTO preference_version (preference_id, version, ${DEFINITION_INSERT_COLUMNS}, note, created_by, created_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, ...definitionRowValues(def), input.note ?? null, ctx.actor, t],
  );
  await audit(tx, ctx, t, project.id, "preference.create", "preference", id, {
    segment: segment.key,
    key: input.key,
    state: "draft",
    version: 1,
    definition: forAudit(def),
  });
  return { id, project: project.key, segment: segment.key, key: input.key, state: "draft", version: 1 };
}

/**
 * Moves a draft to `public`: sets its current version, stamps that version as published and adds one to the
 * project's definition_version, in one transaction.
 */
export async function publishPreference(
  db: Db,
  input: { project: string; segment: string; key: string },
  ctx: ChangeContext,
): Promise<Published> {
  const t = (ctx.now ?? Date.now)();
  return db.transaction(async (tx) => publishDraft(tx, input, ctx, t));
}

/** The steps of `publishPreference`, inside the caller's transaction. `movePreference` uses them for draft to public. */
export async function publishDraft(tx: Queryable, input: { project: string; segment: string; key: string }, ctx: ChangeContext, t: number): Promise<Published> {
  const actor = ctx.actor;
  const project = await getProject(tx, input.project);
  const segment = await getSegment(tx, project.id, input.segment);
  // The newest unpublished version. A draft has one (version 1). A pending revision of a public preference also has
  // none published, and the state check below refuses it: publishRevision publishes those.
  const [pref] = await tx.query<{ id: string; state: PreferenceState; version: number | null }>(
    `SELECT p.id, p.state, (SELECT MAX(v.version) FROM preference_version v WHERE v.preference_id = p.id AND v.published_at IS NULL) AS version
       FROM preference p WHERE p.segment_id = ? AND p.key = ?`,
    [segment.id, input.key],
  );
  if (!pref) {
    throw new PrefbaseError({
      code: "preference_not_found",
      status: 404,
      message: "the segment has no preference with this key",
      hint: "check the preference key",
      key: input.key,
    });
  }
  const notDraft = new PrefbaseError({
    code: "not_draft",
    status: 409,
    message: "only a draft preference can be published, and this one is not a draft",
    hint: "list the definitions with drafts to see its state",
    key: input.key,
    expected: allowedMoves(pref.state),
  });
  if (pref.version === null || pref.state !== "draft") throw notDraft;
  // The state check is part of the UPDATE, so two publishes at the same time cannot both succeed.
  const { changes } = await tx.run(
    "UPDATE preference SET state = 'public', current_version = ?, updated_at = ? WHERE id = ? AND state = 'draft'",
    [pref.version, t, pref.id],
  );
  if (changes === 0) throw notDraft;
  // Read the draft after the UPDATE took the row's lock: an edit of the draft in place (`updateDraftIn`) at the same
  // time has committed by now, so the guard checks the definition that this publish puts in service.
  const draft = await loadVersion(tx, pref.id, pref.version);
  if (draft === null) throw new Error("a draft version row is missing");
  requireInteractive(ctx, draft.definition, input.key);
  await tx.run("UPDATE preference_version SET published_at = ?, published_by = ? WHERE preference_id = ? AND version = ?", [
    t,
    actor,
    pref.id,
    pref.version,
  ]);
  const definitionVersion = await bumpDefinitionVersion(tx, project.id, t);
  const functions = functionHashes(draft.definition);
  await audit(tx, ctx, t, project.id, "preference.publish", "preference", pref.id, {
    segment: segment.key,
    key: input.key,
    state: "public",
    version: pref.version,
    definitionVersion,
    ...(functions !== undefined ? { functions } : {}),
  });
  return { key: input.key, state: "public", version: pref.version, definitionVersion };
}

/**
 * Lists a project's definitions: `public` and `deprecated` preferences by default.
 * `includeDrafts` adds `draft` and `retired` preferences and retired segments: the admin view.
 */
export async function listDefinitions(q: Queryable, projectKey: string, options: { includeDrafts?: boolean } = {}): Promise<DefinitionListing> {
  const all = options.includeDrafts === true;
  const project = await getProject(q, projectKey);
  const segments = await q.query<{ key: string; scope: SegmentScope; position: number; description: string | null; state: "active" | "retired" }>(
    `SELECT key, scope, position, description, state FROM segment WHERE project_id = ?${all ? "" : " AND state = 'active'"} ORDER BY position, key`,
    [project.id],
  );
  const prefs = await loadPreferences(q, { projectId: project.id, states: all ? ALL_STATES : SERVED_STATES });
  return {
    project: { key: project.key, name: project.name, description: project.description, definitionVersion: project.definition_version },
    segments,
    preferences: prefs.map((p) => ({
      id: p.id,
      segment: p.segment,
      scope: p.scope,
      key: p.key,
      state: p.state,
      version: p.version,
      definition: p.definition,
      ...(p.deprecated ? { deprecated: p.deprecated } : {}),
    })),
  };
}

/** Writes one audit row. `after` describes the definition change. It never holds a user's value. */
async function audit(
  q: Queryable,
  ctx: ChangeContext,
  at: number,
  projectId: string,
  action: string,
  targetKind: string,
  targetId: string,
  after: unknown,
): Promise<void> {
  await writeAudit(q, { actor: ctx.actor, action, projectId, targetKind, targetId, after, at, planHash: ctx.planHash });
}

/**
 * Keeps only the fields a definition has, so a stored definition never carries extra input. The functions get their
 * defaults (`ttlSeconds`, fallback items as `{ value, label? }`), so two spellings of one definition compare equal.
 */
export function normalise(def: PreferenceDefinition): PreferenceDefinition {
  const out: PreferenceDefinition = { type: def.type, nullable: def.nullable === true, default: def.default };
  if (def.element !== undefined) out.element = def.element;
  if (def.constraints !== undefined && Object.keys(def.constraints).length > 0) out.constraints = def.constraints;
  if (def.description !== undefined) out.description = def.description;
  if (def.functions !== undefined) out.functions = normaliseFunctions(def.functions);
  return out;
}

function orThrow(err: PrefbaseError | null): void {
  if (err !== null) throw err;
}

function invalid(message: string, hint: string): PrefbaseError {
  return new PrefbaseError({ code: "invalid_definition", status: 422, message, hint });
}

/** A new key that is still a live alias of another segment or preference, so a read of it would be ambiguous. */
export function aliasLive(what: "segment" | "preference", key: string): PrefbaseError {
  return new PrefbaseError({
    code: "alias_live",
    status: 409,
    message: `this key is a live alias of a renamed ${what}`,
    hint: "choose another key, or remove the alias first",
    key,
  });
}

function exists(what: "project" | "segment" | "preference", key: string): PrefbaseError {
  return new PrefbaseError({
    code: "already_exists",
    status: 409,
    message: `a ${what} with this key already exists`,
    hint: `choose another key, or use the existing ${what}`,
    key,
  });
}
