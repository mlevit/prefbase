import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ADMIN_TOKEN_PREFIX, PROJECT_TOKEN_PREFIX, safeEqual } from "../auth/crypto.js";
import { findAdminToken, findProjectToken, findSession } from "../auth/store.js";
import { PROXY_SECRET_HEADER, type AuthConfig } from "../config.js";
import type { Db } from "../db/types.js";
import { FUNCTION_NEEDS_SESSION } from "../domain/index.js";
import type { Logger } from "../logger.js";
import { apiError } from "./errors.js";
import type { AdminIdentity, AppContext, AppEnv } from "./routes.js";

export const SESSION_COOKIE = "prefbase_session";

export interface AuthDeps {
  db: Db;
  logger: Logger;
  config: AuthConfig;
  now: () => number;
}

const BEARER = /^bearer +([A-Za-z0-9_-]+)$/i;
// A session cookie is 32 random bytes in base64url: 43 characters.
export const COOKIE_VALUE = /^[A-Za-z0-9_-]{43}$/;

const unauthorized = (message: string, hint: string) => apiError("unauthorized", 401, message, hint);

/**
 * Lets a request into an /api/v1 route only with a live project token of the project in the path.
 * It reads the `Authorization` header and nothing else: identity headers, the proxy secret and cookies count for
 * nothing here. The checks, in order:
 * 1. No bearer token, a token that is not a project token (pbp_), or one that is unknown or revoked: 401.
 * 2. A token of another project (or of a project that does not exist): 403 `forbidden_project`. This runs before any
 *    lookup of the path's project, so a token cannot tell which other projects exist.
 * 3. A read-only token on anything but GET or HEAD: 403 `token_read_only`, before the body is read.
 */
export function projectGuard({ db, now }: { db: Db; now: () => number }): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const authorization = c.req.header("authorization");
    const token = authorization === undefined ? undefined : BEARER.exec(authorization.trim())?.[1];
    const found = token?.startsWith(PROJECT_TOKEN_PREFIX) ? await findProjectToken(db, token, now()) : null;
    if (found === null) {
      throw unauthorized(
        authorization === undefined ? "/api/v1 needs a project token" : "the bearer token is not a live project token",
        "send Authorization: Bearer pbp_... with a live token of this project",
      );
    }
    if (found.project !== c.req.param("project")) {
      throw apiError("forbidden_project", 403, "the token belongs to another project", "use a token of the project in the path, or check the project key");
    }
    if (found.scope === "ro" && c.req.method !== "GET" && c.req.method !== "HEAD") {
      throw apiError("token_read_only", 403, "a read-only token cannot change values", "use a token with scope rw to write");
    }
    c.set("caller", { tokenId: found.id, name: found.name, scope: found.scope, project: found.project });
    await next();
  };
}

/**
 * Finds who calls an admin route, in this order:
 * 1. `Authorization: Bearer`: an admin token (pba_). A project token (pbp_) is refused with 403.
 * 2. Trusted-proxy mode: a request that carries the user header or the secret header must carry the right secret.
 *    With it, the login in the user header must be an admin. Without it, the request is refused with 401, whatever
 *    else it carries.
 * 3. The session cookie.
 */
export function adminGuard(deps: AuthDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set("admin", await identify(c, deps));
    await next();
  };
}

async function identify(c: AppContext, { db, logger, config, now }: AuthDeps): Promise<AdminIdentity> {
  const authorization = c.req.header("authorization");
  if (authorization !== undefined) {
    const token = BEARER.exec(authorization.trim())?.[1];
    if (token?.startsWith(PROJECT_TOKEN_PREFIX)) {
      throw apiError(
        "project_token_not_allowed",
        403,
        "a project token cannot call the admin API",
        "use a project token on /api/v1 only: here, sign in or send an admin token (pba_...)",
      );
    }
    const found = token?.startsWith(ADMIN_TOKEN_PREFIX) ? await findAdminToken(db, token, now()) : null;
    if (found === null) throw unauthorized("the bearer token is unknown or revoked", "send a live admin token (pba_...), or sign in");
    return { method: "token", name: found.name, actor: `token:${found.id}`, tokenId: found.id, functions: found.functions };
  }

  const proxy = config.proxy;
  if (proxy !== null) {
    const login = c.req.header(proxy.userHeader);
    const secret = c.req.header(PROXY_SECRET_HEADER);
    if (login !== undefined || secret !== undefined) {
      if (secret === undefined || !safeEqual(secret, proxy.secret)) {
        // Never trust the user header without the secret: the request did not come through the proxy.
        logger.warn({ path: c.req.path }, "refused a request that names a proxy user without the right proxy secret");
        throw unauthorized("the request names a proxy user but does not carry the right proxy secret", "send the request through the configured proxy");
      }
      const name = login?.trim().toLowerCase() ?? "";
      if (name !== "") {
        if (!proxy.admins.includes(name)) {
          throw apiError("not_an_admin", 403, "the signed-in proxy user is not a Prefbase admin", "add the login to PREFBASE_PROXY_ADMINS");
        }
        return { method: "proxy", name, actor: `proxy:${name}` };
      }
    }
  }

  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie !== undefined) {
    const session = COOKIE_VALUE.test(cookie) ? await findSession(db, cookie, now()) : null;
    if (session === null) throw unauthorized("the session is unknown or has expired", "sign in again");
    return { method: "session", name: session.username, actor: `admin:${session.username}`, sessionId: session.sessionId };
  }
  throw unauthorized("the admin API needs a credential", "sign in, or send an admin token (pba_...)");
}

