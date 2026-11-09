import { createHash } from "node:crypto";
import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { renamePreferenceIn } from "./aliases.js";
import { classifyChange, convertersFor, type ChangeClass, type ConverterKind } from "./classify.js";
import { parseConverter, type Converter } from "./converters.js";
import { createPreferenceIn, createProjectIn, createSegmentIn, normalise } from "./definitions.js";
import { updateDraftIn } from "./drafts.js";
import { PrefbaseError } from "./errors.js";
import { canonicalJson } from "./etag.js";
import { impactPreview, type ImpactPreview } from "./impact.js";
import { DAY_MS, movePreferenceIn, RESTORE_WINDOW_DAYS } from "./lifecycle.js";
import { functionNeedsSession, holdsFunction } from "./functions.js";
import { ALL_STATES, definitionFromRow, loadPreferences, type DefinitionColumns, type Deprecation, type ProjectRow } from "./lookup.js";
import { migrateIn, planValues, type MigrationPlan } from "./migrations.js";
import { createRevisionIn, diffFields, needsMigration, publishRevisionIn, type RevisionDiff } from "./revisions.js";
import { retireSegmentIn, updateSegmentIn } from "./segments.js";
import { allowedMoves, MOVES, type MoveVerb } from "./states.js";
import { lockProject, lockSegmentValues } from "./steps.js";
import type { ChangeContext, PreferenceDefinition, PreferenceState, SegmentScope } from "./types.js";
import { validateDefinition, validateKey } from "./validate.js";

// ---- The file ----------------------------------------------------------------------------------------------------

/**
 * One preference in a definition file. The definition fields are those of `GET /api/v1/projects/:p/definitions`.
 * `state` (default `public`), `sunset`, `replacedBy` and `renamedFrom` say where it stands in the lifecycle.
 * `version` and `deprecated` are accepted so a saved /api/v1 listing applies as it is. `version` is ignored.
 */
export interface FilePreference {
  key: string;
  type: string;
  element?: unknown;
  nullable?: boolean;
  default?: unknown;
  constraints?: Record<string, unknown>;
  description?: string;
  /** Options and default functions. The apply saves them as a draft or a pending revision: a person publishes them. */
  functions?: unknown;
  state?: PreferenceState;
  /** With `state: "deprecated"` only: the planned retirement, in milliseconds since the epoch. */
  sunset?: number | null;
  /** With `state: "deprecated"` only: `"<segment>/<key>"` of the preference that replaces it. */
  replacedBy?: string | null;
  /** The key this preference had before. Applied once: when the old key exists and the new one does not. */
  renamedFrom?: string;
  /**
   * Converters by the version they migrate from: `{ "3": { "kind": "parse" } }`. A migrating change of a preference at
   * version 3 runs that converter. A block is skipped once the preference is past its version, so it never runs twice.
   */
  migrate?: Record<string, unknown>;
  version?: number;
  deprecated?: { since?: number | null; sunset?: number | null; replacedBy?: string | null };
}

export interface FileSegment {
  key: string;
  scope: SegmentScope;
  description?: string;
  preferences: FilePreference[];
}

/** A project's definition as a file: what `exportDefinition` writes and what the plan reads. */
export interface DefinitionFile {
  project: string;
  /** The project's definition_version when the file was exported. The plan uses it as a precondition. */
  definition_version: number;
  segments: FileSegment[];
}

export interface PlanOptions {
  /** Retire each published preference of the project that the file does not list. Default false. */
  prune?: boolean;
  /** Plan even when the server's definition_version is past the file's. Default false. */
  force?: boolean;
  /** Create the project when it does not exist, with its key as its name. Default false. */
  createProject?: boolean;
  /** The definition_version the file was made from. Default: the file's `definition_version`. */
  expectedDefinitionVersion?: number;
  now?: () => number;
  /**
   * True when a person who signed in, or an admin token with the functions scope, plans. Otherwise (an admin token
   * without the scope) an item that brings in new or changed function source is refused with
   * `function_needs_session`. Function source that the server has already round-trips.
   */
  interactive?: boolean;
}

// ---- The plan ----------------------------------------------------------------------------------------------------

export type PlanAction = "create" | "unchanged" | "revise" | "move" | "rename" | "retire" | "refused";

/** One step of a plan. A preference can have several: a rename, a revise and a move. */
export interface PlanItem {
  target: "project" | "segment" | "preference";
  action: PlanAction;
  /** The project key (target `project`), or the segment key. */
  segment?: string;
  /** The preference key, after any rename. */
  key?: string;
  /** create (segment). */
  scope?: SegmentScope;
  /** create (segment): the segment's description, or null. */
  description?: string | null;
  /** create (preference): the target state. unchanged (preference): the state it keeps. */
  state?: PreferenceState;
  /** create (preference): the definition. */
  definition?: PreferenceDefinition;
  /** create or move to deprecated: the sunset and the replacement. */
  sunset?: number | null;
  replacedBy?: string | null;
  /** rename: the old key. */
  renamedFrom?: string;
  /** move and retire: the state now, the target, and each move on the way. */
  from?: PreferenceState;
  to?: PreferenceState;
  steps?: MoveVerb[];
  /** revise. */
  class?: ChangeClass;
  reasons?: string[];
  changes?: RevisionDiff["changes"];
  impact?: ImpactPreview;
  /** revise, when the class is migrating: the converter kinds that fit, and the version a `migrate` block names. */
  converters?: ConverterKind[];
  version?: number;
  /** revise, migrating, with the file's `migrate` block: the migration's dry run. The apply runs it. */
  migration?: Omit<MigrationPlan, "dryRun" | "key" | "runId" | "definitionVersion">;
  /** revise: the new definition holds function source, so the apply saves it as a pending revision and does not publish it. */
  pending?: boolean;
  /** revise: the preference is a draft, so the apply changes its version 1 in place. It has no class, reasons or impact. */
  draft?: boolean;
  /** unchanged: why nothing happens, when it is worth saying. */
  note?: string;
  /** refused: the error the apply would answer. */
  code?: string;
  status?: number;
  error?: string;
  hint?: string;
  expected?: string;
}

