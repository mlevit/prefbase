import { z } from "zod";
import type { Db } from "../db/types.js";
import {
  createRevision,
  deletePreview,
  deleteProject,
  discardDraft,
  discardRevision,
  movePreference,
  pendingRevision,
  preferenceDetail,
  publishRevision,
  purgeRetired,
  readyToRetire,
  removeAlias,
  renamePreference,
  renameSegment,
  restoreSegment,
  retireProject,
  retireSegment,
  updateDraft,
  updateProject,
  updateSegment,
  type RevisionPatch,
} from "../domain/index.js";
import { Functions, identity, Key, ProjectInfo } from "./admin.js";
import { changeContext, requireInteractiveForFunction } from "./auth.js";
import { Converter } from "./migrations.js";
import { param, type AppContext, type Routes } from "./routes.js";

export interface LifecycleDeps {
  db: Db;
  now: () => number;
}

// ---- Schemas ----

const Millis = z.number().int().describe("Milliseconds since the epoch");
const Address = z.object({ segment: z.string(), key: z.string() });
const DefinitionOut = z.record(z.string(), z.unknown()).describe("A definition: type, element, nullable, default, constraints, description");
const Change = z.object({ field: z.string(), before: z.unknown().optional(), after: z.unknown().optional() });
const ClassEnum = z.enum(["safe", "widening", "migrating"]).describe("safe and widening publish at once. migrating needs a migration: POST .../revision/migrate");
const Impact = z.object({
  key: z.string(),
  class: ClassEnum,
  reasons: z.array(z.string()),
  stored: z.object({ users: z.number().int(), project: z.number().int() }).describe("How many stored values the preference has"),
  failing: z.number().int().describe("How many stored values fail the new definition. Their readers get the new default"),
  followingDefault: z.number().int().describe("Who sees a new default at once: users with no stored value, or 1 for a project segment with none"),
  samples: z.array(z.object({ before: z.string(), after: z.string(), fits: z.boolean() })).describe("Up to three stored values as JSON text, failing ones first. No user id"),
  readers: z.array(z.string()).describe("The names of the tokens that read the preference in the last 30 days"),
});
const Pending = z.object({
  key: z.string(),
  version: z.number().int(),
  definition: DefinitionOut,
  note: z.string().nullable(),
  createdBy: z.string(),
  createdAt: Millis,
  changes: z.array(Change),
  class: ClassEnum,
  reasons: z.array(z.string()),
  impact: Impact,
  converters: z.array(z.string()).describe("A migrating change: the converter kinds that fit. Else empty"),
  converter: Converter.nullable().describe("The converter its migration runs, or null"),
});
const Deprecation = z.object({ since: Millis.nullable(), sunset: Millis.nullable(), replacedBy: Address.nullable() });
const State = z.enum(["draft", "public", "deprecated", "retired"]);
/** The status of one function: what reads serve, and its last run. */
export const FunctionStatus = z.object({
  source: z.enum(["function", "fallback", "function_error"]).describe("function: a good result. function_error: the last run failed. fallback: no run has finished yet"),
  fetchedAt: Millis.nullable().describe("When the served result was made. Null while the fallback is served"),
  stale: z.boolean().describe("The served result is past its TTL, or its last run failed"),
  error: z.string().nullable().describe("The code of the last failed run, such as timeout or invalid_result. Never a value"),
  sourceHash: z.string().describe("SHA-256 (hex) of the source"),
  ttlSeconds: z.number().int(),
  lastRunAt: Millis.nullable(),
  durationMs: z.number().int().nullable(),
  errorCount: z.number().int().describe("Failed runs since the last success"),
  nextRunAt: Millis.nullable().describe("When the next run is due. A read starts it"),
});
const Detail = z.object({
  segment: z.string(),
  scope: z.enum(["user", "project"]),
  key: z.string(),
  state: State,
  version: z.number().int().describe("The current version. A draft's is its unpublished version 1"),
  definition: DefinitionOut,
  deprecated: Deprecation.nullable(),
  retiredAt: Millis.nullable(),
  pending: Pending.nullable(),
  versions: z.array(
    z.object({
      version: z.number().int(),
      definition: DefinitionOut,
      note: z.string().nullable(),
      createdBy: z.string(),
      createdAt: Millis,
      publishedBy: z.string().nullable(),
      publishedAt: Millis.nullable(),
    }),
  ),
  aliases: z.array(z.object({ key: z.string(), endsAt: Millis.nullable() })).describe("The live aliases: old keys that still reach this preference"),
  usage: z.object({ lastReadAt: Millis.nullable(), readers: z.array(z.object({ name: z.string(), lastReadAt: Millis })) }),
  functions: z
    .object({ options: FunctionStatus.optional(), default: FunctionStatus.optional() })
    .nullable()
    .describe("The status of each function of the current version. The source is in definition.functions. Null without functions"),
});
const Patch = z
  .looseObject({
    type: z.string().optional(),
    element: z.unknown().optional().describe("null removes it"),
    nullable: z.boolean().optional(),
    default: z.unknown().optional(),
    constraints: z.record(z.string(), z.unknown()).nullable().optional().describe("Replaces all constraints. null removes them"),
    description: z.string().nullable().optional().describe("null removes it"),
    functions: Functions.nullable().optional().describe("Replaces both functions. null removes them. Needs a signed-in admin or an admin token with the functions scope"),
  })
  .describe("The fields to change. A field replaces the old one whole. Any other field is refused with invalid_definition");
