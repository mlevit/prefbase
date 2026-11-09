import { uuidv7 } from "../db/ids.js";
import type { Db, Queryable } from "../db/types.js";
import { writeAudit } from "../domain/audit.js";
import { getProject } from "../domain/lookup.js";
import { ADMIN_TOKEN_PREFIX, PROJECT_TOKEN_PREFIX, randomSecret, sha256Hex, TOKEN_DISPLAY_LENGTH } from "./crypto.js";

/** Rows of admin accounts, sessions and tokens. Only hashes of secrets reach the database. */

/** A last-seen or last-used time is written at most once in this many milliseconds. */
export const TOUCH_INTERVAL_MS = 60_000;

export interface AdminUserRow {
  id: string;
  username: string;
  password_hash: string;
  disabled: number;
}

export async function adminExists(q: Queryable): Promise<boolean> {
  return (await q.query("SELECT id FROM admin_user LIMIT 1")).length > 0;
}

export async function findAdmin(q: Queryable, username: string): Promise<AdminUserRow | null> {
  const [row] = await q.query<AdminUserRow>("SELECT id, username, password_hash, disabled FROM admin_user WHERE username = ?", [username]);
  return row ?? null;
}

/**
 * Makes the first admin, a session for it and the audit row, unless an admin exists already: then it returns null.
 * The lock makes two setups at the same time make one admin on Postgres. SQLite's write transaction does the same.
 */
export async function createFirstAdmin(
  db: Db,
  input: { username: string; passwordHash: string; at: number; sessionMs: number },
): Promise<{ userId: string; cookie: string } | null> {
  return db.withLock("prefbase.admin_setup", () =>
    db.transaction(async (tx) => {
      if (await adminExists(tx)) return null;
      const userId = uuidv7(input.at);
      await tx.run("INSERT INTO admin_user (id, username, password_hash, created_at, last_login_at, disabled) VALUES (?, ?, ?, ?, ?, 0)", [
        userId,
        input.username,
        input.passwordHash,
        input.at,
        input.at,
      ]);
      const cookie = await createSession(tx, userId, input.at, input.sessionMs);
      await writeAudit(tx, { actor: `admin:${input.username}`, action: "admin.setup", projectId: null, targetKind: "admin_user", targetId: userId, at: input.at });
      return { userId, cookie };
    }),
  );
}

/** Starts a session and returns the cookie value. Only its SHA-256 is stored. */
export async function createSession(q: Queryable, userId: string, at: number, sessionMs: number): Promise<string> {
  const cookie = randomSecret();
  await q.run("INSERT INTO admin_session (id, admin_user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)", [
    sha256Hex(cookie),
    userId,
    at,
    at + sessionMs,
    at,
  ]);
  return cookie;
}

/** Signs a user in: a new session (never the old id), last_login_at, the audit row, and expired sessions removed. */
export async function signIn(db: Db, user: AdminUserRow, input: { at: number; sessionMs: number; oldCookie?: string }): Promise<string> {
  return db.transaction(async (tx) => {
    if (input.oldCookie !== undefined) await tx.run("DELETE FROM admin_session WHERE id = ?", [sha256Hex(input.oldCookie)]);
    await tx.run("DELETE FROM admin_session WHERE expires_at <= ?", [input.at]);
    await tx.run("UPDATE admin_user SET last_login_at = ? WHERE id = ?", [input.at, user.id]);
    const cookie = await createSession(tx, user.id, input.at, input.sessionMs);
    await writeAudit(tx, { actor: `admin:${user.username}`, action: "admin.login", projectId: null, targetKind: "admin_user", targetId: user.id, at: input.at });
    return cookie;
  });
}

/** Records a failed sign-in. It never stores the password, nor the user name typed for an unknown account. */
export async function recordLoginFailure(q: Queryable, userId: string | null, at: number): Promise<void> {
  await writeAudit(q, { actor: "anonymous", action: "admin.login_failed", projectId: null, targetKind: "admin_user", targetId: userId, at });
}

export interface SessionUser {
  sessionId: string;
  userId: string;
  username: string;
}