/** One thing that stops the apply. */
export interface Blocked {
  segment?: string;
  key?: string;
  code: string;
  status: number;
  error: string;
  hint: string;
  expected?: string;
}

export interface PlanSummary {
  create: number;
  unchanged: number;
  revise: number;
  move: number;
  rename: number;
  retire: number;
  refused: number;
  /** Every item that is not `unchanged`. */
  changes: number;
  /** True when nothing blocks the apply: no refused item and no migrating revise. */
  applicable: boolean;
}

export interface DefinitionPlan {
  project: string;
  /** The server's definition_version now: 0 for a project that does not exist yet. */
  definition_version: number;
  expected_definition_version: number;
  prune: boolean;
  force: boolean;
  createProject: boolean;
  items: PlanItem[];
  summary: PlanSummary;
  /** What stops the apply: each refused item, and each migrating revise (`needs_migration`). */
  blocked: Blocked[];
  /** SHA-256 (hex) of the plan without samples or readers, with the stored-value counts it depends on. The apply needs it. */
  plan_hash: string;
}

export interface ApplyResult {
  project: string;
  plan_hash: string;
  /** The project's definition_version after the apply. */
  definition_version: number;
  summary: PlanSummary;
}

// ---- Export ------------------------------------------------------------------------------------------------------

/**
 * The project's definition as a file: every active segment, and every preference in it in any state (drafts and
 * retired ones too), with its current definition. A pending revision is not part of it. A retired segment is left out.
 */
export async function exportDefinition(q: Queryable, projectKey: string): Promise<DefinitionFile> {
  const project = await getProjectRow(q, projectKey);
  if (project === null) throw projectNotFound();
  const segments = await q.query<{ key: string; scope: SegmentScope; description: string | null }>(
    "SELECT key, scope, description FROM segment WHERE project_id = ? AND state = 'active' ORDER BY position, key",
    [project.id],
  );
  const prefs = await loadPreferences(q, { projectId: project.id, states: ALL_STATES });
  // A current version that a migration published keeps its converter: the migrate block that made it.
  const migrated = await q.query<{ id: string; version: number; converter_json: string }>(
    `SELECT p.id, v.version, v.converter_json FROM preference p JOIN segment s ON s.id = p.segment_id
       JOIN preference_version v ON v.preference_id = p.id AND v.version = p.current_version
      WHERE s.project_id = ? AND v.converter_json IS NOT NULL`,
    [project.id],
  );
  const migrateOf = new Map(migrated.map((m) => [m.id, { [String(m.version - 1)]: JSON.parse(m.converter_json) as unknown }]));
  return {
    project: project.key,
    definition_version: project.definition_version,
    segments: segments.map((s) => ({
      key: s.key,
      scope: s.scope,
      ...(s.description !== null ? { description: s.description } : {}),
      preferences: prefs
        .filter((p) => p.segment === s.key)
        .map((p) => {
          const d = p.definition;
          const out: FilePreference = { key: p.key, type: d.type };
          if (d.element !== undefined) out.element = d.element;
          out.nullable = d.nullable === true;
          out.default = d.default;
          if (d.constraints !== undefined) out.constraints = { ...d.constraints };
          if (d.description !== undefined) out.description = d.description;
          if (d.functions !== undefined) out.functions = d.functions;
          const migrate = migrateOf.get(p.id);
          if (migrate !== undefined) out.migrate = migrate;
          out.state = p.state;
          if (p.deprecated !== null && p.deprecated.sunset !== null) out.sunset = p.deprecated.sunset;
          if (p.deprecated !== null && p.deprecated.replacedBy !== null) out.replacedBy = address(p.deprecated.replacedBy.segment, p.deprecated.replacedBy.key);
          return out;
        }),
    })),
  };
}

// ---- Plan --------------------------------------------------------------------------------------------------------

interface ServerPref {
  id: string;
  key: string;
  segment: string;
  state: PreferenceState;
  /** The current version (a draft: its version 1). A `migrate` block names it. */
  version: number;
  definition: PreferenceDefinition;
  deprecated: Deprecation | null;
  retiredAt: number | null;
  pending: boolean;
  /** The definition of the pending revision, or null. */
  pendingDefinition: PreferenceDefinition | null;
}

interface Normalised {
  key: string;
  state: PreferenceState;
  sunset: number | null;
  replacedBy: string | null;
  renamedFrom: string | undefined;
  migrate: Record<string, unknown> | undefined;
  /** The definition as the file gives it, before validation. */
  raw: PreferenceDefinition;
}

/**
 * Compares a definition file with the project and lists what an apply would do, item by item. It writes nothing.
 * Fails with `stale_definition` when the server's definition_version is past the file's, the plan changes something
 * and `force` is not set. A plan that changes nothing is never stale, so the same file applies twice.
 */