const RevisionCreate = z.strictObject({
  patch: Patch,
  note: z.string().max(1000).optional(),
  converter: Converter.optional().describe("A migrating change only: the converter its migration runs"),
});
const PublishedRevision = z.object({ key: z.string(), version: z.number().int(), class: ClassEnum, reasons: z.array(z.string()), definitionVersion: z.number().int() });
const DraftEdit = z.strictObject({ patch: Patch, note: z.string().max(1000).optional().describe("Replaces the draft's note. Left out: the note stays") });
const DraftOut = z.object({
  key: z.string(),
  state: z.literal("draft"),
  version: z.number().int().describe("Always 1: the edit changes the draft's unpublished version, and makes no new one"),
  definition: DefinitionOut,
  changes: z.array(Change),
});
const DraftDiscard = z.strictObject({ confirm: z.string().optional().describe("The preference key. Anything else, or nothing, is refused with confirm_mismatch") });
const Discarded = z.object({ segment: z.string(), key: z.string(), type: z.string(), versions: z.number().int().describe("The version rows deleted") });
const Move = z.strictObject({
  to: z.enum(["public", "deprecated", "retired"]).describe("draft to public publishes. A move back to draft does not exist"),
  sunsetAt: Millis.nullable().optional().describe("With a deprecation only: a time later than now. A sunset retires nothing by itself"),
  replacedBy: Address.nullable().optional().describe("With a deprecation only: another preference of the project"),
});
const Lifecycle = z.object({
  key: z.string(),
  state: State,
  deprecatedAt: Millis.nullable(),
  sunsetAt: Millis.nullable(),
  replacedBy: Address.nullable(),
  retiredAt: Millis.nullable(),
  definitionVersion: z.number().int(),
});
const Rename = z.strictObject({ newKey: Key, endsAt: Millis.nullable().optional().describe("When the alias of the old key ends. Left out: it lives until it is removed") });
const Renamed = z.object({ key: z.string(), alias: z.object({ key: z.string(), endsAt: Millis.nullable() }), definitionVersion: z.number().int() });
const SegmentInfo = z.object({
  id: z.string(),
  project: z.string(),
  key: z.string(),
  scope: z.enum(["user", "project"]),
  position: z.number().int(),
  description: z.string().nullable(),
  state: z.enum(["active", "retired"]),
  retiredAt: Millis.nullable(),
});
const SegmentUpdate = z.strictObject({
  description: z.string().max(2000).nullable().optional().describe("null removes it"),
  position: z.number().int().min(0).optional().describe("The 0-based place in the list of segments. The others close up"),
});
const ProjectUpdate = z.strictObject({ name: z.string().optional().describe("1 to 200 characters"), description: z.string().max(2000).nullable().optional().describe("null removes it") });
const UsageQuery = z.object({ quietDays: z.coerce.number().int().min(1).max(36500).default(30).describe("Days without a read") });
const Usage = z.object({
  quietDays: z.number().int(),
  readyToRetire: z
    .array(z.object({ segment: z.string(), key: z.string(), deprecatedAt: Millis.nullable(), lastReadAt: Millis.nullable() }))
    .describe("The deprecated preferences that nobody read for quietDays days"),
});
const Purge = z.strictObject({
  olderThanDays: z.number().int().min(90).optional().describe("At least 90, the restore window. Default 90"),
  confirm: z.string().optional().describe("The planHash of a dry run. Without it, the call is a dry run and deletes nothing"),
});
const PurgePlan = z.object({
  dryRun: z.boolean(),
  olderThanDays: z.number().int(),
  preferences: z.array(z.object({ segment: z.string(), key: z.string(), values: z.number().int() })),
  total: z.number().int(),
  planHash: z.string().describe("Send it back as confirm to delete these values"),
});
const Counts = z
  .object({
    segments: z.number().int(),
    preferences: z.number().int(),
    versions: z.number().int().describe("Stored versions of a definition, published or pending"),
    aliases: z.number().int().describe("Old keys of renamed preferences and segments"),
    users: z.number().int(),
    values: z.number().int().describe("Stored values"),
    revisions: z.number().int().describe("The revision counters that If-Match compares"),
    tokens: z.number().int(),
    reads: z.number().int().describe("Usage rows: which token read which preference"),
    migrationRuns: z.number().int(),
    undoCopies: z.number().int(),
    functionResults: z.number().int().describe("Cached results of options and default functions"),
  })
  .describe("Rows of each kind");
