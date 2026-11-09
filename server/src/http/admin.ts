import { getCookie } from "hono/cookie";
import { z } from "zod";
import { hashPassword, randomSecret, verifyPassword } from "../auth/crypto.js";
import { AUTH_RATE_LIMIT, RateLimiter } from "../auth/ratelimit.js";
import {
  adminExists,
  createFirstAdmin,
  createToken,
  deleteSession,
  findAdmin,
  listTokens,
  recordLoginFailure,
  revokeToken,
  signIn,
  type TokenOwner,
} from "../auth/store.js";
import type { AuthConfig } from "../config.js";
import type { Db } from "../db/types.js";
import {
  createPreference,
  createProject,
  createSegment,
  getProjectInfo,
  holdsFunction,
  listAudit,
  listDefinitions,
  listProjectAudit,
  listProjects,
  listUsers,
  loadFunctionStates,
  publishPreference,
  type PreferenceDefinition,
} from "../domain/index.js";
import { changeContext, clearSessionCookie, clientAddress, COOKIE_VALUE, requireInteractiveForFunction, SESSION_COOKIE, setSessionCookie } from "./auth.js";
import { apiError, notFound, sendError } from "./errors.js";
import { param, type AdminIdentity, type AppContext, type Routes } from "./routes.js";
import { Options } from "./v1.js";

export interface AdminDeps {
  db: Db;
  config: AuthConfig;
  now: () => number;
}

export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 256;
const USERNAME = /^[a-z0-9][a-z0-9._@-]{0,63}$/;

// ---- Schemas: the request bodies are checked with these, and the OpenAPI document is built from them. ----

export const Key = z.string().describe("1 to 64 characters: lowercase letters, digits, '.', '_' or '-', starting with a letter");
const Credentials = z.strictObject({
  username: z.string().describe("1 to 64 characters: letters, digits, '.', '_', '@' or '-'. Not case-sensitive."),
  password: z.string().describe(`${MIN_PASSWORD} to ${MAX_PASSWORD} characters`),
});
const Me = z.object({
  method: z.enum(["session", "proxy", "token"]).describe("How the caller proved who it is"),
  name: z.string().describe("The user name, the proxy login or the token name"),
  actor: z.string().describe("How the audit log names the caller"),
  functions: z
    .boolean()
    .optional()
    .describe("Only for an admin token: whether it has the functions scope, so it may stage, test and publish function source. A person who signed in always may"),
});
const SetupState = z.object({ open: z.boolean() });

const ProjectCreate = z.strictObject({ key: Key, name: z.string().describe("1 to 200 characters"), description: z.string().optional() });
const Project = z.object({ id: z.string(), key: z.string(), name: z.string(), description: z.string().nullable(), definitionVersion: z.number().int() });
export const ProjectInfo = Project.extend({ state: z.enum(["active", "retired"]), createdAt: z.number().int(), updatedAt: z.number().int() });
const SegmentCreate = z.strictObject({ key: Key, scope: z.enum(["user", "project"]), description: z.string().optional() });
const Segment = z.object({
  id: z.string(),
  project: z.string(),
  key: z.string(),
  scope: z.enum(["user", "project"]),
  position: z.number().int(),
  description: z.string().nullable(),
});
const FunctionSource = z.string().describe("JavaScript that defines async function run(ctx). At most 16 KB");
const Ttl = z.number().int().optional().describe("How long a result stays fresh, in seconds: 60 to 2592000. Default 3600");
// Any JSON here: the domain checks each item against the preference's type and answers 422 with a hint, such as for a
// bare object in a list of objects.
const OptionItem = z
  .unknown()
  .describe("A bare scalar, or { value, label }. An object option of a list of objects is always { value: { ... }, label }. The server checks each item against the type");
/** The functions of a definition (the upstream design notes, "Functions"). The domain checks them in full. */
export const Functions = z
  .strictObject({
    options: z
      .strictObject({
        source: FunctionSource,
        ttlSeconds: Ttl,
        fallback: z.array(OptionItem).describe("The options a read offers while no result exists, and what the SDKs ship"),
      })
      .optional()
      .describe("Computes the allowed values: a list of values, or of { value, label }"),
    default: z.strictObject({ source: FunctionSource, ttlSeconds: Ttl }).optional().describe("Computes the default. The static default is its fallback"),
  })
  .describe("Code that computes the allowed values and the default. Defining, publishing and restoring it needs a signed-in admin or an admin token with the functions scope");
