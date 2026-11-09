import type { Queryable } from "../db/types.js";
import { PrefbaseError } from "./errors.js";
import type { Constraints, ElementDescriptor, JsonValue, PreferenceDefinition, PreferenceFunctions, PreferenceState, PreferenceType, SegmentScope } from "./types.js";

export interface ProjectRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  state: "active" | "retired";
  definition_version: number;
}

export interface SegmentRow {
  id: string;
  project_id: string;
  key: string;
  scope: SegmentScope;
  position: number;
  description: string | null;
  state: "active" | "retired";
}

/** Where a deprecated preference is going: its dates and the preference that replaces it. */
export interface Deprecation {
  since: number | null;
  sunset: number | null;
  replacedBy: { segment: string; key: string } | null;
}

/** A preference with the definition of its current version (or, for a draft, its newest version). */
export interface LoadedPreference {
  id: string;
  key: string;
  state: PreferenceState;
  segment: string;
  scope: SegmentScope;
  version: number;
  definition: PreferenceDefinition;
  /** Set only when the state is `deprecated`. */
  deprecated: Deprecation | null;
}

export const SERVED_STATES: readonly PreferenceState[] = ["public", "deprecated"];
export const ALL_STATES: readonly PreferenceState[] = ["draft", "public", "deprecated", "retired"];

export async function getProject(q: Queryable, key: string): Promise<ProjectRow> {
  const [row] = await q.query<ProjectRow>(
    "SELECT id, key, name, description, state, definition_version FROM project WHERE key = ?",
    [key],
  );
  if (!row) {
    throw new PrefbaseError({ code: "project_not_found", status: 404, message: "no project has this key", hint: "check the project key" });
  }
  return row;
}

export async function getSegment(q: Queryable, projectId: string, key: string): Promise<SegmentRow> {
  const [row] = await q.query<SegmentRow>(
    "SELECT id, project_id, key, scope, position, description, state FROM segment WHERE project_id = ? AND key = ?",
    [projectId, key],
  );
  if (!row) {
    throw new PrefbaseError({ code: "segment_not_found", status: 404, message: "the project has no segment with this key", hint: "check the segment key" });
  }
  return row;
}

/**
 * Refuses a change that would add to a retired project or segment, or bring a preference back into service there:
 * a new segment or preference, a publish or a restore. 409 `project_retired` or `segment_retired`.
 */
export function assertActive(project: Pick<ProjectRow, "state">, segment?: Pick<SegmentRow, "state" | "key">): void {
  if (project.state === "retired") {
    throw new PrefbaseError({ code: "project_retired", status: 409, message: "the project is retired", hint: "a retired project takes no new segments, preferences or restores" });
  }
  if (segment?.state === "retired") {
    throw new PrefbaseError({
      code: "segment_retired",
      status: 409,
      message: `${segment.key}: the segment is retired`,
      hint: "restore the segment first",
      key: segment.key,
    });
  }
}

interface PreferenceJoinRow {
  id: string;
  key: string;
  state: PreferenceState;
  segment_key: string;
  scope: SegmentScope;
  deprecated_at: number | null;
  sunset_at: number | null;
  replaced_by_key: string | null;
  replaced_by_segment: string | null;
  version: number;
  type: PreferenceType;
  element_json: string | null;
  nullable: number;
  default_json: string | null;
  constraints_json: string | null;
  description: string | null;
  functions_json: string | null;
}

/**
 * Loads the preferences of a project, or of one segment, in the given states.
 * Each comes with the definition of its current version. A draft has no current version, so it comes with its newest.
 */
export async function loadPreferences(
  q: Queryable,
  where: { projectId: string; segmentId?: string; states: readonly PreferenceState[] },
): Promise<LoadedPreference[]> {
  // The states come from the constants above, never from input, so they are safe to inline.
  const states = where.states.map((s) => `'${s}'`).join(", ");
  const params: string[] = [where.projectId];
  let segmentFilter = "";
  if (where.segmentId !== undefined) {
    segmentFilter = " AND s.id = ?";
    params.push(where.segmentId);
  }
  const rows = await q.query<PreferenceJoinRow>(
    `SELECT p.id, p.key, p.state, s.key AS segment_key, s.scope, p.deprecated_at, p.sunset_at,
            r.key AS replaced_by_key, rs.key AS replaced_by_segment,
            v.version, v.type, v.element_json, v.nullable, v.default_json, v.constraints_json, v.description, v.functions_json
       FROM preference p
       JOIN segment s ON s.id = p.segment_id
       JOIN preference_version v ON v.preference_id = p.id
        AND v.version = COALESCE(p.current_version, (SELECT MAX(pv.version) FROM preference_version pv WHERE pv.preference_id = p.id))
       LEFT JOIN preference r ON r.id = p.replaced_by
       LEFT JOIN segment rs ON rs.id = r.segment_id
      WHERE s.project_id = ?${segmentFilter} AND p.state IN (${states})
      ORDER BY s.position, s.key, p.key`,
    params,
  );
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    state: row.state,
    segment: row.segment_key,
    scope: row.scope,
    version: row.version,
    definition: definitionFromRow(row),
    deprecated:
      row.state === "deprecated"
        ? {
            since: row.deprecated_at,
            sunset: row.sunset_at,
            replacedBy: row.replaced_by_key !== null && row.replaced_by_segment !== null ? { segment: row.replaced_by_segment, key: row.replaced_by_key } : null,
          }
        : null,
  }));
}

