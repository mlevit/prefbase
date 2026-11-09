import { uuidv7 } from "../db/ids.js";
import type { Queryable } from "../db/types.js";
import { getProject } from "./lookup.js";

export interface AuditEntry {
  /** Who: `admin:<username>`, `proxy:<login>`, `token:<id>` or `anonymous`. */
  actor: string;
  /** What, such as `project.create` or `token.revoke`. */
  action: string;
  /** Null for an event that belongs to no project, such as a sign-in. */
  projectId: string | null;
  targetKind?: string | null;
  targetId?: string | null;
  before?: unknown;
  after?: unknown;
  at: number;
  /** The hash of the definition plan this change is part of. It is added to `after`. */
  planHash?: string | undefined;
}

export interface AuditRecord {
  id: string;
  /** The key of the row's project, or null: a row with no project, or a row of a deleted project. */
  project: string | null;
  actor: string;
  /** For a `token:<id>` actor whose token still exists: the token's name. */
  actorName?: string;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  before: unknown;
  after: unknown;
  createdAt: number;
}

/**
 * What a page of the audit log keeps. Each text filter compares a prefix, case-sensitive on both databases.
 * - `project`: a project key, or null for the rows with no project. Left out: every row.
 * - `action`: a prefix of the action code, such as `preference.`, or a whole code.
 * - `actor`: a prefix of the actor text (`admin:root`, `token:0193…`), of the name after `admin:` or `proxy:`, or of
 *   the name of a token.
 */
export interface AuditFilter {
  project?: string | null;
  action?: string;
  actor?: string;
}

/**
 * Writes one audit row. `before` and `after` describe a definition, a token, an account, or the values of a
 * project-scope segment (configuration, written by an admin). They never hold a user's value, a token or a password.
 */
export async function writeAudit(q: Queryable, entry: AuditEntry): Promise<void> {
  const after = entry.planHash === undefined ? entry.after : { ...(entry.after as object | undefined), planHash: entry.planHash };
  await q.run(
    "INSERT INTO audit (id, project_id, actor, action, target_kind, target_id, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      uuidv7(entry.at),
      entry.projectId,
      entry.actor,
      entry.action,
      entry.targetKind ?? null,
      entry.targetId ?? null,
      entry.before === undefined ? null : JSON.stringify(entry.before),
      after === undefined ? null : JSON.stringify(after),
      entry.at,
    ],
  );
}

/**
 * A page of the audit log, newest first, with the id as the tie-break so pages never overlap. An unknown project key
 * gives an empty page. `next` is the offset of the next page, or null on the last page.
 */
export async function listAudit(q: Queryable, filter: AuditFilter, page: { limit: number; offset: number }): Promise<{ entries: AuditRecord[]; next: number | null }> {
  const where: string[] = [];
  const params: (string | number)[] = [];
  // substr counts characters on both databases, and LIKE is case-insensitive on SQLite, so compare a substring.
  // It also keeps '%' and '_' as plain characters.
  const startsWith = (column: string, prefix: string) => {
    params.push([...prefix].length, prefix);
    return `substr(${column}, 1, ?) = ?`;
  };
  if (filter.project === null) where.push("a.project_id IS NULL");
  else if (filter.project !== undefined) {
    // By the project's id, so the audit_project_time index serves it. An unknown key matches no row.
    where.push("a.project_id = (SELECT id FROM project WHERE key = ?)");
    params.push(filter.project);
  }
  if (filter.action !== undefined && filter.action !== "") where.push(startsWith("a.action", filter.action));
  if (filter.actor !== undefined && filter.actor !== "") {
    const either = [startsWith("a.actor", filter.actor), startsWith("a.actor", `admin:${filter.actor}`), startsWith("a.actor", `proxy:${filter.actor}`)];
    either.push(`a.actor IN (SELECT 'token:' || t.id FROM token t WHERE ${startsWith("t.name", filter.actor)})`);
    where.push(`(${either.join(" OR ")})`);
  }
  const rows = await q.query<{
    id: string;
    project: string | null;
    actor: string;
    action: string;
    target_kind: string | null;
    target_id: string | null;
    before_json: string | null;
    after_json: string | null;
    created_at: number;
  }>(
    `SELECT a.id, p.key AS project, a.actor, a.action, a.target_kind, a.target_id, a.before_json, a.after_json, a.created_at
       FROM audit a LEFT JOIN project p ON p.id = a.project_id
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`,
    [...params, page.limit + 1, page.offset],
  );
  const shown = rows.slice(0, page.limit);
  const names = await tokenNames(q, shown.map((r) => r.actor));
  return {
    entries: shown.map((r) => {
      const name = names.get(r.actor);
      return {
        id: r.id,
        project: r.project,
        actor: r.actor,
        ...(name !== undefined ? { actorName: name } : {}),
        action: r.action,
        targetKind: r.target_kind,
        targetId: r.target_id,
        before: r.before_json === null ? null : (JSON.parse(r.before_json) as unknown),
        after: r.after_json === null ? null : (JSON.parse(r.after_json) as unknown),
        createdAt: r.created_at,
      };
    }),
    next: rows.length > page.limit ? page.offset + page.limit : null,
  };
}

/** A page of one project's audit log, with the other filters of `listAudit`. An unknown project is 404 `project_not_found`. */
export async function listProjectAudit(
  q: Queryable,
  projectKey: string,
  filter: Omit<AuditFilter, "project">,
  page: { limit: number; offset: number },
): Promise<{ entries: AuditRecord[]; next: number | null }> {
  const project = await getProject(q, projectKey);
  return listAudit(q, { ...filter, project: project.key }, page);
}

/** The name of each `token:<id>` actor whose token still exists, by actor. A revoked token still has its row. */
async function tokenNames(q: Queryable, actors: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(actors.filter((a) => a.startsWith("token:")).map((a) => a.slice("token:".length)))];
  if (ids.length === 0) return new Map();
  const rows = await q.query<{ id: string; name: string }>(`SELECT id, name FROM token WHERE id IN (${ids.map(() => "?").join(", ")})`, ids);
  return new Map(rows.map((r) => [`token:${r.id}`, r.name]));
}
