import { z } from "zod";
import type { Db } from "../db/types.js";
import { FUNCTION_KINDS, functionStatus, getPreferenceRow, getProject, getSegment, loadVersion, PrefbaseError, writeAudit, type FunctionKind, type PreferenceDefinition } from "../domain/index.js";
import type { FunctionEngine, RunResult } from "../functions/engine.js";
import { RUN_ERROR_CODES, RUN_LIMITS } from "../functions/limits.js";
import { Definition, identity, Key } from "./admin.js";
import { requireInteractiveForFunction } from "./auth.js";
import { FunctionStatus } from "./lifecycle.js";
import { param, type AppContext, type Routes } from "./routes.js";

export interface FunctionRouteDeps {
  db: Db;
  now: () => number;
  engine: FunctionEngine;
}

// ---- Schemas ----

const Kind = z.enum(FUNCTION_KINDS);
const TestBody = z.strictObject({
  kind: Kind.describe("options or default"),
  source: z.string().describe("JavaScript that defines async function run(ctx). At most 16 KB"),
  definition: Definition.optional().describe(
    "The definition in the form, not saved yet: the server checks it like a saved one and checks the result against it. Without it, the result is checked against the newest saved definition",
  ),
});
const NewTestBody = z.strictObject({
  key: Key.describe("The key that the new preference will have. 1 to 64 characters: lowercase letters, digits, '.', '_' or '-', starting with a letter"),
  kind: Kind.describe("options or default"),
  source: z.string().describe("JavaScript that defines async function run(ctx). At most 16 KB"),
  definition: Definition.describe("The whole definition in the form, not saved yet: the server checks it as a create does and checks the result against it"),
});
const Fetch = z.object({
  method: z.string(),
  host: z.string(),
  path: z.string().describe("Without the query. Env values are replaced by [env:NAME]"),
  status: z.number().int().nullable(),
  ms: z.number().int(),
  bytes: z.number().int(),
  error: z.string().optional(),
  refused: z.literal(true).optional().describe("The rules refused the request, so it was never sent"),
});
const RunOut = z.object({
  kind: Kind,
  ok: z.boolean(),
  result: z.unknown().optional().describe("The checked result: options as { value, label? }, or the default value"),
  error: z
    .object({
      code: z.enum(RUN_ERROR_CODES),
      message: z.string().describe("Env values are replaced by [env:NAME]"),
      hint: z.string().optional().describe("What to do about the error, where the server knows: a null result that the preference does not allow"),
    })
    .nullable(),
  logs: z.array(z.string()).describe("console lines, at most 50 of 500 characters. Env values are replaced by [env:NAME]"),
  fetches: z.array(Fetch),
  durationMs: z.number().int(),
  cpuMs: z.number().int().describe(`CPU time in the function's own JavaScript, not wall-clock time. The limit is ${RUN_LIMITS.cpuMs} ms`),
  sourceHash: z.string(),
});
const Refreshed = z.object({
  kind: Kind,
  ok: z.boolean(),
  error: z.object({ code: z.string().describe("A run error code") }).nullable().describe("The code only: a refresh shows no message, log or result"),
  durationMs: z.number().int(),
  status: FunctionStatus,
});

// ---- Routes ----

const K = "/api/admin/projects/:project/segments/:segment/preferences/:key";

