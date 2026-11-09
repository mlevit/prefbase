import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "./audit.js";
import { PrefbaseError } from "./errors.js";
import { getProjectInfo, type ProjectInfo } from "./listings.js";
import { getProject } from "./lookup.js";
import type { ChangeContext } from "./types.js";

const MAX_NAME = 200;
const MAX_DESCRIPTION = 2000;

/**
 * Changes a project's name, its description, or both. `description: null` removes it. Neither shows in the
 * /api/v1 definitions, so definition_version stays as it is.
 */
export async function updateProject(db: Db, input: { project: string; name?: string; description?: string | null }, ctx: ChangeContext): Promise<ProjectInfo> {
  if (input.name === undefined && input.description === undefined) throw badRequest("the update changes nothing", "send name, description or both");
  if (input.name !== undefined && (input.name.length === 0 || input.name.length > MAX_NAME)) {
    throw new PrefbaseError({ code: "invalid_definition", status: 422, message: `a project needs a name of 1 to ${MAX_NAME} characters`, hint: "set name" });
  }
  if (input.description !== undefined && input.description !== null && input.description.length > MAX_DESCRIPTION) {
    throw badRequest(`a description is at most ${MAX_DESCRIPTION} characters`, "shorten the description");
  }
  const t = (ctx.now ?? Date.now)();
  return db.transaction(async (tx) => {
    const project = await getProject(tx, input.project);
    const before = { name: project.name, description: project.description };
    const after = { name: input.name ?? project.name, description: input.description === undefined ? project.description : input.description };
    if (after.name === before.name && after.description === before.description) return getProjectInfo(tx, project.key);
    await tx.run("UPDATE project SET name = ?, description = ?, updated_at = ? WHERE id = ?", [after.name, after.description, t, project.id]);
    await writeAudit(tx, { actor: ctx.actor, action: "project.update", projectId: project.id, targetKind: "project", targetId: project.id, before, after, at: t });
    return getProjectInfo(tx, project.key);
  });
}

/**
 * Retires a project. Every preference in it must be retired first (`project_in_use`). A retired project takes no new
 * segment or preference, and no restore (`project_retired`). There is no way back: a project is retired for good.
 */
export async function retireProject(db: Db, input: { project: string }, ctx: ChangeContext): Promise<ProjectInfo> {
  const t = (ctx.now ?? Date.now)();
  return db.transaction(async (tx) => {
    const project = await getProject(tx, input.project);
    if (project.state === "retired") {
      throw new PrefbaseError({
        code: "invalid_transition",
        status: 409,
        message: "the project is already retired",
        hint: "a retired project stays retired",
        expected: "from active: retire (to retired)",
      });
    }
    const [count] = await tx.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM preference p JOIN segment s ON s.id = p.segment_id WHERE s.project_id = ? AND p.state <> 'retired'",
      [project.id],
    );
    const live = Number(count?.n ?? 0);
    if (live > 0) {
      throw new PrefbaseError({
        code: "project_in_use",
        status: 409,
        message: `${live} preference${live === 1 ? " is" : "s are"} not retired`,
        hint: "deprecate and retire each preference of the project first",
        expected: "every preference of the project retired",
      });
    }
    await tx.run("UPDATE project SET state = 'retired', retired_at = ?, updated_at = ? WHERE id = ? AND state = 'active'", [t, t, project.id]);
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "project.retire",
      projectId: project.id,
      targetKind: "project",
      targetId: project.id,
      before: { state: "active" },
      after: { state: "retired", retiredAt: t },
      at: t,
    });
    return getProjectInfo(tx, project.key);
  });
}

/** How many rows of each kind a project delete removes. */
export interface ProjectCounts {
  segments: number;
  preferences: number;
  /** Every stored version of a definition, published or pending. */
  versions: number;
  /** Old keys of renamed preferences and segments. */
  aliases: number;
  users: number;
  /** Stored values: overrides of a default. */
  values: number;
  /** The revision counters that If-Match compares. */
  revisions: number;
  tokens: number;
  /** Usage rows: which token read which preference. */
  reads: number;
  migrationRuns: number;
  undoCopies: number;
  /** The cached results of options and default functions. */
  functionResults: number;
}

/** What a delete of the project would remove and keep. */
export interface DeletePreview {
  key: string;
  name: string;
  state: "active" | "retired";
  removes: ProjectCounts;
  keeps: { audit: number };
  /** The live project tokens used within the last 24 hours: an app still uses the project. */
  tokensUsedRecently: number;
}

/** What a delete removed and kept. */
export interface DeletedProject {
  key: string;
  name: string;
  removed: ProjectCounts;
  kept: { audit: number };
}

const RECENT_MS = 24 * 3_600_000;

// The ids of a project's rows. Each `?` is the project id.
const SEGMENTS = "SELECT id FROM segment WHERE project_id = ?";
const PREFS = "SELECT p.id FROM preference p JOIN segment s ON s.id = p.segment_id WHERE s.project_id = ?";
const USERS = "SELECT id FROM app_user WHERE project_id = ?";
const TOKENS = "SELECT id FROM token WHERE project_id = ?";
const RUNS = `SELECT id FROM migration_run WHERE preference_id IN (${PREFS}) OR target_preference_id IN (${PREFS})`;

/**
 * Every table that holds a project's rows, children first: the order of the delete. Each `where` finds the project's
 * rows. The schema has no `ON DELETE CASCADE` to the project, so a table missing here makes the delete fail.
 * `test/delete-project.test.ts` compares this list with the foreign keys of the schema. `audit` is not here: its rows
 * stay, with no project.
 */