/** The signed-in user of a cookie value, or null when the session is unknown, expired or its user is disabled. */
export async function findSession(q: Queryable, cookie: string, now: number): Promise<SessionUser | null> {
  const id = sha256Hex(cookie);
  const [row] = await q.query<{ user_id: string; username: string; disabled: number; expires_at: number; last_seen_at: number }>(
    `SELECT u.id AS user_id, u.username, u.disabled, s.expires_at, s.last_seen_at
       FROM admin_session s JOIN admin_user u ON u.id = s.admin_user_id WHERE s.id = ?`,
    [id],
  );
  if (!row) return null;
  if (row.expires_at <= now) {
    await q.run("DELETE FROM admin_session WHERE id = ?", [id]);
    return null;
  }
  if (row.disabled === 1) return null;
  if (row.last_seen_at <= now - TOUCH_INTERVAL_MS) {
    await q.run("UPDATE admin_session SET last_seen_at = ? WHERE id = ?", [now, id]);
  }
  return { sessionId: id, userId: row.user_id, username: row.username };
}

export async function deleteSession(q: Queryable, cookie: string): Promise<void> {
  await q.run("DELETE FROM admin_session WHERE id = ?", [sha256Hex(cookie)]);
}

export type TokenKind = "project" | "admin";
export type TokenScope = "rw" | "ro";

/** What a list shows about a token. Never the token or its hash. */
export interface TokenInfo {
  id: string;
  name: string;
  scope: TokenScope;
  prefix: string;
  createdBy: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  /** Admin tokens only: the functions scope. The token may stage, test and publish function source. */
  functions?: boolean;
}

interface TokenRow {
  id: string;
  kind: TokenKind;
  name: string;
  scope: TokenScope;
  prefix: string | null;
  created_by: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  functions: number;
}

const TOKEN_COLUMNS = "id, kind, name, scope, prefix, created_by, created_at, last_used_at, revoked_at, functions";

function toTokenInfo(r: TokenRow): TokenInfo {
  return {
    id: r.id,
    name: r.name,
    scope: r.scope,
    prefix: r.prefix ?? "",
    createdBy: r.created_by,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
    ...(r.kind === "admin" ? { functions: r.functions === 1 } : {}),
  };
}

/** Where a token belongs: one project (by key), or the admin API. */
export type TokenOwner = { kind: "project"; project: string } | { kind: "admin" };

/** The project id of a project owner (throws `project_not_found`), or null for the admin API. */
async function projectIdOf(q: Queryable, owner: TokenOwner): Promise<string | null> {
  return owner.kind === "project" ? (await getProject(q, owner.project)).id : null;
}

/**
 * Makes a token and returns it with the secret. This is the only time the secret leaves the server.
 * `functions` is the functions scope of an admin token, off when left out. A project token never gets it.
 */
export async function createToken(
  db: Db,
  owner: TokenOwner,
  input: { name: string; scope: TokenScope; actor: string; at: number; functions?: boolean },
): Promise<TokenInfo & { token: string }> {
  const token = (owner.kind === "project" ? PROJECT_TOKEN_PREFIX : ADMIN_TOKEN_PREFIX) + randomSecret();
  const id = uuidv7(input.at);
  const prefix = token.slice(0, TOKEN_DISPLAY_LENGTH);
  const functions = owner.kind === "admin" && input.functions === true;
  await db.transaction(async (tx) => {
    const projectId = await projectIdOf(tx, owner);
    await tx.run(
      "INSERT INTO token (id, project_id, kind, scope, name, hash, prefix, created_by, created_at, functions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, projectId, owner.kind, input.scope, input.name, sha256Hex(token), prefix, input.actor, input.at, functions ? 1 : 0],
    );
    await writeAudit(tx, {
      actor: input.actor,
      action: owner.kind === "project" ? "token.create" : "admin_token.create",
      projectId,
      targetKind: "token",
      targetId: id,
      after: { name: input.name, scope: input.scope, prefix, ...(owner.kind === "admin" ? { functions } : {}) },
      at: input.at,
    });
  });
  return {
    id,
    name: input.name,
    scope: input.scope,
    prefix,
    createdBy: input.actor,
    createdAt: input.at,
    lastUsedAt: null,
    revokedAt: null,
    ...(owner.kind === "admin" ? { functions } : {}),
    token,
  };
}