const DeletePreviewOut = z.object({
  key: z.string(),
  name: z.string(),
  state: z.enum(["active", "retired"]),
  removes: Counts.describe("What a delete removes"),
  keeps: z.object({ audit: z.number().int().describe("Audit rows. They stay, with no project") }),
  tokensUsedRecently: z.number().int().describe("Live project tokens used within the last 24 hours: an app still uses the project"),
});
const ProjectDelete = z.strictObject({ confirm: z.string().optional().describe("The project key. Anything else, or nothing, is refused with confirm_mismatch") });
const Deleted = z.object({
  key: z.string(),
  name: z.string(),
  removed: Counts.describe("What the delete removed"),
  kept: z.object({ audit: z.number().int().describe("Audit rows kept, now with no project") }),
});

// ---- Routes ----

const P = "/api/admin/projects/:project";
const S = `${P}/segments/:segment`;
const K = `${S}/preferences/:key`;

/** Adds the lifecycle routes of `/api/admin`: project and segment changes, and each step of a preference's life. */
export function addLifecycleRoutes(routes: Routes, { db, now }: LifecycleDeps): void {
  const ctx = (c: AppContext) => changeContext(identity(c), now);
  const project = (c: AppContext) => param(c, "project");
  const segment = (c: AppContext) => ({ project: param(c, "project"), segment: param(c, "segment") });
  const pref = (c: AppContext) => ({ ...segment(c), key: param(c, "key") });

  // Projects.
  routes.add(
    { method: "patch", path: P, summary: "Change a project's name or description.", auth: "admin", body: ProjectUpdate, status: 200, response: ProjectInfo, errors: [404, 422] },
    async (c, { body }) => c.json(await updateProject(db, { project: project(c), ...body }, ctx(c))),
  );
  routes.add(
    { method: "post", path: `${P}/retire`, summary: "Retire a project. Every preference in it must be retired first. There is no way back.", auth: "admin", status: 200, response: ProjectInfo, errors: [404, 409] },
    async (c) => c.json(await retireProject(db, { project: project(c) }, ctx(c))),
  );
  routes.add(
    {
      method: "get",
      path: `${P}/delete-preview`,
      summary: "What a delete of the project removes and keeps, and how many of its tokens were used within the last 24 hours. Changes nothing.",
      auth: "admin",
      status: 200,
      response: DeletePreviewOut,
      errors: [404],
    },
    async (c) => c.json(await deletePreview(db, { project: project(c), now })),
  );
  routes.add(
    {
      method: "delete",
      path: P,
      summary:
        "Delete the project and all its data in one transaction, active or retired. confirm must be the project key. Its tokens stop working. The audit rows stay, with no project. There is no way back.",
      auth: "admin",
      body: ProjectDelete,
      status: 200,
      response: Deleted,
      errors: [404, 409],
    },
    async (c, { body }) => c.json(await deleteProject(db, { project: project(c), ...(body.confirm !== undefined ? { confirm: body.confirm } : {}) }, ctx(c))),
  );
  routes.add(
    {
      method: "get",
      path: `${P}/usage`,
      summary: "The deprecated preferences that nobody read for quietDays days (default 30): ready to retire.",
      auth: "admin",
      query: UsageQuery,
      status: 200,
      response: Usage,
      errors: [404],
    },
    async (c, { query }) => c.json({ quietDays: query.quietDays, readyToRetire: await readyToRetire(db, { project: project(c), quietDays: query.quietDays, now }) }),
  );
  routes.add(
    {
      method: "post",
      path: `${P}/purge-retired`,
      summary: "Delete the stored values of preferences retired more than olderThanDays ago. A dry run unless confirm is the dry run's planHash.",
      auth: "admin",
      body: Purge,
      status: 200,
      response: PurgePlan,
      errors: [404, 409],
    },
    async (c, { body }) => {
      const input = {
        project: project(c),
        ...(body.olderThanDays !== undefined ? { olderThanDays: body.olderThanDays } : {}),
        dryRun: body.confirm === undefined,
        ...(body.confirm !== undefined ? { planHash: body.confirm } : {}),
      };
      return c.json(await purgeRetired(db, input, ctx(c)));
    },
  );

  // Segments.
  routes.add(
    { method: "patch", path: S, summary: "Change a segment's description or its place in the list.", auth: "admin", body: SegmentUpdate, status: 200, response: SegmentInfo, errors: [404] },
    async (c, { body }) => c.json(await updateSegment(db, { ...segment(c), ...body }, ctx(c))),
  );
  routes.add(
    {
      method: "post",
      path: `${S}/rename`,
      summary: "Rename a segment. The old key stays as an alias, for reads and writes, until endsAt or until it is removed.",
      auth: "admin",
      body: Rename,
      status: 200,
      response: Renamed,
      errors: [404, 409, 422],
    },
    async (c, { body }) => c.json(await renameSegment(db, { ...segment(c), newKey: body.newKey, endsAt: body.endsAt ?? null }, ctx(c))),
  );
  routes.add(
    { method: "post", path: `${S}/retire`, summary: "Retire a segment. Every preference in it must be retired first.", auth: "admin", status: 200, response: SegmentInfo, errors: [404, 409] },
    async (c) => c.json(await retireSegment(db, segment(c), ctx(c))),
  );
  routes.add(
    { method: "post", path: `${S}/restore`, summary: "Bring a retired segment back. Its preferences stay retired.", auth: "admin", status: 200, response: SegmentInfo, errors: [404, 409] },
    async (c) => c.json(await restoreSegment(db, segment(c), ctx(c))),
  );

  // One preference.
  routes.add(
    {
      method: "get",
      path: K,
      summary: "One preference: its definition, state, pending revision with diff and impact, published versions, live aliases and usage.",
      auth: "admin",
      status: 200,
      response: Detail,
      errors: [404],
    },
    async (c) => c.json(await preferenceDetail(db, { ...pref(c), now })),
  );
  routes.add(
    {
      method: "patch",
      path: K,
      summary:
        "Change a draft in place: its unpublished version 1, with the patch rules of a revision. No new version, and definition_version stays. Any other state is refused with not_draft: make a revision instead.",
      auth: "admin",
      body: DraftEdit,
      status: 200,
      response: DraftOut,
      errors: [404, 409, 422],
    },
    async (c, { body }) => {
      // The same guard as a revision. The domain checks the merged definition too, so a patch that keeps the draft's
      // function source needs a person or the functions scope as well.
      requireInteractiveForFunction(identity(c), body.patch.type === "function" || (body.patch.functions !== undefined && body.patch.functions !== null));
      return c.json(await updateDraft(db, { ...pref(c), patch: body.patch as RevisionPatch, ...(body.note !== undefined ? { note: body.note } : {}) }, ctx(c)));
    },
  );
  routes.add(
    {
      method: "delete",
      path: K,
      summary:
        "Discard a draft: delete it and its version in one transaction. confirm must be the preference key. Any other state is refused with not_draft, and a draft that another row points at (an old key, a replacedBy) with preference_in_use. The key is free afterwards.",
      auth: "admin",
      body: DraftDiscard,
      status: 200,
      response: Discarded,
      errors: [404, 409],
    },
    async (c, { body }) => c.json(await discardDraft(db, { ...pref(c), ...(body.confirm !== undefined ? { confirm: body.confirm } : {}) }, ctx(c))),
  );
  routes.add(
    {
      method: "post",
      path: `${K}/revision`,
      summary: "Make a pending revision of a public or deprecated preference. Answers with its diff, class and impact. Nothing serves it until it is published.",
      auth: "admin",
      body: RevisionCreate,
      status: 201,
      response: Pending,
      errors: [404, 409, 410, 422],
    },
    async (c, { body }) => {
      // The domain checks the merged definition too, so a patch that keeps the old function source is covered.
      requireInteractiveForFunction(identity(c), body.patch.type === "function" || (body.patch.functions !== undefined && body.patch.functions !== null));
      await createRevision(
        db,
        { ...pref(c), patch: body.patch as RevisionPatch, ...(body.note !== undefined ? { note: body.note } : {}), ...(body.converter !== undefined ? { converter: body.converter } : {}) },
        ctx(c),
      );
      return c.json(await pendingRevision(db, { ...pref(c), now }), 201);
    },
  );
  routes.add(
    { method: "get", path: `${K}/revision`, summary: "The pending revision, with its diff, class and impact.", auth: "admin", status: 200, response: Pending, errors: [404] },
    async (c) => c.json(await pendingRevision(db, { ...pref(c), now })),
  );
  routes.add({ method: "delete", path: `${K}/revision`, summary: "Discard the pending revision.", auth: "admin", status: 204, errors: [404] }, async (c) => {
    await discardRevision(db, pref(c), ctx(c));
    return c.body(null, 204);
  });
  routes.add(
    {
      method: "post",
      path: `${K}/revision/publish`,
      summary: "Publish the pending revision. A migrating change is refused with needs_migration, and its hint names the converters that fit: migrate it with POST .../revision/migrate.",
      auth: "admin",
      status: 200,
      response: PublishedRevision,
      errors: [404, 409, 410, 422],
    },
    // The domain refuses a token without the functions scope when the pending revision holds function source.
    async (c) => c.json(await publishRevision(db, pref(c), ctx(c))),
  );
  routes.add(
    {
      method: "post",
      path: `${K}/move`,
      summary: "Move a preference to another state: publish (draft to public), deprecate, retire or restore. Every other move is refused.",
      auth: "admin",
      body: Move,
      status: 200,
      response: Lifecycle,
      errors: [404, 409],
    },
    async (c, { body }) => {
      const input = { ...pref(c), to: body.to, sunsetAt: body.sunsetAt ?? null, replacedBy: body.replacedBy ?? null };
      return c.json(await movePreference(db, input, ctx(c)));
    },
  );
  routes.add(
    {
      method: "post",
      path: `${K}/rename`,
      summary: "Rename a preference. The old key stays as an alias, for reads and writes, until endsAt or until it is removed.",
      auth: "admin",
      body: Rename,
      status: 200,
      response: Renamed,
      errors: [404, 409, 422],
    },
    async (c, { body }) => c.json(await renamePreference(db, { ...pref(c), newKey: body.newKey, endsAt: body.endsAt ?? null }, ctx(c))),
  );
  routes.add(
    { method: "delete", path: `${K}/aliases/:oldKey`, summary: "Remove an alias of this preference, live or ended.", auth: "admin", status: 204, errors: [404] },
    async (c) => {
      await removeAlias(db, { ...segment(c), key: param(c, "oldKey"), of: param(c, "key") }, ctx(c));
      return c.body(null, 204);
    },
  );
}