export const PROJECT_TABLES = [
  { table: "migration_undo", count: "undoCopies", where: `migration_run_id IN (${RUNS}) OR preference_id IN (${PREFS}) OR app_user_id IN (${USERS})` },
  { table: "migration_run", count: "migrationRuns", where: `preference_id IN (${PREFS}) OR target_preference_id IN (${PREFS})` },
  { table: "preference_read", count: "reads", where: `preference_id IN (${PREFS}) OR token_id IN (${TOKENS})` },
  { table: "function_result", count: "functionResults", where: `preference_id IN (${PREFS})` },
  { table: "value", count: "values", where: `preference_id IN (${PREFS}) OR app_user_id IN (${USERS})` },
  { table: "segment_revision", count: "revisions", where: `segment_id IN (${SEGMENTS}) OR app_user_id IN (${USERS})` },
  { table: "alias", count: "aliases", where: `project_id = ? OR segment_id IN (${SEGMENTS}) OR preference_id IN (${PREFS})` },
  { table: "preference_version", count: "versions", where: `preference_id IN (${PREFS})` },
  // One statement deletes every preference, so a replaced_by between two of them holds until the statement ends.
  { table: "preference", count: "preferences", where: `segment_id IN (${SEGMENTS})` },
  { table: "segment", count: "segments", where: "project_id = ?" },
  { table: "app_user", count: "users", where: "project_id = ?" },
  { table: "token", count: "tokens", where: "project_id = ?" },
] as const satisfies readonly { table: string; count: keyof ProjectCounts; where: string }[];

/** One project id for each `?` in `sql`. */
function ids(sql: string, projectId: string): string[] {
  return Array.from({ length: sql.split("?").length - 1 }, () => projectId);
}

async function countRows(q: Queryable, projectId: string): Promise<{ removes: ProjectCounts; audit: number }> {
  const removes = {} as ProjectCounts;
  for (const { table, count, where } of PROJECT_TABLES) {
    const [row] = await q.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ids(where, projectId));
    removes[count] = Number(row?.n ?? 0);
  }
  const [audit] = await q.query<{ n: number }>("SELECT COUNT(*) AS n FROM audit WHERE project_id = ?", [projectId]);
  return { removes, audit: Number(audit?.n ?? 0) };
}

/** What `deleteProject` would remove and keep, and how many live tokens were used within the last 24 hours. It writes nothing. */
export async function deletePreview(q: Queryable, input: { project: string; now?: () => number }): Promise<DeletePreview> {
  const project = await getProject(q, input.project);
  const { removes, audit } = await countRows(q, project.id);
  const since = (input.now ?? Date.now)() - RECENT_MS;
  const [recent] = await q.query<{ n: number }>("SELECT COUNT(*) AS n FROM token WHERE project_id = ? AND revoked_at IS NULL AND last_used_at >= ?", [project.id, since]);
  return { key: project.key, name: project.name, state: project.state, removes, keeps: { audit }, tokensUsedRecently: Number(recent?.n ?? 0) };
}

/**
 * Deletes a project and all its rows in one transaction, in an active or a retired state. `confirm` must be the
 * project key (`confirm_mismatch`). Its tokens go with it, so they answer 401, and the key is free for a new project.
 * The audit rows stay with `project_id` NULL, and one `project.delete` row (with no project) holds the key, the name
 * and the counts.
 */
export async function deleteProject(db: Db, input: { project: string; confirm?: string }, ctx: ChangeContext): Promise<DeletedProject> {
  const t = (ctx.now ?? Date.now)();
  return db.transaction(async (tx) => {
    const project = await getProject(tx, input.project);
    if (input.confirm !== project.key) {
      throw new PrefbaseError({
        code: "confirm_mismatch",
        status: 409,
        message: "confirm is not the project key",
        hint: 'send { "confirm": "<the project key>" } to delete the project and all its data',
        expected: "the project key",
      });
    }
    await lockRows(tx, project.id);
    const { removes, audit } = await countRows(tx, project.id);
    await tx.run("UPDATE audit SET project_id = NULL WHERE project_id = ?", [project.id]);
    for (const { table, where } of PROJECT_TABLES) await tx.run(`DELETE FROM ${table} WHERE ${where}`, ids(where, project.id));
    await tx.run("DELETE FROM project WHERE id = ?", [project.id]);
    await writeAudit(tx, {
      actor: ctx.actor,
      action: "project.delete",
      projectId: null,
      targetKind: "project",
      targetId: project.id,
      before: { key: project.key, name: project.name, state: project.state },
      after: { key: project.key, name: project.name, removed: removes, keptAudit: audit },
      at: t,
    });
    return { key: project.key, name: project.name, removed: removes, kept: { audit } };
  });
}

/**
 * On Postgres, locks the project's parent rows until the transaction ends. A foreign key check of a concurrent insert
 * (an app's first read of a new user, a value write) then waits, and fails once the delete commits, instead of the
 * delete failing. An UPDATE would not do: it takes a lock that a foreign key check does not wait for. SQLite already
 * runs one write transaction at a time.
 */
async function lockRows(tx: Queryable, projectId: string): Promise<void> {
  if (tx.dialect !== "postgres") return;
  for (const sql of ["SELECT id FROM project WHERE id = ?", SEGMENTS, PREFS, USERS, TOKENS]) await tx.query(`${sql} FOR UPDATE`, ids(sql, projectId));
}

function badRequest(message: string, hint: string): PrefbaseError {
  return new PrefbaseError({ code: "invalid_request", status: 400, message, hint });
}