export async function listTokens(q: Queryable, owner: TokenOwner): Promise<TokenInfo[]> {
  const projectId = await projectIdOf(q, owner);
  const rows =
    projectId !== null
      ? await q.query<TokenRow>(`SELECT ${TOKEN_COLUMNS} FROM token WHERE kind = 'project' AND project_id = ? ORDER BY created_at, id`, [projectId])
      : await q.query<TokenRow>(`SELECT ${TOKEN_COLUMNS} FROM token WHERE kind = 'admin' ORDER BY created_at, id`);
  return rows.map(toTokenInfo);
}

/** Revokes a token. Returns false when the owner has no token with this id. Revoking twice is not an error. */
export async function revokeToken(db: Db, owner: TokenOwner, id: string, input: { actor: string; at: number }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const projectId = await projectIdOf(tx, owner);
    const [row] =
      projectId !== null
        ? await tx.query<TokenRow>(`SELECT ${TOKEN_COLUMNS} FROM token WHERE id = ? AND kind = 'project' AND project_id = ?`, [id, projectId])
        : await tx.query<TokenRow>(`SELECT ${TOKEN_COLUMNS} FROM token WHERE id = ? AND kind = 'admin'`, [id]);
    if (!row) return false;
    if (row.revoked_at !== null) return true;
    await tx.run("UPDATE token SET revoked_at = ? WHERE id = ?", [input.at, id]);
    await writeAudit(tx, {
      actor: input.actor,
      action: owner.kind === "project" ? "token.revoke" : "admin_token.revoke",
      projectId,
      targetKind: "token",
      targetId: id,
      after: { name: row.name, prefix: row.prefix },
      at: input.at,
    });
    return true;
  });
}

/** A live project token: its id, name, scope and the key of its project. */
export interface ProjectTokenInfo {
  id: string;
  name: string;
  scope: TokenScope;
  project: string;
}

/**
 * The live admin token with this secret, with its functions scope, or null. It moves last_used_at forward at most
 * once a minute.
 */
export async function findAdminToken(q: Queryable, token: string, now: number): Promise<{ id: string; name: string; functions: boolean } | null> {
  const found = await findToken(q, "admin", token, now);
  return found === null ? null : { id: found.id, name: found.name, functions: found.functions };
}

/** The live project token with this secret, with its project's key, or null. Same rules as `findAdminToken`. */
export async function findProjectToken(q: Queryable, token: string, now: number): Promise<ProjectTokenInfo | null> {
  const found = await findToken(q, "project", token, now);
  return found === null || found.project_key === null ? null : { id: found.id, name: found.name, scope: found.scope, project: found.project_key };
}

/**
 * The live token of this kind with this secret, or null. The lookup is by the SHA-256 of the secret, never by the
 * secret itself, so the time it takes says nothing about any stored token. It moves last_used_at forward at most
 * once a minute.
 */
async function findToken(
  q: Queryable,
  kind: TokenKind,
  token: string,
  now: number,
): Promise<{ id: string; name: string; scope: TokenScope; project_key: string | null; functions: boolean } | null> {
  const [row] = await q.query<{ id: string; name: string; scope: TokenScope; project_key: string | null; last_used_at: number | null; functions: number }>(
    `SELECT t.id, t.name, t.scope, p.key AS project_key, t.last_used_at, t.functions
       FROM token t LEFT JOIN project p ON p.id = t.project_id
      WHERE t.hash = ? AND t.kind = ? AND t.revoked_at IS NULL`,
    [sha256Hex(token), kind],
  );
  if (!row) return null;
  if (row.last_used_at === null || row.last_used_at <= now - TOUCH_INTERVAL_MS) {
    await q.run("UPDATE token SET last_used_at = ? WHERE id = ?", [now, row.id]);
  }
  return { id: row.id, name: row.name, scope: row.scope, project_key: row.project_key, functions: row.functions === 1 };
}
