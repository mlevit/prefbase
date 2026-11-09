import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_UI_DIR, parseConfig } from "../src/config.js";

const SECRET = "s".repeat(40);

function problems(env: Record<string, string>): string {
  try {
    parseConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).message;
  }
  throw new Error("parseConfig accepted a bad configuration");
}

describe("parseConfig", () => {
  it("uses the defaults when nothing is set", () => {
    expect(parseConfig({})).toEqual({
      database: { dialect: "sqlite", path: "./prefbase.db" },
      port: 8841,
      bind: "127.0.0.1",
      logLevel: "info",
      auth: { proxy: null, cookieSecure: "auto", sessionHours: 12 },
      uiDir: DEFAULT_UI_DIR,
      // No network and no env for functions.
      functions: { allowedHosts: [], env: {}, missingEnv: [] },
    });
    // The UI folder sits beside the server's, whatever the checkout folder is called.
    expect(DEFAULT_UI_DIR).toMatch(/[\\/]ui[\\/]dist$/);
  });

  it("reads each variable", () => {
    expect(
      parseConfig({
        PREFBASE_DATABASE_URL: "postgres://prefbase:pw@db.example:5432/prefbase",
        PREFBASE_PORT: "9000",
        PREFBASE_BIND: "0.0.0.0",
        PREFBASE_LOG_LEVEL: "debug",
        PREFBASE_TRUSTED_USER_HEADER: "X-Forwarded-User",
        PREFBASE_PROXY_SECRET: SECRET,
        PREFBASE_PROXY_ADMINS: " Alice@Example.test, bob ,",
        PREFBASE_COOKIE_SECURE: "true",
        PREFBASE_SESSION_HOURS: "24",
        PREFBASE_UI_DIR: "/srv/prefbase-ui",
        PREFBASE_FUNCTION_ALLOWED_HOSTS: "api.example.com, 127.0.0.1:5055",
        PREFBASE_FUNCTION_ENV: "SEERR_KEY, MISSING_KEY",
        SEERR_KEY: "key-value",
        OTHER_SECRET: "not listed",
      }),
    ).toEqual({
      database: { dialect: "postgres", url: "postgres://prefbase:pw@db.example:5432/prefbase" },
      port: 9000,
      bind: "0.0.0.0",
      logLevel: "debug",
      auth: {
        proxy: { userHeader: "x-forwarded-user", secret: SECRET, admins: ["alice@example.test", "bob"] },
        cookieSecure: "true",
        sessionHours: 24,
      },
      uiDir: "/srv/prefbase-ui",
      functions: {
        allowedHosts: [
          { host: "api.example.com", port: null },
          { host: "127.0.0.1", port: 5055 },
        ],
        env: { SEERR_KEY: "key-value" },
        missingEnv: ["MISSING_KEY"],
      },
    });
    expect(parseConfig({ PREFBASE_DATABASE_URL: "sqlite:/data/prefbase.db" }).database).toEqual({ dialect: "sqlite", path: "/data/prefbase.db" });
    expect(parseConfig({ PREFBASE_DATABASE_URL: "postgresql://h/db" }).database.dialect).toBe("postgres");
  });

  it("names a bad database URL without printing it", () => {
    for (const url of ["mysql://root:hunter2@h/db", "sqlite:", "hunter2", "postgres://hunter2:[bad"]) {
      const message = problems({ PREFBASE_DATABASE_URL: url });
      expect(message).toMatch(/PREFBASE_DATABASE_URL must be sqlite:<path> or postgres:\/\//);
      expect(message).not.toContain("hunter2");
    }
  });

  it("names a bad port, bind address or log level", () => {
    for (const port of ["abc", "0", "70000", "", "80.5"]) expect(problems({ PREFBASE_PORT: port })).toMatch(/PREFBASE_PORT must be a whole number/);
    expect(problems({ PREFBASE_BIND: "localhost" })).toMatch(/PREFBASE_BIND must be an IP address/);
    expect(problems({ PREFBASE_LOG_LEVEL: "loud" })).toMatch(/PREFBASE_LOG_LEVEL must be one of fatal, error/);
  });

  it("names every bad variable at once", () => {
    const message = problems({ PREFBASE_PORT: "x", PREFBASE_BIND: "y" });
    expect(message).toMatch(/PREFBASE_PORT/);
    expect(message).toMatch(/PREFBASE_BIND/);
  });

  it("stops when the proxy header comes without the secret or without an admin", () => {
    expect(problems({ PREFBASE_TRUSTED_USER_HEADER: "X-User" })).toMatch(
      /PREFBASE_TRUSTED_USER_HEADER needs PREFBASE_PROXY_SECRET and PREFBASE_PROXY_ADMINS \(at least one login\)/,
    );
    expect(problems({ PREFBASE_TRUSTED_USER_HEADER: "X-User", PREFBASE_PROXY_SECRET: SECRET })).toMatch(/needs PREFBASE_PROXY_ADMINS/);
    expect(problems({ PREFBASE_TRUSTED_USER_HEADER: "X-User", PREFBASE_PROXY_ADMINS: "alice" })).toMatch(/needs PREFBASE_PROXY_SECRET$/);
    expect(problems({ PREFBASE_TRUSTED_USER_HEADER: "X-User", PREFBASE_PROXY_SECRET: SECRET, PREFBASE_PROXY_ADMINS: " , " })).toMatch(/needs PREFBASE_PROXY_ADMINS/);
  });

  it("stops when the proxy secret or admins come without the header, so the setup route never opens by mistake", () => {
    expect(problems({ PREFBASE_PROXY_SECRET: SECRET, PREFBASE_PROXY_ADMINS: "alice" })).toMatch(
      /PREFBASE_PROXY_SECRET and PREFBASE_PROXY_ADMINS need PREFBASE_TRUSTED_USER_HEADER/,
    );
  });

  it("never prints the proxy secret", () => {
    const short = "hunter2-hunter2";
    const message = problems({ PREFBASE_TRUSTED_USER_HEADER: "X-User", PREFBASE_PROXY_SECRET: short, PREFBASE_PROXY_ADMINS: "alice" });
    expect(message).toMatch(/PREFBASE_PROXY_SECRET must be at least 32 characters/);
    expect(message).not.toContain("hunter2");
  });

  it("names a bad header name, cookie mode or session length", () => {
    for (const header of ["Authorization", "cookie", "X-Prefbase-Proxy-Secret", "X User", "x:y"]) {
      expect(problems({ PREFBASE_TRUSTED_USER_HEADER: header, PREFBASE_PROXY_SECRET: SECRET, PREFBASE_PROXY_ADMINS: "a" })).toMatch(
        /PREFBASE_TRUSTED_USER_HEADER must be a header name/,
      );
    }
    expect(problems({ PREFBASE_COOKIE_SECURE: "yes" })).toMatch(/PREFBASE_COOKIE_SECURE must be auto, true or false/);
    for (const hours of ["0", "721", "1.5", "x"]) expect(problems({ PREFBASE_SESSION_HOURS: hours })).toMatch(/PREFBASE_SESSION_HOURS must be a whole number/);
  });

  it("names a bad allowed host or env name, and refuses the server's own PREFBASE_ variables as function env", () => {
    for (const hosts of ["https://api.example.com", "a b", "host:99999"]) {
      expect(problems({ PREFBASE_FUNCTION_ALLOWED_HOSTS: hosts })).toMatch(/PREFBASE_FUNCTION_ALLOWED_HOSTS is a comma list of host or host:port/);
    }
    for (const names of ["PREFBASE_PROXY_SECRET", "prefbase_database_url", "KEY-1", "A,B C"]) {
      expect(problems({ PREFBASE_FUNCTION_ENV: names })).toMatch(/PREFBASE_FUNCTION_ENV is a comma list of variable names/);
    }
  });
});
