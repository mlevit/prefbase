import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect } from "vitest";
import { run } from "../src/run.js";

/** The built server. The CLI's `test` script builds it first. */
const SERVER_MAIN = fileURLToPath(new URL("../../server/dist/main.js", import.meta.url));
/** The built CLI, for the tests that run it as a process. */
export const CLI_MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const PASSWORD = "correct horse battery staple";

/** Set by scripts/with-postgres.sh. Without it, the Postgres suites are skipped. */
export const POSTGRES_URL = process.env.PREFBASE_TEST_POSTGRES_URL ?? "";
if (process.env.PREFBASE_TEST_REQUIRE_POSTGRES === "1" && POSTGRES_URL === "") {
  throw new Error("PREFBASE_TEST_REQUIRE_POSTGRES=1, but PREFBASE_TEST_POSTGRES_URL is not set. Run the tests through scripts/with-postgres.sh.");
}

export type Dialect = "sqlite" | "postgres";
export const DIALECTS: { dialect: Dialect; available: boolean }[] = [
  { dialect: "sqlite", available: true },
  { dialect: "postgres", available: POSTGRES_URL !== "" },
];

/** A scratch server: its own port, its own database, a first admin and an admin token. */
export interface Scratch {
  url: string;
  /** The admin token (pba_). No output of the CLI may hold it. */
  token: string;
  dir: string;
  /** The SQLite file, or null on Postgres. */
  dbPath: string | null;
  /** A request as the signed-in admin, for set-up that the CLI does not do. */
  raw(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  stop(): Promise<void>;
}

/** A port that is free now. The server config refuses port 0, so the test picks one. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      s.close(() => resolve(port));
    });
  });
}

/** Boots the built server on a free port with a scratch database, and waits for /health. */
export async function startServer(options: { dialect?: Dialect; sqlitePath?: string } = {}): Promise<{ url: string; dir: string; dbPath: string | null; stop(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "prefbase-cli-test-"));
  const port = await freePort();
  let databaseUrl: string;
  let dbPath: string | null = null;
  let dropDb: (() => Promise<void>) | undefined;
  if (options.dialect === "postgres") {
    const name = `prefbase_cli_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: POSTGRES_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`).finally(() => admin.end());
    const u = new URL(POSTGRES_URL);
    u.pathname = `/${name}`;
    databaseUrl = u.toString();
    dropDb = async () => {
      const drop = new pg.Client({ connectionString: POSTGRES_URL });
      await drop.connect();
      await drop.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).finally(() => drop.end());
    };
  } else {
    dbPath = options.sqlitePath ?? join(dir, "prefbase.db");
    databaseUrl = `sqlite:${dbPath}`;
  }
  // A clean environment: an inherited PREFBASE_* variable must not change the server.
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    PREFBASE_DATABASE_URL: databaseUrl,
    PREFBASE_PORT: String(port),
    PREFBASE_BIND: "127.0.0.1",
    PREFBASE_LOG_LEVEL: "error",
    PREFBASE_UI_DIR: dir,
  };
  const child: ChildProcess = spawn(process.execPath, [SERVER_MAIN], { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the server stopped at start: ${stderr}`);
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error(`the server did not answer /health within 20 s: ${stderr}`);
    await wait(50);
  }
  return {
    url,
    dir,
    dbPath,
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
      }
      await dropDb?.();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** A scratch server with the first admin (through the setup route) and an admin token (through the admin route). */
export async function scratch(dialect: Dialect = "sqlite"): Promise<Scratch> {
  const server = await startServer({ dialect });
  const setup = await fetch(`${server.url}/api/admin/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "root", password: PASSWORD }),
  });
  expect(setup.status).toBe(201);
  const cookie = setup.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const raw = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${server.url}${path}`, {
      method,
      // A cookie state change must prove it is same-origin.
      headers: { cookie, origin: server.url, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const made = await raw("POST", "/api/admin/admin-tokens", { name: "cli-test" });
  expect(made.status).toBe(201);
  const { token } = (await made.json()) as { token: string };
  expect(token).toMatch(/^pba_/);
  return { ...server, token, raw };
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Every stdout and stderr of the CLI in this test file, for the check that no token is ever printed. */
export const printed: string[] = [];

/**
 * Runs the CLI in this process against a scratch server, with its URL and admin token in the environment. `fetch`
 * replaces the CLI's fetch, such as one that records each request.
 */
export async function cli(
  s: Pick<Scratch, "url" | "token">,
  args: string[],
  options: { env?: Record<string, string | undefined>; stdin?: string; fetch?: typeof fetch } = {},
): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const code = await run(args, {
    env: { PREFBASE_URL: s.url, PREFBASE_ADMIN_TOKEN: s.token, ...options.env },
    stdin: Readable.from(options.stdin !== undefined ? [options.stdin] : []),
    stdout: { write: (t: string) => (stdout += t) },
    stderr: { write: (t: string) => (stderr += t) },
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  printed.push(stdout, stderr);
  return { code, stdout, stderr };
}

/** Runs the built CLI as a process with a clean environment. */
export async function spawnCli(args: string[], env: Record<string, string>): Promise<CliResult> {
  const child = spawn(process.execPath, [CLI_MAIN, ...args], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
  const code = await new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? -1)));
  printed.push(stdout, stderr);
  return { code, stdout, stderr };
}

/** A fetch that records each request as `METHOD /path`, then sends it. */
export function recordingFetch(): { fetch: typeof fetch; sent: string[] } {
  const sent: string[] = [];
  const recorded: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return fetch(input, init);
  };
  return { fetch: recorded, sent };
}

/** Makes an admin token with the functions scope as the signed-in admin, and returns it. */
export async function scopedToken(s: Scratch): Promise<string> {
  const made = await s.raw("POST", "/api/admin/admin-tokens", { name: "cli-functions", functions: true });
  expect(made.status).toBe(201);
  return ((await made.json()) as { token: string }).token;
}

/** Creates and publishes a preference as the signed-in admin, who may always put function source in service. */
export async function publishAsPerson(s: Scratch, project: string, segment: string, key: string, definition: unknown): Promise<void> {
  const base = `/api/admin/projects/${project}/segments/${segment}/preferences`;
  const made = await s.raw("POST", base, { key, definition });
  expect(made.status, await made.clone().text()).toBe(201);
  expect((await s.raw("POST", `${base}/${key}/publish`)).status).toBe(200);
}

/**
 * Puts stored values in a user segment. An admin write never creates a user, so an app's read (a read-only project
 * token) registers each user first. `users` maps a user id to its values, each value as JSON.
 */
export async function seedUsers(s: Scratch, project: string, segment: string, users: Record<string, Record<string, unknown>>): Promise<void> {
  const made = await cli(s, ["tokens", "create", project, "--name", "seed", "--scope", "ro", "--json"]);
  const token = json<{ token: string }>(made).token;
  for (const [user, values] of Object.entries(users)) {
    const read = await fetch(`${s.url}/api/v1/projects/${project}/users/${encodeURIComponent(user)}/segments/${segment}`, { headers: { authorization: `Bearer ${token}` } });
    expect(read.status).toBe(200);
    const set = await cli(s, ["values", "set", project, segment, "--user", user, ...Object.entries(values).map(([k, v]) => `${k}=${JSON.stringify(v)}`), "--json"]);
    expect(set.code, set.stdout).toBe(0);
  }
}

/** An options function that needs no network: a fixed list stands in for an API's answer. */
export const GENRES_SOURCE = 'async function run(ctx) { return [{ value: "drama", label: "Drama" }, { value: "western", label: "Western" }]; }';

/** The stdout of a `--json` run, parsed. */
export function json<T = Record<string, unknown>>(r: CliResult): T {
  return JSON.parse(r.stdout) as T;
}

/** Expects a failure with this exit code and error code, and a hint. Returns the error body (`--json` runs only). */
export function expectFailure(r: CliResult, exit: number, code: string): Record<string, unknown> {
  expect({ exit: r.code, stdout: r.stdout, stderr: r.stderr }).toMatchObject({ exit });
  const body = json(r);
  expect(body.code).toBe(code);
  expect(typeof body.hint).toBe("string");
  return body;
}

/** A small definition file: two segments of both scopes, five preferences. */
export function definitionFile(project: string, definitionVersion = 0): Record<string, unknown> {
  return {
    project,
    definition_version: definitionVersion,
    segments: [
      {
        key: "prefs",
        scope: "user",
        description: "Each user's own settings",
        preferences: [
          { key: "theme", type: "string", nullable: false, default: "light", constraints: { enum: ["light", "dark", "system"] }, state: "public" },
          { key: "font_size", type: "int", nullable: false, default: 14, constraints: { min: 8, max: 40 }, state: "public" },
          { key: "tags", type: "list", element: { type: "string" }, nullable: false, default: [], constraints: { maxItems: 5 }, state: "public" },
          { key: "beta", type: "bool", nullable: false, default: false, state: "draft" },
        ],
      },
      {
        key: "site",
        scope: "project",
        preferences: [{ key: "motd", type: "string", nullable: true, default: null, constraints: { maxLength: 200 }, state: "public" }],
      },
    ],
  };
}