export async function planDefinition(q: Queryable, projectKey: string, file: DefinitionFile, options: PlanOptions = {}): Promise<DefinitionPlan> {
  const now = (options.now ?? Date.now)();
  if (file.project !== projectKey) {
    throw new PrefbaseError({
      code: "invalid_request",
      status: 400,
      message: `the file is for project ${JSON.stringify(file.project)}, not for the project in the path`,
      hint: "send the file to its own project's path",
    });
  }
  const segmentsInFile = checkFile(file);
  const prune = options.prune === true;
  const force = options.force === true;
  const createProject = options.createProject === true;
  const expected = options.expectedDefinitionVersion ?? file.definition_version;

  const project = await getProjectRow(q, projectKey);
  if (project === null && !createProject) throw projectNotFound("send createProject: true to create it from the file");
  if (project?.state === "retired") {
    throw new PrefbaseError({ code: "project_retired", status: 409, message: "the project is retired", hint: "a retired project takes no definition changes" });
  }
  const server = project === null ? emptyServer() : await loadServer(q, project.id, now);

  const items: PlanItem[] = [];
  if (project === null) items.push({ target: "project", action: "create", segment: projectKey });

  // Renames in this plan, "segment/old" to "segment/new", so a replacedBy on the server compares by its new key.
  const renamed = new Map<string, string>();
  for (const s of segmentsInFile) {
    for (const p of s.preferences) {
      if (p.renamedFrom !== undefined && server.prefs.has(address(s.key, p.renamedFrom)) && !server.prefs.has(address(s.key, p.key))) {
        renamed.set(address(s.key, p.renamedFrom), address(s.key, p.key));
      }
    }
  }

  for (const s of segmentsInFile) {
    const seg = server.segments.get(s.key);
    if (seg === undefined) {
      if (server.segmentAliases.has(s.key)) {
        items.push(refused("segment", s.key, undefined, aliasLiveError(s.key, "segment")));
        continue;
      }
      items.push({ target: "segment", action: "create", segment: s.key, scope: s.scope, description: s.description ?? null });
    } else if (seg.state === "retired") {
      items.push(
        refused("segment", s.key, undefined, new PrefbaseError({ code: "segment_retired", status: 409, message: `${s.key}: the segment is retired`, hint: "restore the segment first", key: s.key })),
      );
      continue;
    } else if (seg.scope !== s.scope) {
      const err = new PrefbaseError({
        code: "invalid_definition",
        status: 422,
        message: `${s.key}: the segment's scope is ${seg.scope}, and the file says ${s.scope}`,
        hint: "scope belongs to the segment: create a segment with another key, and deprecate the old preferences with replacedBy",
        key: s.key,
      });
      items.push(refused("segment", s.key, undefined, err));
      continue;
    } else if ((s.description ?? null) !== seg.description) {
      const change: RevisionDiff["changes"][number] = { field: "description" };
      if (seg.description !== null) change.before = seg.description;
      if (s.description !== undefined) change.after = s.description;
      items.push({ target: "segment", action: "revise", segment: s.key, class: "safe", reasons: ["safe: description changed"], changes: [change] });
    } else {
      items.push({ target: "segment", action: "unchanged", segment: s.key });
    }

    const matched = new Set<string>();
    for (const p of s.preferences) {
      const out = await planPreference(q, { projectKey, segment: s.key, file: p, server, renamed, matched, now, interactive: options.interactive === true });
      items.push(...out);
    }
    // The preferences of this segment that the file does not list.
    for (const sp of server.prefs.values()) {
      if (sp.segment !== s.key || matched.has(sp.id)) continue;
      items.push(planMissing(sp, prune));
    }
  }

  // The active segments that the file does not list.
  const listed = new Set(segmentsInFile.map((s) => s.key));
  for (const seg of server.segments.values()) {
    if (listed.has(seg.key) || seg.state === "retired") continue;
    const prefs = [...server.prefs.values()].filter((p) => p.segment === seg.key);
    if (!prune) {
      items.push({ target: "segment", action: "unchanged", segment: seg.key, note: "not in the file: prune retires its preferences and the segment" });
      continue;
    }
    const prefItems = prefs.map((p) => planMissing(p, true));
    const drafts = prefs.filter((p) => p.state === "draft").length;
    if (drafts > 0) {
      items.push({ target: "segment", action: "unchanged", segment: seg.key, note: `not in the file, but it has ${drafts} draft${drafts === 1 ? "" : "s"}, and prune cannot retire a draft` });
    } else {
      items.push({ target: "segment", action: "retire", segment: seg.key });
    }
    items.push(...prefItems.filter((i) => i.action !== "unchanged"));
  }

  checkReplacements(items, segmentsInFile, server, renamed);

  const blocked = blockedOf(items);
  const summary = summarise(items, blocked.length === 0);
  const serverVersion = project?.definition_version ?? 0;
  if (summary.changes > 0 && serverVersion > expected && !force) {
    throw new PrefbaseError({
      code: "stale_definition",
      status: 409,
      message: `the server is at definition_version ${serverVersion}, past the file's ${expected}, so the file can undo a newer change`,
      hint: "export the definition first (GET /api/admin/projects/<project>/definition), put your change in that file, and plan again. force: true plans anyway",
      expected: `definition_version ${serverVersion} in the file, or force: true`,
    });
  }
  const plan: Omit<DefinitionPlan, "plan_hash"> = {
    project: projectKey,
    definition_version: serverVersion,
    expected_definition_version: expected,
    prune,
    force,
    createProject,
    items,
    summary,
    blocked,
  };
  return { ...plan, plan_hash: hashPlan(plan) };
}

interface PreferenceContext {
  projectKey: string;
  segment: string;
  file: Normalised;
  server: ServerState;
  renamed: Map<string, string>;
  /** The server preferences the file names, by id. This function adds the one it matches. */
  matched: Set<string>;
  now: number;
  /** A person plans: function source may come in, as a draft or a pending revision. */
  interactive: boolean;
}

