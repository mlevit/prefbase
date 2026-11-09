import { serve } from "@hono/node-server";
import { createApp, errorMessage } from "./app.js";
import { adminExists } from "./auth/store.js";
import { ConfigError, parseConfig, type Config } from "./config.js";
import { migrate, openDb } from "./db/index.js";
import { expireUndoCopies, failStaleRuns } from "./domain/index.js";
import { createLogger } from "./logger.js";

let config: Config;
try {
  config = parseConfig(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  process.stderr.write(`prefbase: ${err.message}\n`);
  process.exit(1);
}

const logger = createLogger(config.logLevel);
const db = openDb(config.database, {
  onError: (err) => {
    logger.error({ err: err.message }, "an idle database connection failed");
  },
});

try {
  const { applied } = await migrate(db);
  logger.info({ dialect: db.dialect, applied: applied.map((m) => m.file) }, "schema up to date");
} catch (err) {
  logger.fatal({ err: errorMessage(err) }, "cannot start: the schema migration failed");
  await db.close();
  process.exit(1);
}

// A run that a stopped process left between its lock and its end would block writes of its preference.
const stale = await failStaleRuns(db);
if (stale > 0) logger.warn({ runs: stale }, "marked migration runs that a stopped process left running as failed");

// Undo copies expire after UNDO_DAYS. Now, then every hour.
async function expireCopies(): Promise<void> {
  try {
    const removed = await expireUndoCopies(db);
    if (removed > 0) logger.info({ removed }, "removed expired undo copies of migrations");
  } catch (err) {
    logger.error({ err: errorMessage(err) }, "could not remove expired undo copies");
  }
}
await expireCopies();
const expiry = setInterval(() => void expireCopies(), 3_600_000);
expiry.unref();

if (config.auth.proxy !== null) {
  logger.info({ header: config.auth.proxy.userHeader, admins: config.auth.proxy.admins.length }, "trusted-proxy sign-in is on: the setup route is closed");
} else if (!(await adminExists(db))) {
  // Until someone makes the first admin, anyone who reaches the port can. Close the window now.
  logger.warn("no admin exists yet: open the admin UI, or POST /api/admin/setup, and make the first admin now");
}

// The names only, never a value.
const fn = config.functions;
logger.info(
  { allowedHosts: fn.allowedHosts.map((h) => (h.port === null ? h.host : `${h.host}:${h.port}`)), env: Object.keys(fn.env) },
  fn.allowedHosts.length === 0 ? "functions have no network: PREFBASE_FUNCTION_ALLOWED_HOSTS is empty" : "functions may fetch from the allowed hosts",
);
if (fn.missingEnv.length > 0) logger.warn({ names: fn.missingEnv }, "PREFBASE_FUNCTION_ENV names variables that are not set, so ctx.env leaves them out");

const server = serve({ fetch: createApp({ db, logger, config }).fetch, port: config.port, hostname: config.bind }, (info) => {
  logger.info({ bind: config.bind, port: info.port }, "listening");
});

function shutdown(signal: string): void {
  logger.info({ signal }, "stopping");
  clearInterval(expiry);
  server.close(() => {
    void db.close().then(() => process.exit(0));
  });
}
process.once("SIGTERM", () => {
  shutdown("SIGTERM");
});
process.once("SIGINT", () => {
  shutdown("SIGINT");
});