/** Adds the routes that run a function: a test run of any source (for a saved preference or a new one), and a refresh of a published function. */
export function addFunctionRoutes(routes: Routes, { db, now, engine }: FunctionRouteDeps): void {
  const pref = (c: AppContext) => ({ project: param(c, "project"), segment: param(c, "segment"), key: param(c, "key") });

  routes.add(
    {
      method: "post",
      path: `${K}/functions/test`,
      summary:
        "Run a function's source without saving it, and check its result against a definition: the body's definition (the form's values, not saved yet), else the preference's newest saved definition (its pending revision, else its current version). It runs with the network and the env, so it needs a signed-in admin or an admin token with the functions scope. Answers with the checked result or the error, the console lines, the times and each fetch.",
      auth: "admin",
      body: TestBody,
      status: 200,
      response: RunOut,
      errors: [404, 422],
    },
    async (c, { body }) => {
      const who = identity(c);
      requireInteractiveForFunction(who, true);
      const definition = body.definition as PreferenceDefinition | undefined;
      return c.json(answer(await engine.test({ ...pref(c), kind: body.kind, source: body.source, ...(definition !== undefined ? { definition } : {}) }, who.actor)));
    },
  );

  routes.add(
    {
      method: "post",
      path: "/api/admin/projects/:project/segments/:segment/functions/test",
      summary:
        "Run a function's source for a preference that does not exist yet, and check its result against the definition in the body. The project and the segment must exist and be active. A default function gets the definition's fallback as the options on offer. It saves nothing. It runs with the network and the env, so it needs a signed-in admin or an admin token with the functions scope. Answers as the test run of a saved preference.",
      auth: "admin",
      body: NewTestBody,
      status: 200,
      response: RunOut,
      errors: [404, 409, 422],
    },
    async (c, { body }) => {
      const who = identity(c);
      requireInteractiveForFunction(who, true);
      const input = { project: param(c, "project"), segment: param(c, "segment"), key: body.key, kind: body.kind, source: body.source, definition: body.definition as PreferenceDefinition };
      return c.json(answer(await engine.testNew(input, who.actor)));
    },
  );

  routes.add(
    {
      method: "post",
      path: `${K}/functions/:kind/refresh`,
      summary: "Run a published function now and store its result. It runs code that a signed-in admin published, so an admin token may call it too.",
      auth: "admin",
      status: 200,
      response: Refreshed,
      errors: [404],
    },
    async (c) => {
      const kind = param(c, "kind");
      const at = pref(c);
      const project = await getProject(db, at.project);
      const segment = await getSegment(db, project.id, at.segment);
      const row = await getPreferenceRow(db, segment.id, at.key);
      // Only a served preference has a published function that reads use.
      const version = row.state === "public" || row.state === "deprecated" ? row.current_version : null;
      const current = version === null ? null : await loadVersion(db, row.id, version);
      if (!(FUNCTION_KINDS as readonly string[]).includes(kind) || version === null || current === null || current.definition.functions?.[kind as FunctionKind] === undefined) {
        throw new PrefbaseError({
          code: "function_not_found",
          status: 404,
          message: `${at.key}: the preference has no published ${kind} function`,
          hint: "refresh options or default of a public or deprecated preference that has that function",
          key: at.key,
        });
      }
      const ref = { preferenceId: row.id, version, kind: kind as FunctionKind };
      // A refresh that is running already is joined, not started again. Its outcome answers this call too.
      const outcome = await engine.refresh(ref, { background: false });
      const status = (await functionStatus(db, { id: row.id, version, definition: current.definition }, now()))?.[ref.kind];
      if (status === undefined) throw new Error("the function to refresh went away during the run");
      // Null: the run was skipped or the function went away meanwhile. The stored status says how it stands.
      const ok = outcome === null ? status.error === null : outcome.ok;
      const code = outcome === null ? status.error : (outcome.error?.code ?? null);
      const durationMs = outcome === null ? (status.durationMs ?? 0) : outcome.durationMs;
      await writeAudit(db, {
        actor: identity(c).actor,
        action: "preference.function.refresh",
        projectId: project.id,
        targetKind: "preference",
        targetId: row.id,
        after: { segment: segment.key, key: row.key, kind: ref.kind, version, sourceHash: status.sourceHash, ok, code, durationMs },
        at: now(),
      });
      return c.json({ kind: ref.kind, ok, error: code === null ? null : { code }, durationMs, status });
    },
  );
}

function answer(r: RunResult) {
  return {
    kind: r.kind,
    ok: r.ok,
    ...(r.result !== undefined ? { result: r.result } : {}),
    error: r.error,
    logs: r.logs,
    fetches: r.fetches,
    durationMs: r.durationMs,
    cpuMs: r.cpuMs,
    sourceHash: r.sourceHash,
  };
}
