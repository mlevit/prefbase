import { expect } from "vitest";
import { createApp, type AppDeps } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Db } from "../src/db/types.js";
import { createLogger } from "../src/logger.js";

export const T0 = 1_762_400_000_000;
export const ORIGIN = "http://prefbase.test";
export const PROXY_SECRET = "proxy-secret-0123456789-abcdefghijklmnop";
export const PASSWORD = "correct horse battery staple";

/** The settings of a trusted-proxy install: user header, secret and one admin login. */
export const PROXY_ENV = {
  PREFBASE_TRUSTED_USER_HEADER: "X-Forwarded-User",
  PREFBASE_PROXY_SECRET: PROXY_SECRET,
  PREFBASE_PROXY_ADMINS: "alice@example.test",
};

export interface CallOptions {
  body?: unknown;
  /** Sent as is, for tests of a body that is not JSON. */
  rawBody?: string;
  token?: string;
  cookie?: string;
  /** The Origin header. Default for a state change: the same origin. null: no Origin. */
  origin?: string | null;
  headers?: Record<string, string>;
  /** The client address on the socket. */
  ip?: string;
  /** Default http://prefbase.test. */
  base?: string;
}

export interface Harness {
  app: ReturnType<typeof createApp>;
  db: Db;
  /** Every log line the app wrote. */
  lines: string[];
  clock: { t: number };
  call(method: string, path: string, options?: CallOptions): Promise<Response>;
  /** Waits for the tasks that ran after an answer (the usage write of a read). `call` does this itself. */
  settle(): Promise<void>;
}

/**
 * `tick`: move the clock 1 ms forward before each call, so audit rows sort in call order.
 * `extra`: more settings for `createApp`, such as a `recordRead` that fails.
 */
export function harness(db: Db, env: Record<string, string> = {}, { tick = false, extra = {} }: { tick?: boolean; extra?: Partial<AppDeps> } = {}): Harness {
  const lines: string[] = [];
  const logger = createLogger("debug", { write: (line: string) => void lines.push(line) });
  const clock = { t: T0 };
  const background = new Set<Promise<void>>();
  const app = createApp({
    db,
    logger,
    config: parseConfig(env),
    now: () => clock.t,
    onBackground: (task) => {
      background.add(task);
      void task.then(() => background.delete(task));
    },
    ...extra,
  });
  const settle = async () => {
    while (background.size > 0) await Promise.all([...background]);
  };
  return {
    app,
    db,
    lines,
    clock,
    settle,
    async call(method, path, options = {}) {
      if (tick) clock.t += 1;
      const headers: Record<string, string> = { ...options.headers };
      if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
      if (options.cookie !== undefined) headers.cookie = `prefbase_session=${options.cookie}`;
      const origin = options.origin === undefined ? (method === "GET" ? null : ORIGIN) : options.origin;
      if (origin !== null) headers.origin = origin;
      let body: string | undefined;
      if (options.rawBody !== undefined) body = options.rawBody;
      else if (options.body !== undefined) {
        body = JSON.stringify(options.body);
        headers["content-type"] ??= "application/json";
      }
      const env = { incoming: { socket: { remoteAddress: options.ip ?? "10.0.0.1" } } };
      const res = await app.request(`${options.base ?? ORIGIN}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) }, env);
      await settle();
      return res;
    },
  };
}

/** The session cookie value a response sets, or throws. */
export function sessionCookie(res: Response): string {
  const value = /prefbase_session=([^;]*)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (value === undefined || value === "") throw new Error("the response set no session cookie");
  return value;
}

export async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** Makes the first admin through the setup route and returns its session cookie. */
export async function setUp(h: Harness, username = "root"): Promise<string> {
  const res = await h.call("POST", "/api/admin/setup", { body: { username, password: PASSWORD } });
  expect(res.status).toBe(201);
  return sessionCookie(res);
}

/** Expects an error answer with this status and code. */
export async function expectError(res: Response, status: number, code: string): Promise<Record<string, unknown>> {
  const body = await json(res);
  expect({ status: res.status, code: body.code }).toEqual({ status, code });
  expect(typeof body.hint).toBe("string");
  return body;
}