async function planPreference(q: Queryable, c: PreferenceContext): Promise<PlanItem[]> {
  const { segment, file: fp, server, now } = c;
  const key = fp.key;
  const fail = (err: PrefbaseError) => [refused("preference", segment, key, err)];
  const keyError = validateKey(key, "preference");
  if (keyError !== null) return fail(keyError);
  const defError = validateDefinition(fp.raw, key);
  if (defError !== null) return fail(defError);
  const def = normalise(fp.raw);

  const out: PlanItem[] = [];
  let sp = server.prefs.get(address(segment, key));
  if (sp === undefined && fp.renamedFrom !== undefined) {
    const old = server.prefs.get(address(segment, fp.renamedFrom));
    if (old !== undefined) {
      if (server.prefAliases.has(address(segment, key))) return fail(aliasLiveError(key, "preference"));
      sp = old;
      out.push({ target: "preference", action: "rename", segment, key, renamedFrom: fp.renamedFrom });
    }
  }

  if (sp === undefined) {
    if (server.prefAliases.has(address(segment, key))) return fail(aliasLiveError(key, "preference"));
    // Function source goes in as a draft: a person publishes it from the admin UI. A token brings in none.
    if (holdsFunction(def)) {
      if (!c.interactive) return fail(functionNeedsSession(key));
      const note = fp.state === "draft" ? FUNCTION_DRAFT_NOTE : `${FUNCTION_DRAFT_NOTE}. The file says ${fp.state}`;
      return [{ target: "preference", action: "create", segment, key, state: "draft", definition: def, note }];
    }
    if (fp.state === "deprecated" && fp.sunset !== null && fp.sunset <= now) return fail(pastSunset(key));
    const item: PlanItem = { target: "preference", action: "create", segment, key, state: fp.state, definition: def };
    if (fp.state === "deprecated") Object.assign(item, { sunset: fp.sunset, replacedBy: fp.replacedBy });
    return [item];
  }
  c.matched.add(sp.id);

  // The definition. A pending revision that already holds the file's definition is waiting for a person to publish
  // its function source: nothing to do.
  // The server's definitions are normalised too: a version saved before the trim has blank lines at the ends of its source.
  const waiting = sp.pendingDefinition !== null && holdsFunction(def) && canonicalJson(def) === canonicalJson(normalise(sp.pendingDefinition));
  const differs = !waiting && canonicalJson(def) !== canonicalJson(normalise(sp.definition));
  if (differs) {
    if (sp.state === "retired" && fp.state === "retired") {
      return fail(new PrefbaseError({ code: "preference_retired", status: 410, message: `${key}: a retired preference cannot change`, hint: "restore it in the file (state deprecated or public) to change it", key }));
    }
    if (sp.pending) {
      return fail(
        new PrefbaseError({ code: "revision_pending", status: 409, message: `${key}: the preference has a pending revision`, hint: "publish or discard the pending revision first", key }),
      );
    }
  }
  // A draft changes in place before any move, so a publish below puts the file's definition in service. It stays in
  // the plan when the publish is left to a person (function source).
  if (differs && sp.state === "draft") {
    if (holdsFunction(def) && !c.interactive) return fail(functionNeedsSession(key));
    out.push({ target: "preference", action: "revise", segment, key, draft: true, changes: diffFields(sp.definition, def), note: DRAFT_REVISE_NOTE });
  }

  // The state.
  let move: PlanItem | null = null;
  if (sp.state !== fp.state) {
    const steps = pathOf(sp.state, fp.state);
    if (steps === null) {
      return fail(
        new PrefbaseError({
          code: "invalid_transition",
          status: 409,
          message: `${key}: a ${sp.state} preference cannot become ${fp.state}`,
          hint: "change the state in the file to one the preference can reach",
          key,
          expected: allowedMoves(sp.state),
        }),
      );
    }
    if (sp.state === "retired" && sp.retiredAt !== null && now - sp.retiredAt > RESTORE_WINDOW_DAYS * DAY_MS) {
      return fail(
        new PrefbaseError({
          code: "restore_window_over",
          status: 409,
          message: `${key}: the preference was retired more than ${RESTORE_WINDOW_DAYS} days ago, so it can no longer be restored`,
          hint: "create a new preference under another key instead",
          key,
        }),
      );
    }
    move = { target: "preference", action: "move", segment, key, from: sp.state, to: fp.state, steps: steps.map((s) => s.verb) };
    // A publish or a restore would serve function source: the apply leaves the preference, and any change of its
    // definition, to a person.
    if (steps.some((s) => s.verb === "publish" || s.verb === "restore") && (holdsFunction(sp.definition) || holdsFunction(def))) {
      return [...out, { target: "preference", action: "unchanged", segment, key, state: sp.state, note: `${FUNCTION_MOVE_NOTE}: ${steps.map((s) => s.verb).join(", ")}` }];
    }
  }
  if (fp.state === "deprecated") {
    if (move?.steps?.includes("deprecate")) {
      if (fp.sunset !== null && fp.sunset <= now) return fail(pastSunset(key));
      Object.assign(move, { sunset: fp.sunset, replacedBy: fp.replacedBy });
    } else {
      // Already deprecated, or restored from retired: the deprecation keeps its sunset and replacement.
      const sunset = sp.deprecated?.sunset ?? null;
      const by = sp.deprecated?.replacedBy ? address(sp.deprecated.replacedBy.segment, sp.deprecated.replacedBy.key) : null;
      const byNow = by === null ? null : (c.renamed.get(by) ?? by);
      if (fp.sunset !== sunset || fp.replacedBy !== byNow) {
        return fail(
          new PrefbaseError({
            code: "invalid_transition",
            status: 409,
            message: `${key}: the preference is deprecated already, so its sunset and replacedBy stay as they are`,
            hint: "give the file the server's sunset and replacedBy (export shows them), or restore it to public and deprecate it again",
            key,
            expected: `sunset ${sunset ?? "null"}, replacedBy ${byNow ?? "null"}`,
          }),
        );
      }
    }
  }

  if (differs && sp.state !== "draft") {
    // The revision would hold function source, so only a person may make it.
    if (holdsFunction(def) && !c.interactive) return fail(functionNeedsSession(key));
    const change = classifyChange(sp.definition, def);
    const impact = await impactPreview(q, { project: c.projectKey, segment, key: sp.key, definition: def, now: () => now });
    const item: PlanItem = { target: "preference", action: "revise", segment, key, class: change.class, reasons: change.reasons, changes: diffFields(sp.definition, def), impact };
    if (change.class === "migrating") {
      Object.assign(item, { converters: convertersFor(sp.definition, def), version: sp.version });
      // The file's migrate block for the version the server is at. Function source stays for a person to migrate.
      const block = fp.migrate?.[String(sp.version)];
      if (block !== undefined && !holdsFunction(def)) {
        let converter: Converter;
        try {
          converter = parseConverter(block, sp.definition, def, key);
        } catch (err) {
          if (err instanceof PrefbaseError) return fail(err);
          throw err;
        }
        const planned = await planValues(q, { preferenceId: sp.id, fromVersion: sp.version, to: def, converter });
        item.migration = { fromVersion: sp.version, toVersion: sp.version + 1, converter, counts: planned.counts, samples: planned.samples, planHash: planned.planHash };
      }
    }
    if (holdsFunction(def)) Object.assign(item, { pending: true, note: FUNCTION_PENDING_NOTE });
    out.push(item);
  }
  if (move !== null) out.push(move);
  if (out.length === 0) out.push({ target: "preference", action: "unchanged", segment, key, state: sp.state, ...(waiting ? { note: FUNCTION_WAITING_NOTE } : {}) });
  return out;
}

