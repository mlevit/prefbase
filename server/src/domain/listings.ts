import type { Queryable } from "../db/types.js";
import { getProject } from "./lookup.js";

/** Admin reads: the projects, one project, and a project's users. None of them returns a value. */

export interface ProjectInfo {
  id: string;
  key: string;
  name: string;
  description: string | null;
  state: "active" | "retired";
  definitionVersion: number;
  createdAt: number;
  updatedAt: number;
}

export interface AppUserInfo {
  userId: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

interface ProjectRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  state: "active" | "retired";
  definition_version: number;
  created_at: number;
  updated_at: number;
}

const PROJECT_COLUMNS = "id, key, name, description, state, definition_version, created_at, updated_at";

function toInfo(r: ProjectRow): ProjectInfo {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    state: r.state,
    definitionVersion: r.definition_version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Every project, by key. */
export async function listProjects(q: Queryable): Promise<ProjectInfo[]> {
  return (await q.query<ProjectRow>(`SELECT ${PROJECT_COLUMNS} FROM project ORDER BY key`)).map(toInfo);
}

/** One project. Throws `project_not_found`. */
export async function getProjectInfo(q: Queryable, key: string): Promise<ProjectInfo> {
  const { id } = await getProject(q, key);
  const [row] = await q.query<ProjectRow>(`SELECT ${PROJECT_COLUMNS} FROM project WHERE id = ?`, [id]);
  if (!row) throw new Error("project row missing right after its lookup");
  return toInfo(row);
}

/** One user of a project, or null when no app has read this user's values. It never registers a user. */
export async function getAppUser(q: Queryable, projectKey: string, userId: string): Promise<AppUserInfo | null> {
  const project = await getProject(q, projectKey);
  const [row] = await q.query<{ user_id: string; first_seen_at: number; last_seen_at: number }>(
    "SELECT user_id, first_seen_at, last_seen_at FROM app_user WHERE project_id = ? AND user_id = ?",
    [project.id, userId],
  );
  return row === undefined ? null : { userId: row.user_id, firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at };
}

/**
 * A page of a project's users, by user id. `prefix` keeps the ids that start with it (case-sensitive on both
 * databases). `next` is the offset of the next page, or null on the last page.
 */
export async function listUsers(
  q: Queryable,
  projectKey: string,
  page: { prefix?: string; limit: number; offset: number },
): Promise<{ users: AppUserInfo[]; next: number | null }> {
  const project = await getProject(q, projectKey);
  const params: (string | number)[] = [project.id];
  let filter = "";
  if (page.prefix !== undefined && page.prefix !== "") {
    // substr counts characters on both databases, and LIKE is case-insensitive on SQLite, so compare a substring.
    filter = " AND substr(user_id, 1, ?) = ?";
    params.push([...page.prefix].length, page.prefix);
  }
  params.push(page.limit + 1, page.offset);
  const rows = await q.query<{ user_id: string; first_seen_at: number; last_seen_at: number }>(
    `SELECT user_id, first_seen_at, last_seen_at FROM app_user WHERE project_id = ?${filter} ORDER BY user_id LIMIT ? OFFSET ?`,
    params,
  );
  return {
    users: rows.slice(0, page.limit).map((r) => ({ userId: r.user_id, firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at })),
    next: rows.length > page.limit ? page.offset + page.limit : null,
  };
}
