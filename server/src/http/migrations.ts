import { z } from "zod";
import type { Db } from "../db/types.js";
import { CONVERTER_KINDS, listMigrations, migratePreference, ON_FAIL, replacePreference, undoMigration } from "../domain/index.js";
import { identity } from "./admin.js";
import { changeContext } from "./auth.js";
import { param, type AppContext, type Routes } from "./routes.js";

export interface MigrationDeps {
  db: Db;
  now: () => number;
}

// ---- Schemas. The upstream design notes, "Migrations of stored values", describes each field. ----

const Millis = z.number().int().describe("Milliseconds since the epoch");
/** A converter: declarative data. The domain checks that its kind fits the change. */
export const Converter = z
  .strictObject({
    kind: z.enum(CONVERTER_KINDS).describe("parse, format, wrap, first, map, clamp, truncate or default. The refusal of a migrating change names the kinds that fit"),
    onFail: z.enum(ON_FAIL).optional().describe("A value that cannot fit. default (the default): the reader gets the new default. drop: drop the failing items, or the value. abort: refuse the run"),
    table: z.record(z.string(), z.unknown()).optional().describe("map only: the old value as text to the new value"),
  })
  .describe("Turns a stored value of the old definition into one of the new");
const Counts = z.object({
  total: z.number().int(),
  converted: z.number().int(),
  unchanged: z.number().int(),
  defaulted: z.number().int().describe("The override goes: the reader gets the new default"),
  dropped: z.number().int(),
  failed: z.number().int().describe("onFail abort: the real run refuses with convert_failed while this is above 0"),
});
const Samples = z
  .array(z.object({ before: z.string(), after: z.string(), outcome: z.enum(["converted", "unchanged", "defaulted", "dropped", "failed"]) }))
  .describe("Up to three stored values as JSON text, changed ones first. after is what a reader gets. No user id");
const Plan = z.object({
  dryRun: z.boolean(),
  key: z.string(),
  fromVersion: z.number().int(),
  toVersion: z.number().int(),
  converter: Converter,
  counts: Counts,
  samples: Samples,
  planHash: z.string().describe("Send it back as confirm to run this plan. A write of the preference changes it"),
  runId: z.string().optional().describe("The real run"),
  definitionVersion: z.number().int().optional().describe("The real run: after the publish"),
});
const Migrate = z.strictObject({
  converter: Converter.optional().describe("Default: the converter the pending revision holds"),
  confirm: z.string().optional().describe("The planHash of a dry run. Without it, the call is a dry run and changes nothing"),
});
const Confirm = z.strictObject({ confirm: z.string().optional().describe("The planHash of a dry run. Without it, the call is a dry run and changes nothing") });
const Undo = z.object({
  dryRun: z.boolean(),
  key: z.string(),
  runId: z.string(),
  fromVersion: z.number().int().describe("The version the migration published"),
  toVersion: z.number().int().describe("The new version the undo publishes"),
  restoresVersion: z.number().int().describe("The version whose definition comes back"),
  counts: z.object({ restored: z.number().int(), kept: z.number().int().describe("Values a write changed after the migration. They stay") }),
  expiresAt: Millis.describe("When the undo copies expire"),
  planHash: z.string(),
  definitionVersion: z.number().int().optional(),
});
const Address = z.object({ segment: z.string(), key: z.string() });
const Replace = z.strictObject({
  by: Address.describe("A public preference of the same project and scope that takes over"),
  converter: Converter.optional().describe('Seeds the new preference and converts each forwarded write. Default { "kind": "default", "onFail": "drop" }: what fits is kept'),
  sunsetAt: Millis.describe("The planned retirement of this preference: later than now"),
  confirm: z.string().optional().describe("The planHash of a dry run. Without it, the call is a dry run and changes nothing"),
});
const Replaced = z.object({
  dryRun: z.boolean(),
  from: Address,
  to: Address,
  converter: Converter,
  sunsetAt: Millis,
  counts: Counts.extend({ skipped: z.number().int().describe("Owners that have a value of the new preference already: never overwritten") }),
  samples: Samples,
  planHash: z.string(),
  runId: z.string().optional(),
  definitionVersion: z.number().int().optional(),
});
const Runs = z.object({
  migrations: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["in_place", "replace"]),
      state: z.enum(["running", "done", "failed", "undone"]),
      fromVersion: z.number().int(),
      toVersion: z.number().int(),
      converter: z.unknown(),
      counts: z.object({ converted: z.number().int(), defaulted: z.number().int(), dropped: z.number().int(), failed: z.number().int() }),
      replacedBy: Address.nullable(),
      startedBy: z.string(),
      startedAt: Millis,
      finishedAt: Millis.nullable(),
      undoneAt: Millis.nullable(),
      undoUntil: Millis.nullable().describe("A done in-place run: when its undo copies expire"),
    }),
  ),
});

// ---- Routes ----

const K = "/api/admin/projects/:project/segments/:segment/preferences/:key";

/**
 * Adds the routes that change stored values: the migration of a pending revision, its undo, and a replace. Each is a
 * dry run without `confirm`. An admin token may run them, because the plan hash gates the change. Function source
 * still needs a person or the functions scope: the domain refuses a token without the scope whose run would publish it
 * (`function_needs_session`).
 */
export function addMigrationRoutes(routes: Routes, { db, now }: MigrationDeps): void {
  const ctx = (c: AppContext) => changeContext(identity(c), now);
  const pref = (c: AppContext) => ({ project: param(c, "project"), segment: param(c, "segment"), key: param(c, "key") });

  routes.add(
    {
      method: "post",
      path: `${K}/revision/migrate`,
      summary:
        "Migrate the stored values to the pending revision and publish it. Without confirm: a dry run with counts, samples and a planHash. With confirm: one transaction. A write of the preference answers 409 migration_in_progress while it runs.",
      auth: "admin",
      body: Migrate,
      status: 200,
      response: Plan,
      errors: [404, 409, 410, 422],
    },
    async (c, { body }) => c.json(await migratePreference(db, { ...pref(c), ...body }, ctx(c))),
  );
  routes.add(
    { method: "get", path: `${K}/migrations`, summary: "The migration and replace runs of a preference, the newest first.", auth: "admin", status: 200, response: Runs, errors: [404] },
    async (c) => c.json({ migrations: await listMigrations(db, pref(c)) }),
  );
  routes.add(
    {
      method: "post",
      path: `${K}/migration/undo`,
      summary:
        "Undo the latest migration within 30 days: the old values come back and the old definition is published again as a new version. Without confirm: a dry run with a planHash.",
      auth: "admin",
      body: Confirm,
      status: 200,
      response: Undo,
      errors: [404, 409, 410],
    },
    async (c, { body }) => c.json(await undoMigration(db, { ...pref(c), ...body }, ctx(c))),
  );
  routes.add(
    {
      method: "post",
      path: `${K}/replace`,
      summary:
        "A public preference of the same scope takes over from this public one: the converter seeds it once, this one is deprecated with replacedBy and sunsetAt, and each later write of this key is converted forward (never backward). Without confirm: a dry run with a planHash.",
      auth: "admin",
      body: Replace,
      status: 200,
      response: Replaced,
      errors: [400, 404, 409, 422],
    },
    async (c, { body }) => c.json(await replacePreference(db, { ...pref(c), ...body }, ctx(c))),
  );
}