// Where a person, or an admin token with the functions scope, publishes function source after an apply.
const PUBLISH_IT = "in the admin UI, or with an admin token that has the functions scope";
const FUNCTION_DRAFT_NOTE = `holds function source, so the apply creates it as a draft: publish it ${PUBLISH_IT}`;
const FUNCTION_PENDING_NOTE = `holds function source, so the apply saves it as a pending revision: publish it ${PUBLISH_IT}`;
const FUNCTION_WAITING_NOTE = `a pending revision holds this definition and waits for its function source to be published ${PUBLISH_IT}`;
const FUNCTION_MOVE_NOTE = `holds function source, so the apply does not publish or restore it: do it ${PUBLISH_IT}`;
const DRAFT_REVISE_NOTE = "a draft, so the apply changes its definition in place. Nothing serves a draft, so the change has no class";

/** A server preference that the file does not list: retired by prune, else left as it is. */
function planMissing(sp: ServerPref, prune: boolean): PlanItem {
  const base = { target: "preference" as const, segment: sp.segment, key: sp.key };
  if (sp.state === "retired") return { ...base, action: "unchanged", state: sp.state };
  if (sp.state === "draft") return { ...base, action: "unchanged", state: sp.state, note: prune ? "not in the file, but prune cannot retire a draft" : "not in the file" };
  if (!prune) return { ...base, action: "unchanged", state: sp.state, note: "not in the file: prune retires it" };
  const steps = pathOf(sp.state, "retired") ?? [];
  return { ...base, action: "retire", from: sp.state, to: "retired", steps: steps.map((s) => s.verb) };
}

/**
 * Each `replacedBy` must name a preference that exists after the apply (in the file, or on the server and not renamed
 * away by this plan), and not the preference itself.
 */
function checkReplacements(items: PlanItem[], segments: { key: string; preferences: Normalised[] }[], server: ServerState, renamed: Map<string, string>): void {
  const after = new Set<string>();
  for (const s of segments) for (const p of s.preferences) after.add(address(s.key, p.key));
  for (const sp of server.prefs.values()) {
    const at = address(sp.segment, sp.key);
    if (!renamed.has(at)) after.add(at);
  }
  for (const [i, item] of items.entries()) {
    if (item.target !== "preference" || item.replacedBy === undefined || item.replacedBy === null || item.segment === undefined || item.key === undefined) continue;
    if (item.replacedBy === address(item.segment, item.key)) {
      items[i] = refused("preference", item.segment, item.key, new PrefbaseError({ code: "invalid_request", status: 400, message: `${item.key}: a preference cannot replace itself`, hint: "name another preference in replacedBy, or leave it out", key: item.key }));
    } else if (!after.has(item.replacedBy)) {
      items[i] = refused(
        "preference",
        item.segment,
        item.key,
        new PrefbaseError({
          code: "preference_not_found",
          status: 404,
          message: `${item.key}: replacedBy names no preference of this project`,
          hint: 'name the replacement as "<segment>/<key>", and list it in the file',
          key: item.key,
        }),
      );
    }
  }
}

// ---- Apply -------------------------------------------------------------------------------------------------------

/**
 * Applies a definition file in one transaction. It plans again first, and refuses with `plan_changed` unless the new
 * plan has the hash the caller previewed. A blocked plan (a refused item, or a migrating revise with
 * `needs_migration`) applies nothing. Each step writes its own audit row with the plan hash, and the apply writes one
 * `definition.apply` row with the counts.
 */
