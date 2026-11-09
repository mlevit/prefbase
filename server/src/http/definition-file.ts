import { z } from "zod";
import type { Db } from "../db/types.js";
import { applyDefinition, exportDefinition, planDefinition, type DefinitionFile, type PlanOptions } from "../domain/index.js";
import { Functions, identity } from "./admin.js";
import { changeContext, mayPublishFunctions, requireInteractiveForFunction } from "./auth.js";
import { Converter } from "./migrations.js";
import { param, type AppContext, type Routes } from "./routes.js";

export interface DefinitionFileDeps {
  db: Db;
  now: () => number;
}

// ---- Schemas: the file, the plan and the apply. The upstream design notes, "Definition files", describes each field. ----

const Millis = z.number().int().describe("Milliseconds since the epoch");
const State = z.enum(["draft", "public", "deprecated", "retired"]);
const FilePreference = z.strictObject({
  key: z.string(),
  type: z.string().describe("int, double, string, bool, list or map"),
  element: z.unknown().optional().describe("list and map only"),
  nullable: z.boolean().optional().describe("Default false"),
  default: z.unknown(),
  constraints: z.record(z.string(), z.unknown()).optional(),
  description: z.string().optional(),
  functions: Functions.optional().describe(
    "The apply saves new or changed function source as a draft or a pending revision, for a signed-in admin only. A token's plan refuses it. A signed-in admin publishes it",
  ),
  state: State.optional().describe("Default public"),
  sunset: Millis.nullable().optional().describe("With state deprecated only"),
  replacedBy: z.string().nullable().optional().describe('With state deprecated only: "<segment>/<key>"'),
  renamedFrom: z.string().optional().describe("The old key. Renamed once: when the old key exists and the new one does not"),
  migrate: z
    .record(z.string(), Converter)
    .optional()
    .describe('Converters by the version they migrate from: { "3": { "kind": "parse" } }. A migrating change runs the one for the server\'s version. Skipped once the preference is past it'),
  version: z.number().int().optional().describe("Ignored. Accepted so a saved /api/v1 listing applies as it is"),
  deprecated: z
    .strictObject({ since: Millis.nullable().optional(), sunset: Millis.nullable().optional(), replacedBy: z.string().nullable().optional() })
    .optional()
    .describe("The /api/v1 form of sunset and replacedBy. since is ignored"),
});
const File = z
  .strictObject({
    project: z.string().describe("The project key. It must be the project in the path"),
    definition_version: z.number().int().min(0).describe("The project's definition_version when the file was exported"),
    segments: z.array(
      z.strictObject({
        key: z.string(),
        scope: z.enum(["user", "project"]),
        description: z.string().optional(),
        preferences: z.array(FilePreference),
      }),
    ),
  })
  .describe("A project's definition. GET .../definition writes one");
