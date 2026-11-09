import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { DatabaseConfig } from "./db/types.js";
import { parseAllowedHosts, type AllowedHost } from "./functions/fetch.js";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** The header a trusted proxy sends with its secret. Its name is fixed, so the proxy and the server agree on it. */
export const PROXY_SECRET_HEADER = "x-prefbase-proxy-secret";

/** A reverse proxy that signs people in and names the user in a header. */
export interface ProxyConfig {
  /** The header that names the signed-in user, in lower case. */
  userHeader: string;
  /** The value the proxy sends in `X-Prefbase-Proxy-Secret`. */
  secret: string;
  /** The logins that are admins, in lower case. */
  admins: string[];
}

export interface AuthConfig {
  /** Null: no proxy mode. Then the setup route makes the first admin. */
  proxy: ProxyConfig | null;
  /** `auto`: Secure when the request came over https, or a trusted proxy says it did. */
  cookieSecure: "auto" | "true" | "false";
  /** How long a session lasts after sign-in. */
  sessionHours: number;
}

/** What options and default functions may reach and read. Both are empty by default: no network and no env. */
export interface FunctionConfig {
  /** `PREFBASE_FUNCTION_ALLOWED_HOSTS`: the only hosts `ctx.fetch` reaches. */
  allowedHosts: AllowedHost[];
  /** The names in `PREFBASE_FUNCTION_ENV` that are set, with their values: `ctx.env`. Never logged. */
  env: Record<string, string>;
  /** The names in `PREFBASE_FUNCTION_ENV` that are not set. The boot logs them. */
  missingEnv: string[];
}

export interface Config {
  database: DatabaseConfig;
  port: number;
  bind: string;
  logLevel: LogLevel;
  auth: AuthConfig;
  /** The built admin UI (index.html and assets/). */
  uiDir: string;
  functions: FunctionConfig;
}

/** `ui/dist` beside this package, from `src/` (tests) or `dist/` (the built server). */
export const DEFAULT_UI_DIR = fileURLToPath(new URL("../../ui/dist", import.meta.url));

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const MIN_PROXY_SECRET = 32;
const MAX_SESSION_HOURS = 720;
// Headers that carry other credentials or that the server sets itself. A proxy user header must not be one of them.
const RESERVED_HEADERS = ["authorization", "cookie", "host", PROXY_SECRET_HEADER];
// A name in PREFBASE_FUNCTION_ENV.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

// The messages name the variable and never echo its value: a Postgres URL can hold a password, and the proxy
// secret is a secret.
const databaseUrl = z
  .string()
  .default("sqlite:./prefbase.db")
  .transform((v, ctx): DatabaseConfig => {
    if (v.startsWith("sqlite:")) {
      const path = v.slice("sqlite:".length);
      if (path !== "") return { dialect: "sqlite", path };
    } else if (/^postgres(ql)?:\/\//.test(v) && URL.canParse(v)) {
      return { dialect: "postgres", url: v };
    }
    ctx.addIssue({ code: "custom", message: "must be sqlite:<path> or postgres://user:password@host:port/database" });
    return z.NEVER;
  });

const optional = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v.trim()));