export async function applyDefinition(db: Db, projectKey: string, file: DefinitionFile, options: PlanOptions & { planHash: string }, ctx: ChangeContext): Promise<ApplyResult> {
  const now = options.now ?? ctx.now ?? Date.now;
  return db.transaction(async (tx) => {
    const t = now();
    const existing = await getProjectRow(tx, projectKey);
    // Other definition changes of this project wait until this one commits.
    if (existing !== null) await lockProject(tx, existing.id, t);
    // A segment with a migrate block: its value writes wait for this apply, so the plan below sees the values the
    // migration rewrites (Postgres, "lockSegmentValues"). A write to a migrating preference waits instead of a 409.
    const migrating = file.segments.filter((s) => s.preferences.some((p) => p.migrate !== undefined)).map((s) => s.key);
    if (existing !== null && migrating.length > 0) {
      const ids = await tx.query<{ id: string }>(`SELECT id FROM segment WHERE project_id = ? AND key IN (${migrating.map(() => "?").join(", ")})`, [existing.id, ...migrating]);
      await lockSegmentValues(tx, ids.map((r) => r.id), "exclusive");
    }
    // Whether a person applies comes from the change context, not from the options.
    const plan = await planDefinition(tx, projectKey, file, { ...options, now, interactive: ctx.interactive === true });
    if (plan.plan_hash !== options.planHash) {
      throw new PrefbaseError({
        code: "plan_changed",
        status: 409,
        message: "the plan hash does not match: the project or its stored values changed since the plan, or the file or the options differ",
        hint: "plan again, read the new plan, then apply with its plan_hash",
        expected: "the plan_hash of a plan with the same file and options",
      });
    }
    const first = plan.blocked[0];
    if (first !== undefined) {
      throw new PrefbaseError({
        code: first.code as PrefbaseError["code"],
        status: first.status,
        message: `${plan.blocked.length} item${plan.blocked.length === 1 ? "" : "s"} of the plan cannot apply. The first: ${first.error}`,
        hint: `${first.hint}. The plan lists every blocked item`,
        ...(first.key !== undefined ? { key: first.key } : {}),
        ...(first.expected !== undefined ? { expected: first.expected } : {}),
      });
    }
    const before = plan.definition_version;
    if (plan.summary.changes === 0) return { project: projectKey, plan_hash: plan.plan_hash, definition_version: before, summary: plan.summary };

    const actx: ChangeContext = { actor: ctx.actor, now, planHash: plan.plan_hash, ...(ctx.interactive !== undefined ? { interactive: ctx.interactive } : {}) };
    const files = new Map(file.segments.flatMap((s) => s.preferences.map((p) => [address(s.key, p.key), p] as const)));
    const at = (item: PlanItem) => ({ project: projectKey, segment: item.segment ?? "", key: item.key ?? "" });
    const walk = async (item: PlanItem, from: PreferenceState, to: PreferenceState, deprecation: { sunset?: number | null; replacedBy?: string | null }) => {
      for (const step of pathOf(from, to) ?? []) {
        const extra = step.to === "deprecated" && to === "deprecated" ? deprecateOptions(deprecation) : {};
        await movePreferenceIn(tx, { ...at(item), to: step.to, ...extra }, actx);
      }
    };
    const of = (action: PlanAction, target: PlanItem["target"]) => plan.items.filter((i) => i.action === action && i.target === target);

    if (of("create", "project").length > 0) await createProjectIn(tx, { key: projectKey, name: projectKey }, actx);
    for (const item of of("create", "segment")) {
      const description = typeof item.description === "string" ? { description: item.description } : {};
      await createSegmentIn(tx, { project: projectKey, key: item.segment ?? "", scope: item.scope ?? "user", ...description }, actx);
    }
    for (const item of of("revise", "segment")) {
      const after = item.changes?.[0]?.after;
      await updateSegmentIn(tx, { project: projectKey, segment: item.segment ?? "", description: typeof after === "string" ? after : null }, actx);
    }
    for (const item of of("rename", "preference")) {
      await renamePreferenceIn(tx, { project: projectKey, segment: item.segment ?? "", key: item.renamedFrom ?? "", newKey: item.key ?? "" }, actx);
    }
    const creates = of("create", "preference");
    for (const item of creates) {
      await createPreferenceIn(tx, { ...at(item), definition: item.definition as PreferenceDefinition }, actx);
      if (item.state !== "draft") await movePreferenceIn(tx, { ...at(item), to: "public" }, actx);
    }
    const moves = of("move", "preference");
    // A retired preference comes back first, so a revise can reach it.
    for (const item of moves.filter((m) => m.from === "retired")) await walk(item, "retired", item.to ?? "retired", item);
    for (const item of of("revise", "preference")) {
      const fp = files.get(address(item.segment ?? "", item.key ?? ""));
      if (fp === undefined) throw new Error("a revise item has no preference in the file");
      const def = normalise(fileDefinition(fp));
      const patch = {
        type: def.type,
        element: def.element ?? null,
        nullable: def.nullable === true,
        default: def.default,
        constraints: def.constraints ?? null,
        description: def.description ?? null,
        functions: def.functions ?? null,
      };
      // A draft changes in place: no revision, no publish. A publish in the plan is a move, after this loop.
      if (item.draft === true) {
        await updateDraftIn(tx, { ...at(item), patch }, actx);
        continue;
      }
      const migration = item.migration;
      await createRevisionIn(tx, { ...at(item), patch, ...(migration !== undefined ? { converter: migration.converter } : {}) }, actx);
      // Function source stays pending: a person publishes it.
      if (item.pending === true) continue;
      // A migrate block rewrites the stored values and publishes, with the hash its plan showed.
      if (migration !== undefined) await migrateIn(tx, at(item), { planHash: migration.planHash }, actx);
      else await publishRevisionIn(tx, at(item), actx);
    }
    for (const item of creates) if (item.state === "deprecated" || item.state === "retired") await walk(item, "public", item.state, item);
    for (const item of moves.filter((m) => m.from !== "retired")) await walk(item, item.from ?? "public", item.to ?? "public", item);
    for (const item of of("retire", "preference")) await walk(item, item.from ?? "public", "retired", {});
    for (const item of of("retire", "segment")) await retireSegmentIn(tx, { project: projectKey, segment: item.segment ?? "" }, actx);

    const [row] = await tx.query<{ id: string; definition_version: number }>("SELECT id, definition_version FROM project WHERE key = ?", [projectKey]);
    if (!row) throw new Error("project row missing after the apply");
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "definition.apply",
      projectId: row.id,
      targetKind: "project",
      targetId: row.id,
      after: { summary: plan.summary, prune: plan.prune, force: plan.force, createProject: plan.createProject, definitionVersion: { before, after: row.definition_version } },
      at: t,
      planHash: plan.plan_hash,
    });
    return { project: projectKey, plan_hash: plan.plan_hash, definition_version: row.definition_version, summary: plan.summary };
  });
}

// ---- Helpers -----------------------------------------------------------------------------------------------------

interface ServerState {
  segments: Map<string, { key: string; scope: SegmentScope; description: string | null; state: "active" | "retired" }>;
  /** By "segment/key". */
  prefs: Map<string, ServerPref>;
  /** Live preference aliases, by "segment/oldKey". */
  prefAliases: Set<string>;
  /** Live segment aliases, by old key. */
  segmentAliases: Set<string>;
}

function emptyServer(): ServerState {
  return { segments: new Map(), prefs: new Map(), prefAliases: new Set(), segmentAliases: new Set() };
}

