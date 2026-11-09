import type { Queryable } from "../db/types.js";
import { classifyChange, convertersFor, type ChangeClass, type ConverterKind } from "./classify.js";
import type { Converter } from "./converters.js";
import { PrefbaseError } from "./errors.js";
import { functionStatus, type FunctionStatus } from "./functions.js";
import { impactPreview, type ImpactPreview } from "./impact.js";
import type { PreferenceAddress } from "./lifecycle.js";
import { ALL_STATES, definitionFromRow, getPreferenceRow, getProject, getSegment, loadPreferences, type DefinitionColumns, type Deprecation } from "./lookup.js";
import { diffFields, type RevisionDiff } from "./revisions.js";
import type { PreferenceDefinition, PreferenceState, SegmentScope } from "./types.js";
import { usageOf, type Usage } from "./usage.js";

/** One published version of a preference. */
export interface VersionInfo {
  version: number;
  definition: PreferenceDefinition;
  note: string | null;
  createdBy: string;
  createdAt: number;
  publishedBy: string | null;
  publishedAt: number | null;
}

/** The pending revision: what it changes, its class and what it would do to stored values. */
export interface PendingRevision {
  key: string;
  version: number;
  definition: PreferenceDefinition;
  note: string | null;
  createdBy: string;
  createdAt: number;
  changes: RevisionDiff["changes"];
  class: ChangeClass;
  reasons: string[];
  impact: ImpactPreview;
  /** A migrating change: the converter kinds that fit, else empty. */
  converters: ConverterKind[];
  /** The converter the revision holds for its migration, or null. */
  converter: Converter | null;
}

/** Everything the admin needs about one preference. It holds no user value except the impact samples. */
export interface PreferenceDetail {
  segment: string;
  scope: SegmentScope;
  key: string;
  state: PreferenceState;
  /** The current version. A draft has none published, so this is its unpublished version 1. */
  version: number;
  definition: PreferenceDefinition;
  deprecated: Deprecation | null;
  retiredAt: number | null;
  pending: PendingRevision | null;
  /** The published versions, the newest first. */
  versions: VersionInfo[];
  /** The live aliases: old keys that still reach this preference. */
  aliases: { key: string; endsAt: number | null }[];
  usage: Omit<Usage, "key">;
  /** The status of each function of the current version: what reads serve, the last run and its error. Null without functions. */
  functions: { options?: FunctionStatus; default?: FunctionStatus } | null;
}

interface VersionRow extends DefinitionColumns {
  version: number;
  converter_json: string | null;
  note: string | null;
  created_by: string;
  created_at: number;
  published_by: string | null;
  published_at: number | null;
}

/** One preference with its versions, pending revision, aliases and usage. Read-only. */
export async function preferenceDetail(q: Queryable, input: PreferenceAddress & { now?: () => number }): Promise<PreferenceDetail> {
  const now = (input.now ?? Date.now)();
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const row = await getPreferenceRow(q, segment.id, input.key);
  const loaded = (await loadPreferences(q, { projectId: project.id, segmentId: segment.id, states: ALL_STATES })).find((p) => p.id === row.id);
  if (!loaded) throw new Error("preference row missing right after its lookup");
  const versions = await versionRows(q, row.id);
  const aliases = await q.query<{ old_key: string; ends_at: number | null }>(
    "SELECT old_key, ends_at FROM alias WHERE preference_id = ? AND (ends_at IS NULL OR ends_at > ?) ORDER BY old_key",
    [row.id, now],
  );
  const { lastReadAt, readers } = await usageOf(q, input);
  return {
    segment: segment.key,
    scope: segment.scope,
    key: row.key,
    state: row.state,
    version: loaded.version,
    definition: loaded.definition,
    deprecated: loaded.deprecated,
    retiredAt: row.retired_at,
    pending: await pendingFrom(q, input, row.current_version, versions, now),
    versions: versions.filter((v) => v.published_at !== null).map(versionInfo),
    aliases: aliases.map((a) => ({ key: a.old_key, endsAt: a.ends_at })),
    usage: { lastReadAt, readers },
    functions: await functionStatus(q, loaded, now),
  };
}

/** The pending revision of a preference. Fails with `no_pending_revision`. Read-only. */
export async function pendingRevision(q: Queryable, input: PreferenceAddress & { now?: () => number }): Promise<PendingRevision> {
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const row = await getPreferenceRow(q, segment.id, input.key);
  const pending = await pendingFrom(q, input, row.current_version, await versionRows(q, row.id), (input.now ?? Date.now)());
  if (pending === null) {
    throw new PrefbaseError({ code: "no_pending_revision", status: 404, message: `${input.key}: the preference has no pending revision`, hint: "create a revision first", key: input.key });
  }
  return pending;
}

async function versionRows(q: Queryable, preferenceId: string): Promise<VersionRow[]> {
  return q.query<VersionRow>(
    `SELECT version, type, element_json, nullable, default_json, constraints_json, description, functions_json, converter_json, note, created_by, created_at, published_by, published_at
       FROM preference_version WHERE preference_id = ? ORDER BY version DESC`,
    [preferenceId],
  );
}

/** The version after the current one, when it is not published. A draft has no current version, so it has none. */
async function pendingFrom(q: Queryable, address: PreferenceAddress, currentVersion: number | null, rows: VersionRow[], now: number): Promise<PendingRevision | null> {
  if (currentVersion === null) return null;
  const pending = rows.find((r) => r.version === currentVersion + 1 && r.published_at === null);
  const current = rows.find((r) => r.version === currentVersion);
  if (!pending || !current) return null;
  const from = definitionFromRow(current);
  const to = definitionFromRow(pending);
  const change = classifyChange(from, to);
  return {
    key: address.key,
    version: pending.version,
    definition: to,
    note: pending.note,
    createdBy: pending.created_by,
    createdAt: pending.created_at,
    changes: diffFields(from, to),
    class: change.class,
    reasons: change.reasons,
    impact: await impactPreview(q, { ...address, definition: to, now: () => now }),
    converters: convertersFor(from, to),
    converter: pending.converter_json === null ? null : (JSON.parse(pending.converter_json) as Converter),
  };
}

function versionInfo(r: VersionRow): VersionInfo {
  return {
    version: r.version,
    definition: definitionFromRow(r),
    note: r.note,
    createdBy: r.created_by,
    createdAt: r.created_at,
    publishedBy: r.published_by,
    publishedAt: r.published_at,
  };
}