/**
 * Refuses a cross-origin state change (403 `cross_origin`), because a browser sends a cookie or passes through a
 * signing-in proxy without the page's consent.
 * - A request whose `Origin` or `Sec-Fetch-Site` says it is cross-origin is refused.
 * - A request signed in by the session cookie must also prove it is same-origin.
 * - A bearer-token request skips the check: a browser never adds that header by itself.
 */
export function originGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const method = c.get("admin")?.method;
    if (method !== "token") {
      const verdict = sameOrigin(c);
      if (verdict === "cross" || (verdict === "unknown" && method === "session")) {
        throw apiError(
          "cross_origin",
          403,
          "a state change must come from the same origin",
          "send it from the Prefbase page itself (Origin equal to Host), or use an admin token",
        );
      }
    }
    await next();
  };
}

function sameOrigin(c: Context): "same" | "cross" | "unknown" {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  if (origin !== undefined) {
    const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
    const originHost = URL.canParse(origin) ? new URL(origin).host : null;
    if (originHost !== host) return "cross";
    return site === undefined || site === "same-origin" ? "same" : "cross";
  }
  if (site !== undefined) return site === "same-origin" ? "same" : "cross";
  return "unknown";
}

/**
 * True when the caller may stage, test and publish function source: a person who signed in (a session or a
 * trusted-proxy admin), or an admin token with the functions scope.
 */
export function mayPublishFunctions(who: AdminIdentity): boolean {
  return who.method !== "token" || who.functions;
}

/**
 * Refuses a request whose input holds function source (or the reserved `function` type) unless the caller may
 * publish functions (`mayPublishFunctions`): else 403 `function_needs_session`. Function source runs on the server
 * with the network and the env, so a token without the functions scope must not be able to put it there. Pure: it
 * reads only the caller. The domain checks the rule again on each create, revision, publish and restore
 * (`ChangeContext.interactive`), so a route that reads the definition from the database is covered too.
 */
export function requireInteractiveForFunction(who: AdminIdentity, holdsFunction: boolean): void {
  if (mayPublishFunctions(who) || !holdsFunction) return;
  throw apiError("function_needs_session", 403, FUNCTION_NEEDS_SESSION.message, FUNCTION_NEEDS_SESSION.hint);
}

/** The actor and clock of a definition change, with `interactive` set from the caller (`mayPublishFunctions`). */
export function changeContext(who: AdminIdentity, now: () => number): { actor: string; now: () => number; interactive: boolean } {
  return { actor: who.actor, now, interactive: mayPublishFunctions(who) };
}

/** True when the request carries the right proxy secret. */
export function fromTrustedProxy(c: Context, config: AuthConfig): boolean {
  const secret = c.req.header(PROXY_SECRET_HEADER);
  return config.proxy !== null && secret !== undefined && safeEqual(secret, config.proxy.secret);
}

/** Whether the session cookie gets `Secure`: by config, or for `auto` when the request came over https. */
export function cookieSecure(c: Context, config: AuthConfig): boolean {
  if (config.cookieSecure !== "auto") return config.cookieSecure === "true";
  if (new URL(c.req.url).protocol === "https:") return true;
  // Only a proxy that proved itself may say the browser used https.
  return fromTrustedProxy(c, config) && c.req.header("x-forwarded-proto")?.trim().toLowerCase() === "https";
}

export function setSessionCookie(c: Context, value: string, config: AuthConfig): void {
  setCookie(c, SESSION_COOKIE, value, {
    httpOnly: true,
    sameSite: "Strict",
    path: "/",
    secure: cookieSecure(c, config),
    maxAge: config.sessionHours * 3600,
  });
}

export function clearSessionCookie(c: Context, config: AuthConfig): void {
  deleteCookie(c, SESSION_COOKIE, { httpOnly: true, sameSite: "Strict", path: "/", secure: cookieSecure(c, config) });
}

/** The client's address from the socket. Behind a proxy, every client has the proxy's address. */
export function clientAddress(c: Context): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? "unknown";
}
