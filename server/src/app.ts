import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { Config } from "./config.js";
import type { Db } from "./db/types.js";
import { PrefbaseError } from "./domain/errors.js";
import type { FunctionRef } from "./domain/index.js";
import { addAdminValueRoutes } from "./http/admin-values.js";
import { addAdminRoutes } from "./http/admin.js";
import { adminGuard, originGuard, projectGuard } from "./http/auth.js";
import { FunctionEngine, type EngineDeps } from "./functions/engine.js";
import { addDefinitionFileRoutes } from "./http/definition-file.js";
import { addFunctionRoutes } from "./http/functions.js";
import { addLifecycleRoutes } from "./http/lifecycle.js";
import { addMigrationRoutes } from "./http/migrations.js";
import { apiError, INTERNAL_ERROR, notFound, sendError } from "./http/errors.js";
import { Routes, type AppEnv } from "./http/routes.js";
import { addUi } from "./http/static.js";
import { addV1Routes, type V1Deps } from "./http/v1.js";
import type { Logger } from "./logger.js";

export interface AppDeps {
  db: Db;
  logger: Logger;
  config: Config;
  /** The clock. Tests pass their own. */
  now?: () => number;
  /** Tests only: replaces the write of a read's usage ("Usage" in the upstream design notes), to make it fail or wait. */
  recordRead?: V1Deps["recordRead"];
  /**
   * Tests only: gets each task that runs after its answer (the usage write of a read, a function refresh), so a test
   * can wait for it.
   */
  onBackground?: V1Deps["onBackground"];
  /** Tests only: smaller run limits, a resolver, or a wrapped runner for the function engine. */
  functions?: Pick<EngineDeps, "settings" | "run">;
}

/** The largest request body: 1 MB. */
export const MAX_BODY_BYTES = 1024 * 1024;

export function createApp({ db, logger, config, now = Date.now, recordRead, onBackground, functions }: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Runs options and default functions in the background, one run per function at a time.
  const engine = new FunctionEngine({ db, logger, now, config: config.functions, ...(onBackground !== undefined ? { onBackground } : {}), ...functions });
  // A write that would refuse a new value as not on offer runs these options functions once first, and waits for
  // them. The engine's single flight joins a run that is in progress. A failure keeps the last result, so the write
  // then refuses as before.
  const refreshOptions = async (refs: readonly FunctionRef[]): Promise<void> => {
    await Promise.all(
      refs.map((ref) =>
        engine.refresh(ref, { background: false }).catch((err: unknown) => logger.error({ err: errorMessage(err), kind: ref.kind }, "a function refresh failed outside the function")),
      ),
    );
  };

  // One line per request: method, path (never the query string), status and duration. No headers, no body.
  app.use(async (c, next) => {
    const start = performance.now();
    await next();
    const line = { method: c.req.method, path: c.req.path, status: c.res.status, ms: Math.round(performance.now() - start) };
    if (c.req.path === "/health") logger.debug(line, "request");
    else logger.info(line, "request");
  });

  // Set after the handler, so error answers (401, 404, 413, 500) carry them too. An /api/v1 read with an ETag sets
  // its own Cache-Control (no-cache), so a client may keep it and ask again with If-None-Match.
  app.use(async (c, next) => {
    await next();
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("Referrer-Policy", "no-referrer");
    if (c.req.path.startsWith("/api/") && !c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });

  app.use(
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => sendError(c, apiError("payload_too_large", 413, "the body is larger than 1 MB", "send a smaller body")),
    }),
  );

  const routes = new Routes(app, {
    admin: adminGuard({ db, logger, config: config.auth, now }),
    project: projectGuard({ db, now }),
    origin: originGuard(),
  });

  // Open, and says nothing about the server: no version, no database name.
  routes.add(
    { method: "get", path: "/health", summary: "Liveness and database check. Says nothing else.", auth: "open", status: 200, errors: [503] },
    async (c) => {
      try {
        await db.query("SELECT 1 AS ok");
        return c.json({ status: "ok" });
      } catch (err) {
        logger.error({ err: errorMessage(err) }, "health check failed: the database did not answer");
        return c.json({ status: "unavailable" }, 503);
      }
    },
  );

  addAdminRoutes(routes, { db, config: config.auth, now });
  addLifecycleRoutes(routes, { db, now });
  addMigrationRoutes(routes, { db, now });
  addDefinitionFileRoutes(routes, { db, now });
  addAdminValueRoutes(routes, { db, now, refreshOptions });
  addFunctionRoutes(routes, { db, now, engine });
  addV1Routes(routes, { db, now, logger, functions: engine, refreshOptions, ...(recordRead !== undefined ? { recordRead } : {}), ...(onBackground !== undefined ? { onBackground } : {}) });

  let document: Record<string, unknown> | undefined;
  routes.add({ method: "get", path: "/openapi.json", summary: "This OpenAPI document.", auth: "open", status: 200 }, (c) =>
    c.json((document ??= routes.document())),
  );

  addUi(app, { dir: config.uiDir, logger });

  app.notFound((c) => sendError(c, notFound()));

  app.onError((err, c) => {
    if (err instanceof PrefbaseError) return sendError(c, err);
    if (err instanceof HTTPException && err.status < 500) {
      return sendError(c, apiError("invalid_request", err.status, "the request is malformed", "GET /openapi.json describes each request"));
    }
    // The real error goes to the log only. The answer says nothing about it.
    logger.error({ err: err.message }, "unhandled error");
    return c.json(INTERNAL_ERROR, 500);
  });

  return app;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