async function loadServer(q: Queryable, projectId: string, now: number): Promise<ServerState> {
  const segments = await q.query<{ key: string; scope: SegmentScope; description: string | null; state: "active" | "retired" }>(
    "SELECT key, scope, description, state FROM segment WHERE project_id = ? ORDER BY position, key",
    [projectId],
  );
  const loaded = await loadPreferences(q, { projectId, states: ALL_STATES });
  const extra = await q.query<{ id: string; retired_at: number | null; pending: number }>(
    `SELECT p.id, p.retired_at,
            (SELECT COUNT(*) FROM preference_version v WHERE v.preference_id = p.id AND v.published_at IS NULL AND v.version = p.current_version + 1) AS pending
       FROM preference p JOIN segment s ON s.id = p.segment_id WHERE s.project_id = ?`,
    [projectId],
  );
  const extraById = new Map(extra.map((e) => [e.id, e]));
  const pendingRows = await q.query<DefinitionColumns & { preference_id: string }>(
    `SELECT v.preference_id, v.type, v.element_json, v.nullable, v.default_json, v.constraints_json, v.description, v.functions_json
       FROM preference_version v JOIN preference p ON p.id = v.preference_id JOIN segment s ON s.id = p.segment_id
      WHERE s.project_id = ? AND v.published_at IS NULL AND v.version = p.current_version + 1`,
    [projectId],
  );
  const pendingById = new Map(pendingRows.map((r) => [r.preference_id, definitionFromRow(r)]));
  const aliases = await q.query<{ segment: string; old_key: string; preference_id: string | null }>(
    `SELECT s.key AS segment, a.old_key, a.preference_id FROM alias a JOIN segment s ON s.id = a.segment_id
      WHERE a.project_id = ? AND (a.ends_at IS NULL OR a.ends_at > ?)`,
    [projectId, now],
  );
  return {
    segments: new Map(segments.map((s) => [s.key, s])),
    prefs: new Map(
      loaded.map((p) => {
        const e = extraById.get(p.id);
        return [
          address(p.segment, p.key),
          {
            id: p.id,
            key: p.key,
            segment: p.segment,
            state: p.state,
            version: p.version,
            definition: p.definition,
            deprecated: p.deprecated,
            retiredAt: e?.retired_at ?? null,
            pending: Number(e?.pending ?? 0) > 0,
            pendingDefinition: pendingById.get(p.id) ?? null,
          },
        ];
      }),
    ),
    prefAliases: new Set(aliases.filter((a) => a.preference_id !== null).map((a) => address(a.segment, a.old_key))),
    segmentAliases: new Set(aliases.filter((a) => a.preference_id === null).map((a) => a.old_key)),
  };
}

async function getProjectRow(q: Queryable, key: string): Promise<ProjectRow | null> {
  const [row] = await q.query<ProjectRow>("SELECT id, key, name, description, state, definition_version FROM project WHERE key = ?", [key]);
  return row ?? null;
}

/**
 * Checks the file as a whole and fills in the defaults: a missing state is `public`, and a `deprecated` block gives
 * `sunset` and `replacedBy`. A problem here fails the whole request (422 `invalid_definition`): each preference's own
 * definition is checked in the plan, item by item.
 */
function checkFile(file: DefinitionFile): { key: string; scope: SegmentScope; description?: string; preferences: Normalised[] }[] {
  const bad = (message: string, hint: string, key?: string) => new PrefbaseError({ code: "invalid_definition", status: 422, message, hint, ...(key !== undefined ? { key } : {}) });
  const seen = new Set<string>();
  return file.segments.map((s) => {
    const segError = validateKey(s.key, "segment");
    if (segError !== null) throw segError;
    if (seen.has(s.key)) throw bad(`the file lists segment ${s.key} twice`, "list each segment once", s.key);
    seen.add(s.key);
    const keys = new Set(s.preferences.map((p) => p.key));
    const olds = new Set<string>();
    const prefs = s.preferences.map((p, i): Normalised => {
      if (s.preferences.findIndex((o) => o.key === p.key) !== i) throw bad(`${s.key}: the file lists preference ${p.key} twice`, "list each preference once", p.key);
      if (p.renamedFrom !== undefined) {
        if (p.renamedFrom === p.key) throw bad(`${p.key}: renamedFrom is the key itself`, "leave renamedFrom out, or name the old key", p.key);
        if (keys.has(p.renamedFrom)) throw bad(`${p.key}: renamedFrom names ${p.renamedFrom}, which the file also lists`, "list the preference once, under its new key", p.key);
        if (olds.has(p.renamedFrom)) throw bad(`${s.key}: two preferences are renamed from ${p.renamedFrom}`, "rename each old key once", p.key);
        olds.add(p.renamedFrom);
      }
      const state = p.state ?? "public";
      const sunset = pick(p.sunset, p.deprecated?.sunset, "sunset", p.key, bad);
      const replacedBy = pick(p.replacedBy, p.deprecated?.replacedBy, "replacedBy", p.key, bad);
      if ((sunset !== null || replacedBy !== null) && state !== "deprecated") {
        throw bad(`${p.key}: sunset and replacedBy go with state deprecated only`, "leave them out, or set state to deprecated", p.key);
      }
      if (replacedBy !== null && !/^[a-z][a-z0-9._-]{0,63}\/[a-z][a-z0-9._-]{0,63}$/.test(replacedBy)) {
        throw bad(`${p.key}: replacedBy is "<segment>/<key>"`, 'write the replacement as "<segment>/<key>"', p.key);
      }
      if (p.migrate !== undefined && Object.keys(p.migrate).some((v) => !/^\d{1,9}$/.test(v))) {
        throw bad(`${p.key}: each key of migrate is the version a converter migrates from`, 'write migrate as { "<version>": { "kind": ..., "onFail": ... } }', p.key);
      }
      return { key: p.key, state, sunset, replacedBy, renamedFrom: p.renamedFrom, migrate: p.migrate, raw: fileDefinition(p) };
    });
    return { key: s.key, scope: s.scope, ...(s.description !== undefined ? { description: s.description } : {}), preferences: prefs };
  });
}

/** The value of a field given at the top level, in the `deprecated` block, or both (then they must agree). */
function pick<T>(top: T | null | undefined, block: T | null | undefined, name: string, key: string, bad: (m: string, h: string, k?: string) => PrefbaseError): T | null {
  if (top !== undefined && block !== undefined && top !== block) throw bad(`${key}: ${name} and deprecated.${name} differ`, `give ${name} once`, key);
  return top ?? block ?? null;
}