/** A preference row with its lifecycle columns. */
export interface PreferenceRow {
  id: string;
  key: string;
  state: PreferenceState;
  current_version: number | null;
  replaced_by: string | null;
  deprecated_at: number | null;
  sunset_at: number | null;
  retired_at: number | null;
  last_read_at: number | null;
}

/** The preference with this key in the segment, by its current key only. Throws `preference_not_found`. */
export async function getPreferenceRow(q: Queryable, segmentId: string, key: string): Promise<PreferenceRow> {
  const [row] = await q.query<PreferenceRow>(
    `SELECT id, key, state, current_version, replaced_by, deprecated_at, sunset_at, retired_at, last_read_at
       FROM preference WHERE segment_id = ? AND key = ?`,
    [segmentId, key],
  );
  if (!row) {
    throw new PrefbaseError({
      code: "preference_not_found",
      status: 404,
      message: "the segment has no preference with this key",
      hint: "check the preference key",
      key,
    });
  }
  return row;
}

/** One version of a preference: its definition and whether it is published. Null when the version does not exist. */
export async function loadVersion(
  q: Queryable,
  preferenceId: string,
  version: number,
): Promise<{ definition: PreferenceDefinition; publishedAt: number | null } | null> {
  const [row] = await q.query<DefinitionColumns & { published_at: number | null }>(
    `SELECT type, element_json, nullable, default_json, constraints_json, description, functions_json, published_at
       FROM preference_version WHERE preference_id = ? AND version = ?`,
    [preferenceId, version],
  );
  return row ? { definition: definitionFromRow(row), publishedAt: row.published_at } : null;
}

/** A live alias is one whose `ends_at` is null or later than now. */
const LIVE = "(ends_at IS NULL OR ends_at > ?)";

/** The live aliases of the preferences of one segment: old key to preference id, by old key. */
export async function liveAliases(q: Queryable, segmentId: string, now: number): Promise<{ old_key: string; preference_id: string }[]> {
  return q.query<{ old_key: string; preference_id: string }>(
    `SELECT old_key, preference_id FROM alias WHERE segment_id = ? AND preference_id IS NOT NULL AND ${LIVE} ORDER BY old_key`,
    [segmentId, now],
  );
}

/** True when `key` is a live alias of a preference in the segment. */
export async function isLivePreferenceAlias(q: Queryable, segmentId: string, key: string, now: number): Promise<boolean> {
  const rows = await q.query("SELECT 1 AS hit FROM alias WHERE segment_id = ? AND old_key = ? AND preference_id IS NOT NULL AND " + LIVE, [segmentId, key, now]);
  return rows.length > 0;
}

/** True when `key` is a live alias of a segment in the project. */
export async function isLiveSegmentAlias(q: Queryable, projectId: string, key: string, now: number): Promise<boolean> {
  const rows = await q.query("SELECT 1 AS hit FROM alias WHERE project_id = ? AND old_key = ? AND preference_id IS NULL AND " + LIVE, [projectId, key, now]);
  return rows.length > 0;
}

/** The segment with this key, or the segment a live segment alias with this key points to. Throws `segment_not_found`. */
export async function getSegmentOrAlias(q: Queryable, projectId: string, key: string, now: number): Promise<SegmentRow> {
  const [row] = await q.query<SegmentRow>(
    `SELECT s.id, s.project_id, s.key, s.scope, s.position, s.description, s.state
       FROM segment s
      WHERE s.project_id = ? AND (s.key = ? OR s.id = (
        SELECT a.segment_id FROM alias a WHERE a.project_id = ? AND a.old_key = ? AND a.preference_id IS NULL AND (a.ends_at IS NULL OR a.ends_at > ?)))
      ORDER BY CASE WHEN s.key = ? THEN 0 ELSE 1 END
      LIMIT 1`,
    [projectId, key, projectId, key, now, key],
  );
  if (!row) {
    throw new PrefbaseError({ code: "segment_not_found", status: 404, message: "the project has no segment with this key", hint: "check the segment key" });
  }
  return row;
}

/** The columns of `preference_version` that hold a definition. */
export type DefinitionColumns = Pick<PreferenceJoinRow, "type" | "element_json" | "nullable" | "default_json" | "constraints_json" | "description" | "functions_json">;

export function definitionFromRow(row: DefinitionColumns): PreferenceDefinition {
  const def: PreferenceDefinition = {
    type: row.type,
    nullable: row.nullable === 1,
    default: row.default_json === null ? null : (JSON.parse(row.default_json) as JsonValue),
  };
  if (row.element_json !== null) def.element = JSON.parse(row.element_json) as ElementDescriptor;
  if (row.constraints_json !== null) def.constraints = JSON.parse(row.constraints_json) as Constraints;
  if (row.description !== null) def.description = row.description;
  if (row.functions_json !== null) def.functions = JSON.parse(row.functions_json) as PreferenceFunctions;
  return def;
}

/** The columns of a definition for an INSERT into `preference_version`, in the order of `DEFINITION_INSERT_COLUMNS`. */
export const DEFINITION_INSERT_COLUMNS = "type, element_json, nullable, default_json, constraints_json, description, functions_json";

/** The values of `DEFINITION_INSERT_COLUMNS` for a normalised definition. */
export function definitionRowValues(def: PreferenceDefinition): (string | number | null)[] {
  return [
    def.type,
    def.element === undefined ? null : JSON.stringify(def.element),
    def.nullable === true ? 1 : 0,
    JSON.stringify(def.default),
    def.constraints === undefined ? null : JSON.stringify(def.constraints),
    def.description ?? null,
    def.functions === undefined ? null : JSON.stringify(def.functions),
  ];
}