export const Definition = z
  .looseObject({
    type: z.string().describe("int, double, string, bool, list or map"),
    element: z.unknown().optional().describe('list and map: { "type": <scalar> } or { "type": "object", "fields": { ... } }'),
    nullable: z.boolean().optional(),
    default: z.unknown().describe("The value a user sees until they change it"),
    constraints: z.record(z.string(), z.unknown()).optional().describe("enum, min, max, pattern, maxLength, maxItems"),
    description: z.string().optional(),
    functions: Functions.optional(),
  })
  .describe("The server checks the whole definition and answers 422 with the rule it breaks");
const PreferenceCreate = z.strictObject({ key: Key, definition: Definition, note: z.string().max(1000).optional() });
const Preference = z.object({
  id: z.string(),
  project: z.string(),
  segment: z.string(),
  key: z.string(),
  state: z.enum(["draft", "public", "deprecated", "retired"]),
  version: z.number().int(),
});
const Published = z.object({ key: z.string(), state: z.literal("public"), version: z.number().int(), definitionVersion: z.number().int() });
const Definitions = z.object({
  project: z.object({ key: z.string(), name: z.string(), description: z.string().nullable(), definitionVersion: z.number().int() }),
  segments: z.array(
    z.object({ key: z.string(), scope: z.enum(["user", "project"]), position: z.number().int(), description: z.string().nullable(), state: z.enum(["active", "retired"]) }),
  ),
  preferences: z.array(
    z.object({
      id: z.string(),
      segment: z.string(),
      scope: z.enum(["user", "project"]),
      key: z.string(),
      state: z.enum(["draft", "public", "deprecated", "retired"]),
      version: z.number().int(),
      definition: z.record(z.string(), z.unknown()),
      deprecated: z.unknown().optional(),
      options: Options.optional(),
    }),
  ),
});

const TokenName = z.string().min(1).max(100);
const TokenCreate = z.strictObject({ name: TokenName, scope: z.enum(["rw", "ro"]).describe("rw: read and write values. ro: read only.") });
const FunctionsScope = z
  .boolean()
  .describe(
    "The functions scope: the token may stage, test and publish options and default functions, code that runs on the server with its network and env settings. Off by default",
  );
const AdminTokenCreate = z.strictObject({ name: TokenName, functions: FunctionsScope.optional() });
const Token = z.object({
  id: z.string(),
  name: z.string(),
  scope: z.enum(["rw", "ro"]),
  prefix: z.string().describe("The first 12 characters, to tell tokens apart"),
  createdBy: z.string(),
  createdAt: z.number().int(),
  lastUsedAt: z.number().int().nullable(),
  revokedAt: z.number().int().nullable(),
});
const TokenSecret = { token: z.string().describe("The token. This answer is the only time the server shows it.") };
const TokenCreated = Token.extend(TokenSecret);
const AdminToken = Token.extend({ functions: FunctionsScope });
const AdminTokenCreated = AdminToken.extend(TokenSecret);

const Page = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const UserPage = Page.extend({ prefix: z.string().max(256).optional().describe("Only user ids that start with this (case-sensitive)") });
const Users = z.object({
  users: z.array(z.object({ userId: z.string(), firstSeenAt: z.number().int(), lastSeenAt: z.number().int() })),
  next: z.number().int().nullable().describe("The offset of the next page, or null"),
});
const ProjectAuditPage = Page.extend({
  action: z.string().max(256).optional().describe("Only actions that start with this, such as 'preference.' or a whole code (case-sensitive)"),
  actor: z
    .string()
    .max(256)
    .optional()
    .describe("Only actors that start with this: the actor text (admin:root), the name after admin: or proxy:, or the name of a token (case-sensitive)"),
});
const AuditPage = ProjectAuditPage.extend({
  project: z
    .string()
    .max(64)
    .optional()
    .describe(
      "A project key, or 'none' for the rows with no project (setup, sign-ins, admin tokens and deleted projects). Left out: every row. An unknown key gives no rows. A project whose key is 'none' is read through /api/admin/projects/none/audit",
    ),
});
const Audit = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      project: z.string().nullable().describe("The key of the row's project, or null: a row with no project, or a row of a deleted project"),
      actor: z.string().describe("admin:<username>, proxy:<login>, token:<id>, anonymous or system"),
      actorName: z.string().optional().describe("For a token:<id> actor whose token still exists: the token's name"),
      action: z.string(),
      targetKind: z.string().nullable(),
      targetId: z.string().nullable(),
      before: z.unknown(),
      after: z.unknown(),
      createdAt: z.number().int(),
    }),
  ),
  next: z.number().int().nullable().describe("The offset of the next page, or null"),
});