/** The definition fields of a file preference, as given. Missing ones stay missing, so the validator names them. */
function fileDefinition(p: FilePreference): PreferenceDefinition {
  const def: Record<string, unknown> = { type: p.type, default: p.default };
  if (p.element !== undefined) def.element = p.element;
  if (p.nullable !== undefined) def.nullable = p.nullable;
  if (p.constraints !== undefined) def.constraints = p.constraints;
  if (p.description !== undefined) def.description = p.description;
  if (p.functions !== undefined) def.functions = p.functions;
  return def as unknown as PreferenceDefinition;
}

/** The moves from one state to another, the fewest first, by the `MOVES` table. Null when there is no way. */
export function pathOf(from: PreferenceState, to: PreferenceState): { verb: MoveVerb; to: PreferenceState }[] | null {
  if (from === to) return [];
  const queue: { state: PreferenceState; path: { verb: MoveVerb; to: PreferenceState }[] }[] = [{ state: from, path: [] }];
  const seen = new Set<PreferenceState>([from]);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const m of MOVES[next.state]) {
      if (seen.has(m.to)) continue;
      const path = [...next.path, { verb: m.verb, to: m.to }];
      if (m.to === to) return path;
      seen.add(m.to);
      queue.push({ state: m.to, path });
    }
  }
  return null;
}

function deprecateOptions(d: { sunset?: number | null; replacedBy?: string | null }): { sunsetAt?: number; replacedBy?: { segment: string; key: string } } {
  const out: { sunsetAt?: number; replacedBy?: { segment: string; key: string } } = {};
  if (d.sunset !== undefined && d.sunset !== null) out.sunsetAt = d.sunset;
  if (d.replacedBy !== undefined && d.replacedBy !== null) {
    const [segment = "", key = ""] = d.replacedBy.split("/");
    out.replacedBy = { segment, key };
  }
  return out;
}

function refused(target: "segment" | "preference", segment: string, key: string | undefined, err: PrefbaseError): PlanItem {
  const item: PlanItem = { target, action: "refused", segment, code: err.code, status: err.status, error: err.message, hint: err.hint };
  if (key !== undefined) item.key = key;
  if (err.expected !== undefined) item.expected = err.expected;
  return item;
}

/** What stops the apply: each refused item, and each migrating revise as `needs_migration`. */
function blockedOf(items: PlanItem[]): Blocked[] {
  const out: Blocked[] = [];
  for (const item of items) {
    const where = { ...(item.segment !== undefined ? { segment: item.segment } : {}), ...(item.key !== undefined ? { key: item.key } : {}) };
    if (item.action === "refused") {
      out.push({
        ...where,
        code: item.code ?? "invalid_request",
        status: item.status ?? 409,
        error: item.error ?? "",
        hint: item.hint ?? "",
        ...(item.expected !== undefined ? { expected: item.expected } : {}),
      });
    } else if (item.action === "revise" && item.class === "migrating" && item.migration === undefined) {
      const kind = item.converters?.[0] ?? "default";
      const fix = `Add "migrate": { "${String(item.version ?? 0)}": { "kind": "${kind}", "onFail": "default" } } to ${item.segment ?? ""}/${item.key ?? ""} in the file, then plan again`;
      const err = needsMigration(item.key ?? "", item.converters ?? [], item.reasons ?? [], fix);
      out.push({ ...where, code: err.code, status: err.status, error: err.message, hint: err.hint, ...(err.expected !== undefined ? { expected: err.expected } : {}) });
    } else if (item.action === "revise" && item.migration !== undefined && item.migration.counts.failed > 0) {
      const n = item.migration.counts.failed;
      out.push({
        ...where,
        code: "convert_failed",
        status: 422,
        error: `${item.key ?? ""}: ${n} stored value${n === 1 ? "" : "s"} cannot be converted, and the migrate block's onFail is abort`,
        hint: 'choose onFail "default" or "drop" in the migrate block, or another converter',
      });
    }
  }
  return out;
}

function summarise(items: PlanItem[], applicable: boolean): PlanSummary {
  const count = (a: PlanAction) => items.filter((i) => i.action === a).length;
  return {
    create: count("create"),
    unchanged: count("unchanged"),
    revise: count("revise"),
    move: count("move"),
    rename: count("rename"),
    retire: count("retire"),
    refused: count("refused"),
    changes: items.length - count("unchanged"),
    applicable,
  };
}

/**
 * The plan hash: SHA-256 (hex) of the canonical JSON of the plan, with each impact cut to the counts of stored values
 * (`stored` and `failing`). Samples, readers and the users who follow the default change with every read, so they
 * are left out. The options are in, so an apply with other options gets `plan_changed`.
 */
function hashPlan(plan: Omit<DefinitionPlan, "plan_hash">): string {
  const items = plan.items.map((i) => {
    const out = i.impact === undefined ? { ...i } : { ...i, impact: { stored: i.impact.stored, failing: i.impact.failing } };
    // A migration's own hash covers its stored values, so a write between the plan and the apply changes this hash too.
    if (i.migration !== undefined) out.migration = { ...i.migration, samples: [] };
    return out;
  });
  return createHash("sha256").update(canonicalJson({ ...plan, items })).digest("hex");
}

function address(segment: string, key: string): string {
  return `${segment}/${key}`;
}

function aliasLiveError(key: string, what: "segment" | "preference"): PrefbaseError {
  return new PrefbaseError({ code: "alias_live", status: 409, message: `${key}: this key is a live alias of a renamed ${what}`, hint: "choose another key, or remove the alias first", key });
}

function pastSunset(key: string): PrefbaseError {
  return new PrefbaseError({ code: "invalid_request", status: 400, message: `${key}: sunset is a time in milliseconds later than now`, hint: "set a future sunset, or leave it out", key });
}

function projectNotFound(hint = "check the project key"): PrefbaseError {
  return new PrefbaseError({ code: "project_not_found", status: 404, message: "no project has this key", hint });
}