const PlanBody = z.strictObject({
  definition: File,
  expected_definition_version: z.number().int().min(0).optional().describe("Default: the file's definition_version"),
  prune: z.boolean().optional().describe("Retire each published preference the file does not list. Default false"),
  force: z.boolean().optional().describe("Plan even when the server's definition_version is past the file's. Default false"),
  createProject: z.boolean().optional().describe("Create the project when it does not exist, with its key as its name. Default false"),
});
const ApplyBody = PlanBody.extend({ plan_hash: z.string().describe("The plan_hash of the plan of this file with these options") });
const Summary = z.object({
  create: z.number().int(),
  unchanged: z.number().int(),
  revise: z.number().int(),
  move: z.number().int(),
  rename: z.number().int(),
  retire: z.number().int(),
  refused: z.number().int(),
  changes: z.number().int().describe("Every item that is not unchanged"),
  applicable: z.boolean().describe("False when an item is refused or a revise is migrating"),
});
const Item = z.object({
  target: z.enum(["project", "segment", "preference"]),
  action: z.enum(["create", "unchanged", "revise", "move", "rename", "retire", "refused"]),
  segment: z.string().optional().describe("The segment key, or the project key for target project"),
  key: z.string().optional().describe("The preference key, after any rename"),
  scope: z.enum(["user", "project"]).optional(),
  description: z.string().nullable().optional(),
  state: State.optional(),
  definition: z.record(z.string(), z.unknown()).optional(),
  sunset: Millis.nullable().optional(),
  replacedBy: z.string().nullable().optional(),
  renamedFrom: z.string().optional(),
  from: State.optional(),
  to: State.optional(),
  steps: z.array(z.enum(["publish", "deprecate", "retire", "restore"])).optional(),
  class: z.enum(["safe", "widening", "migrating"]).optional(),
  reasons: z.array(z.string()).optional(),
  changes: z.array(z.object({ field: z.string(), before: z.unknown().optional(), after: z.unknown().optional() })).optional(),
  impact: z.record(z.string(), z.unknown()).optional().describe("Stored and failing values, who follows the default, samples and readers"),
  converters: z.array(z.string()).optional().describe("A migrating revise: the converter kinds that fit"),
  version: z.number().int().optional().describe("A migrating revise: the server's version, which a migrate block names"),
  migration: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("A migrating revise with a migrate block: the migration's dry run (fromVersion, toVersion, converter, counts, samples, planHash). The apply runs it"),
  pending: z.boolean().optional().describe("A revise that holds function source: the apply saves it as a pending revision and does not publish it"),
  draft: z.boolean().optional().describe("A revise of a draft: the apply changes the draft in place. Nothing serves a draft, so it has no class, reasons or impact"),
  note: z.string().optional(),
  code: z.string().optional(),
  status: z.number().int().optional(),
  error: z.string().optional(),
  hint: z.string().optional(),
  expected: z.string().optional(),
});
const Blocked = z.object({
  segment: z.string().optional(),
  key: z.string().optional(),
  code: z.string(),
  status: z.number().int(),
  error: z.string(),
  hint: z.string(),
  expected: z.string().optional(),
});
const Plan = z.object({
  project: z.string(),
  definition_version: z.number().int().describe("The server's definition_version now. 0 for a project that does not exist yet"),
  expected_definition_version: z.number().int(),
  prune: z.boolean(),
  force: z.boolean(),
  createProject: z.boolean(),
  items: z.array(Item),
  summary: Summary,
  blocked: z.array(Blocked),
  plan_hash: z.string().describe("Send it back with PUT .../definition to apply this plan"),
});
const Applied = z.object({ project: z.string(), plan_hash: z.string(), definition_version: z.number().int().describe("After the apply"), summary: Summary });

// ---- Routes ----

const PATH = "/api/admin/projects/:project/definition";

/** Adds the definition file routes: export, plan and apply. */
export function addDefinitionFileRoutes(routes: Routes, { db, now }: DefinitionFileDeps): void {
  // `interactive`: the plan of a token without the functions scope refuses each item that brings in new or changed
  // function source. Source that the server has already round-trips, so such a token can still apply a file of a
  // project that has functions.
  const options = (c: AppContext, body: z.output<typeof PlanBody>): PlanOptions => ({
    prune: body.prune === true,
    force: body.force === true,
    createProject: body.createProject === true,
    ...(body.expected_definition_version !== undefined ? { expectedDefinitionVersion: body.expected_definition_version } : {}),
    now,
    interactive: mayPublishFunctions(identity(c)),
  });
  // The reserved type `function` is refused before the plan for a token without the functions scope, as before. The
  // domain checks each step again.
  const guard = (c: AppContext, file: DefinitionFile) => requireInteractiveForFunction(identity(c), file.segments.some((s) => s.preferences.some((p) => p.type === "function")));

  routes.add(
    {
      method: "get",
      path: PATH,
      summary: "Export the project's definition as a file: every active segment and every preference in any state. A pending revision is not part of it.",
      auth: "admin",
      status: 200,
      response: File,
      errors: [404],
    },
    async (c) => c.json(await exportDefinition(db, param(c, "project"))),
  );
  routes.add(
    {
      method: "post",
      path: `${PATH}/plan`,
      summary:
        "Plan a definition file against the project: each item and its action, a summary and a plan_hash. Writes nothing. 409 stale_definition when the server is past the file's definition_version and the plan changes something.",
      auth: "admin",
      body: PlanBody,
      status: 200,
      response: Plan,
      errors: [404, 409, 422],
    },
    async (c, { body }) => {
      guard(c, body.definition);
      return c.json(await planDefinition(db, param(c, "project"), body.definition, options(c, body)));
    },
  );
  routes.add(
    {
      method: "put",
      path: PATH,
      summary:
        "Apply a definition file in one transaction. It plans again and refuses with plan_changed unless plan_hash matches. A blocked plan (a refused item, or needs_migration) applies nothing.",
      auth: "admin",
      body: ApplyBody,
      status: 200,
      response: Applied,
      errors: [400, 404, 409, 410, 422],
    },
    async (c, { body }) => {
      guard(c, body.definition);
      return c.json(await applyDefinition(db, param(c, "project"), body.definition, { ...options(c, body), planHash: body.plan_hash }, changeContext(identity(c), now)));
    },
  );
}