// ---- Routes ----

/** Adds every `/api/admin` route: setup and sign-in, then projects, definitions, tokens, users and the audit log. */
export function addAdminRoutes(routes: Routes, { db, config, now }: AdminDeps): void {
  const limiter = new RateLimiter({ ...AUTH_RATE_LIMIT, now });
  const sessionMs = config.sessionHours * 3_600_000;
  // A hash of a random password, so a sign-in as an unknown user costs as much as one with a wrong password.
  // It starts now, so the first unknown-user sign-in does not pay for making it.
  const dummy = hashPassword(randomSecret());

  const setupClosed = async () => config.proxy !== null || (await adminExists(db));
  const tooMany = (c: AppContext, wait: number) =>
    sendError(c, apiError("rate_limited", 429, "too many attempts", `wait ${wait} seconds, then try again`), { "Retry-After": String(wait) });
  const me = (who: AdminIdentity) => ({ method: who.method, name: who.name, actor: who.actor, ...(who.method === "token" ? { functions: who.functions } : {}) });

  routes.add(
    { method: "get", path: "/api/admin/setup", summary: "Whether the first-admin setup is open. 404 once it is closed.", auth: "open", status: 200, response: SetupState, errors: [404] },
    async (c) => {
      if (await setupClosed()) throw notFound();
      return c.json({ open: true });
    },
  );

  routes.add(
    {
      method: "post",
      path: "/api/admin/setup",
      summary: "Make the first admin and sign it in. Open only while no admin exists and no proxy admin is configured.",
      auth: "open",
      body: Credentials,
      status: 201,
      response: Me,
      errors: [404, 422, 429],
    },
    async (c, { body }) => {
      if (await setupClosed()) throw notFound();
      const wait = limiter.hit(clientAddress(c));
      if (wait > 0) return tooMany(c, wait);
      const username = checkUsername(body.username);
      checkPassword(body.password);
      const made = await createFirstAdmin(db, { username, passwordHash: await hashPassword(body.password), at: now(), sessionMs });
      // Another setup won the race.
      if (made === null) throw notFound();
      setSessionCookie(c, made.cookie, config);
      return c.json({ method: "session", name: username, actor: `admin:${username}` }, 201);
    },
  );

  routes.add(
    { method: "post", path: "/api/admin/login", summary: "Sign in with a user name and password.", auth: "open", body: Credentials, status: 200, response: Me, errors: [401, 429] },
    async (c, { body }) => {
      const wait = limiter.hit(clientAddress(c));
      if (wait > 0) return tooMany(c, wait);
      const username = body.username.trim().toLowerCase();
      const user = USERNAME.test(username) ? await findAdmin(db, username) : null;
      const length = [...body.password].length;
      // The same work for an unknown user, a disabled one and a wrong password, so the time does not tell them apart.
      const hash = user !== null && length <= MAX_PASSWORD ? user.password_hash : await dummy;
      const match = await verifyPassword(body.password, hash);
      if (user === null || user.disabled !== 0 || !match || length > MAX_PASSWORD) {
        await recordLoginFailure(db, user?.id ?? null, now());
        throw apiError("login_failed", 401, "the user name or the password is wrong", "check both and try again");
      }
      const old = getCookie(c, SESSION_COOKIE);
      const cookie = await signIn(db, user, { at: now(), sessionMs, ...(old !== undefined && COOKIE_VALUE.test(old) ? { oldCookie: old } : {}) });
      setSessionCookie(c, cookie, config);
      return c.json({ method: "session", name: user.username, actor: `admin:${user.username}` });
    },
  );

  routes.add({ method: "post", path: "/api/admin/logout", summary: "Sign out: deletes the session.", auth: "open", status: 204 }, async (c) => {
    const cookie = getCookie(c, SESSION_COOKIE);
    if (cookie !== undefined && COOKIE_VALUE.test(cookie)) await deleteSession(db, cookie);
    clearSessionCookie(c, config);
    return c.body(null, 204);
  });

  routes.add({ method: "get", path: "/api/admin/me", summary: "Who the caller is, and how it signed in.", auth: "admin", status: 200, response: Me }, (c) =>
    c.json(me(identity(c))),
  );

  // Projects and definitions.
  routes.add(
    { method: "post", path: "/api/admin/projects", summary: "Create a project.", auth: "admin", body: ProjectCreate, status: 201, response: Project, errors: [409, 422] },
    async (c, { body }) => c.json(await createProject(db, body, ctx(c)), 201),
  );
  routes.add({ method: "get", path: "/api/admin/projects", summary: "List the projects.", auth: "admin", status: 200, response: z.array(ProjectInfo) }, async (c) =>
    c.json(await listProjects(db)),
  );
  routes.add(
    { method: "get", path: "/api/admin/projects/:project", summary: "One project.", auth: "admin", status: 200, response: ProjectInfo, errors: [404] },
    async (c) => c.json(await getProjectInfo(db, param(c, "project"))),
  );
  routes.add(
    {
      method: "post",
      path: "/api/admin/projects/:project/segments",
      summary: "Create a segment.",
      auth: "admin",
      body: SegmentCreate,
      status: 201,
      response: Segment,
      errors: [404, 409, 422],
    },
    async (c, { body }) => c.json(await createSegment(db, { ...body, project: param(c, "project") }, ctx(c)), 201),
  );
  routes.add(
    {
      method: "get",
      path: "/api/admin/projects/:project/definitions",
      summary:
        "The project's definitions, drafts and retired ones included. A preference with an options function also has options: what a write may set now, in the /api/v1 shape. This read starts no refresh.",
      auth: "admin",
      status: 200,
      response: Definitions,
      errors: [404],
    },
    async (c) => {
      const listing = await listDefinitions(db, param(c, "project"), { includeDrafts: true });
      // The admin UI's value editor offers these. A draft has no run, so it gets the fallback.
      const { states } = await loadFunctionStates(db, listing.preferences.filter((p) => p.definition.functions?.options !== undefined), now());
      const preferences = listing.preferences.map((p) => {
        const o = states.get(p.id)?.options;
        return o === undefined ? p : { ...p, options: { items: o.items, source: o.source, fetchedAt: o.fetchedAt, stale: o.stale } };
      });
      return c.json({ ...listing, preferences });
    },
  );
  routes.add(
    {
      method: "post",
      path: "/api/admin/projects/:project/segments/:segment/preferences",
      summary: "Create a preference as a draft.",
      auth: "admin",
      body: PreferenceCreate,
      status: 201,
      response: Preference,
      errors: [404, 409, 422],
    },
    async (c, { body }) => {
      const definition = body.definition as PreferenceDefinition;
      requireInteractiveForFunction(identity(c), holdsFunction(definition));
      const input = {
        project: param(c, "project"),
        segment: param(c, "segment"),
        key: body.key,
        definition,
        ...(body.note !== undefined ? { note: body.note } : {}),
      };
      return c.json(await createPreference(db, input, ctx(c)), 201);
    },
  );
  routes.add(
    {
      method: "post",
      path: "/api/admin/projects/:project/segments/:segment/preferences/:key/publish",
      summary: "Publish a draft preference.",
      auth: "admin",
      status: 200,
      response: Published,
      errors: [404, 409],
    },
    async (c) =>
      c.json(await publishPreference(db, { project: param(c, "project"), segment: param(c, "segment"), key: param(c, "key") }, ctx(c))),
  );

  // Project tokens.
  const projectOwner = (c: AppContext): TokenOwner => ({ kind: "project", project: param(c, "project") });
  routes.add(
    {
      method: "post",
      path: "/api/admin/projects/:project/tokens",
      summary: "Create a project token for /api/v1. The answer is the only time the token is shown.",
      auth: "admin",
      body: TokenCreate,
      status: 201,
      response: TokenCreated,
      errors: [404],
    },
    async (c, { body }) => c.json(await createToken(db, projectOwner(c), { ...body, actor: identity(c).actor, at: now() }), 201),
  );
  routes.add(
    { method: "get", path: "/api/admin/projects/:project/tokens", summary: "List a project's tokens, never the tokens themselves.", auth: "admin", status: 200, response: z.array(Token), errors: [404] },
    async (c) => c.json(await listTokens(db, projectOwner(c))),
  );
  routes.add(
    { method: "delete", path: "/api/admin/projects/:project/tokens/:id", summary: "Revoke a project token.", auth: "admin", status: 204, errors: [404] },
    async (c) => {
      if (!(await revokeToken(db, projectOwner(c), param(c, "id"), { actor: identity(c).actor, at: now() }))) throw tokenNotFound();
      return c.body(null, 204);
    },
  );

  // Admin tokens, for the CLI.
  routes.add(
    {
      method: "post",
      path: "/api/admin/admin-tokens",
      summary:
        "Create an admin token. Needs a session or a proxy admin: an admin token cannot make another, with or without the functions scope. functions: true gives it the functions scope.",
      auth: "admin",
      body: AdminTokenCreate,
      status: 201,
      response: AdminTokenCreated,
    },
    async (c, { body }) => {
      const who = identity(c);
      if (who.method === "token") {
        throw apiError("admin_token_not_allowed", 403, "an admin token cannot make admin tokens", "sign in, or go through the proxy, to make an admin token");
      }
      return c.json(await createToken(db, { kind: "admin" }, { name: body.name, scope: "rw", functions: body.functions === true, actor: who.actor, at: now() }), 201);
    },
  );
  routes.add(
    { method: "get", path: "/api/admin/admin-tokens", summary: "List the admin tokens, with their functions scope, never the tokens themselves.", auth: "admin", status: 200, response: z.array(AdminToken) },
    async (c) => c.json(await listTokens(db, { kind: "admin" })),
  );
  routes.add(
    { method: "delete", path: "/api/admin/admin-tokens/:id", summary: "Revoke an admin token.", auth: "admin", status: 204, errors: [404] },
    async (c) => {
      if (!(await revokeToken(db, { kind: "admin" }, param(c, "id"), { actor: identity(c).actor, at: now() }))) throw tokenNotFound();
      return c.body(null, 204);
    },
  );

  // Users and audit.
  routes.add(
    {
      method: "get",
      path: "/api/admin/projects/:project/users",
      summary: "A page of the project's users, by user id. Never their values.",
      auth: "admin",
      query: UserPage,
      status: 200,
      response: Users,
      errors: [404],
    },
    async (c, { query }) => c.json(await listUsers(db, param(c, "project"), query)),
  );
  routes.add(
    {
      method: "get",
      path: "/api/admin/projects/:project/audit",
      summary: "A page of the project's audit log, newest first, by action and actor prefix.",
      auth: "admin",
      query: ProjectAuditPage,
      status: 200,
      response: Audit,
      errors: [404],
    },
    async (c, { query: { limit, offset, ...filter } }) => c.json(await listProjectAudit(db, param(c, "project"), filter, { limit, offset })),
  );
  routes.add(
    {
      method: "get",
      path: "/api/admin/audit",
      summary: "A page of the whole audit log, newest first, by project, action and actor prefix. project=none gives the rows with no project.",
      auth: "admin",
      query: AuditPage,
      status: 200,
      response: Audit,
    },
    async (c, { query: { limit, offset, project, ...filter } }) =>
      c.json(await listAudit(db, { ...filter, ...(project !== undefined ? { project: project === "none" ? null : project } : {}) }, { limit, offset })),
  );

  function ctx(c: AppContext) {
    return changeContext(identity(c), now);
  }
}

/** The caller of an admin route. The admin guard has set it, or the request never got here. */
export function identity(c: AppContext): AdminIdentity {
  const who = c.get("admin");
  if (who === undefined) throw new Error("an admin route ran without the admin guard");
  return who;
}

function checkUsername(raw: string): string {
  const username = raw.trim().toLowerCase();
  if (!USERNAME.test(username)) {
    throw apiError("invalid_username", 422, "the user name is not valid", "use 1 to 64 characters: letters, digits, '.', '_', '@' or '-'");
  }
  return username;
}

function checkPassword(password: string): void {
  const length = [...password].length;
  if (length < MIN_PASSWORD || length > MAX_PASSWORD) {
    throw apiError("weak_password", 422, `the password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters`, "choose a longer password, such as four random words");
  }
}

function tokenNotFound() {
  return apiError("token_not_found", 404, "no token has this id here", "list the tokens to find its id");
}