const schema = z.object({
  PREFBASE_DATABASE_URL: databaseUrl,
  PREFBASE_PORT: z
    .string()
    .default("8841")
    .refine((v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535, "must be a whole number from 1 to 65535")
    .transform(Number),
  PREFBASE_BIND: z.string().default("127.0.0.1").refine((v) => isIP(v) !== 0, "must be an IP address, such as 127.0.0.1 or 0.0.0.0"),
  PREFBASE_LOG_LEVEL: z.enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(", ")}` }).default("info"),
  PREFBASE_TRUSTED_USER_HEADER: optional.refine(
    (v) => v === undefined || (/^[A-Za-z0-9-]{1,64}$/.test(v) && !RESERVED_HEADERS.includes(v.toLowerCase())),
    `must be a header name of letters, digits and -, and not one of ${RESERVED_HEADERS.join(", ")}`,
  ),
  PREFBASE_PROXY_SECRET: optional.refine((v) => v === undefined || v.length >= MIN_PROXY_SECRET, `must be at least ${MIN_PROXY_SECRET} characters`),
  PREFBASE_PROXY_ADMINS: optional.transform((v) =>
    v === undefined
      ? []
      : v
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter((s) => s !== ""),
  ),
  PREFBASE_COOKIE_SECURE: z.enum(["auto", "true", "false"], { error: "must be auto, true or false" }).default("auto"),
  PREFBASE_SESSION_HOURS: z
    .string()
    .default("12")
    .refine((v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_SESSION_HOURS, `must be a whole number from 1 to ${MAX_SESSION_HOURS}`)
    .transform(Number),
  PREFBASE_UI_DIR: optional,
  PREFBASE_FUNCTION_ALLOWED_HOSTS: optional.transform((v, ctx): AllowedHost[] => {
    try {
      return parseAllowedHosts(v);
    } catch (err) {
      ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : "is not a list of hosts" });
      return z.NEVER;
    }
  }),
  PREFBASE_FUNCTION_ENV: optional.transform((v, ctx): string[] => {
    const names = (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    // The server's own settings hold the proxy secret and a database URL that can hold a password.
    if (names.some((n) => !ENV_NAME.test(n) || n.toUpperCase().startsWith("PREFBASE_"))) {
      ctx.addIssue({ code: "custom", message: "is a comma list of variable names (A-Z, 0-9 and _), and none may start with PREFBASE_" });
      return z.NEVER;
    }
    return [...new Set(names)];
  }),
});

/** Reads the configuration from the environment. Throws a ConfigError that names each bad variable. */
export function parseConfig(env: Record<string, string | undefined>): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new ConfigError(`invalid configuration: ${problems.join("; ")}`);
  }
  const c = result.data;
  return {
    database: c.PREFBASE_DATABASE_URL,
    port: c.PREFBASE_PORT,
    bind: c.PREFBASE_BIND,
    logLevel: c.PREFBASE_LOG_LEVEL,
    auth: {
      proxy: proxyConfig(c.PREFBASE_TRUSTED_USER_HEADER, c.PREFBASE_PROXY_SECRET, c.PREFBASE_PROXY_ADMINS),
      cookieSecure: c.PREFBASE_COOKIE_SECURE,
      sessionHours: c.PREFBASE_SESSION_HOURS,
    },
    uiDir: c.PREFBASE_UI_DIR ?? DEFAULT_UI_DIR,
    functions: {
      allowedHosts: c.PREFBASE_FUNCTION_ALLOWED_HOSTS,
      env: Object.fromEntries(c.PREFBASE_FUNCTION_ENV.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]]))),
      missingEnv: c.PREFBASE_FUNCTION_ENV.filter((name) => env[name] === undefined),
    },
  };
}

/**
 * Proxy mode needs all three settings. Half a setup stops the boot: without the header, the setup route would open
 * while the operator believes the proxy signs people in.
 */
function proxyConfig(header: string | undefined, secret: string | undefined, admins: string[]): ProxyConfig | null {
  if (header === undefined) {
    const stray = [secret !== undefined && "PREFBASE_PROXY_SECRET", admins.length > 0 && "PREFBASE_PROXY_ADMINS"].filter(Boolean);
    if (stray.length > 0) throw new ConfigError(`invalid configuration: ${stray.join(" and ")} need PREFBASE_TRUSTED_USER_HEADER`);
    return null;
  }
  const missing = [secret === undefined && "PREFBASE_PROXY_SECRET", admins.length === 0 && "PREFBASE_PROXY_ADMINS (at least one login)"].filter(Boolean);
  if (missing.length > 0 || secret === undefined) {
    throw new ConfigError(`invalid configuration: PREFBASE_TRUSTED_USER_HEADER needs ${missing.join(" and ")}`);
  }
  return { userHeader: header.toLowerCase(), secret, admins };
}
