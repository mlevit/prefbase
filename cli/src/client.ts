import { CliError, EXIT, exitOf, type ErrorBody } from "./errors.js";

export type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

/** A request that a dry run printed instead of sending. */
export interface DryRequest {
  method: WriteMethod;
  path: string;
  body?: unknown;
}

/** Thrown after a dry run has printed its request. `run` turns it into exit 0. */
export class DryRunDone extends Error {
  constructor() {
    super("dry run");
    this.name = "DryRunDone";
  }
}

/** The admin API of one server, with one admin token. */
export interface Api {
  /** A GET. It runs in a dry run too, because it changes nothing. */
  get<T = unknown>(path: string): Promise<T>;
  /** A write. In a dry run it prints the request, sends nothing and throws `DryRunDone`. */
  send<T = unknown>(method: WriteMethod, path: string, body?: unknown): Promise<T>;
  /** A request with a write method that writes nothing, such as a plan. It runs in a dry run too. */
  preview<T = unknown>(method: WriteMethod, path: string, body?: unknown): Promise<T>;
}

export interface ApiConfig {
  baseUrl: string;
  token: string;
  dryRun: boolean;
  /** Prints the request of a dry run. */
  onDryRun: (request: DryRequest) => void;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** An admin path: `/api/admin/` and each part URL-encoded. `adminPath("projects", "a b")` is `/api/admin/projects/a%20b`. */
export function adminPath(...parts: string[]): string {
  return `/api/admin/${parts.map((p) => encodeURIComponent(p)).join("/")}`;
}

/** A path with a query string. Parameters that are undefined are left out. */
export function withQuery(path: string, query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
  const text = params.toString();
  return text === "" ? path : `${path}?${text}`;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export function createApi(config: ApiConfig): Api {
  const { baseUrl, token, dryRun, onDryRun } = config;
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const redact = (text: string) => text.split(token).join("[token]");

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    let text: string;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new CliError(
        EXIT.error,
        timedOut
          ? { error: `the server did not answer within ${timeoutMs / 1000} s`, code: "timeout", hint: "check that the server runs. A write may still have happened: read it again to see" }
          : { error: `could not reach the server: ${redact(describe(err))}`, code: "network", hint: "check --url or PREFBASE_URL, and that the server runs" },
      );
    }
    let json: unknown;
    if (text !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    if (response.ok) {
      if (text !== "" && json === undefined) throw badAnswer(response.status);
      return json as T;
    }
    throw serverError(response.status, json);
  }

  function serverError(status: number, json: unknown): CliError {
    if (status >= 500) {
      // A 5xx body is generic by design, with no hint.
      return new CliError(EXIT.error, { error: `the server failed (HTTP ${status})`, code: isBody(json) ? json.code : "internal", hint: "try again. If it fails again, read the server's log" }, status);
    }
    if (!isBody(json)) return badAnswer(status);
    const body: ErrorBody = { error: redact(json.error), code: json.code, hint: typeof json.hint === "string" ? redact(json.hint) : "" };
    if (typeof json.key === "string") body.key = json.key;
    if (typeof json.expected === "string") body.expected = redact(json.expected);
    return new CliError(exitOf(status, json.code), body, status);
  }

  return {
    get: (path) => request("GET", path),
    preview: (method, path, body) => request(method, path, body),
    async send(method, path, body) {
      if (dryRun) {
        onDryRun({ method, path, ...(body !== undefined ? { body } : {}) });
        throw new DryRunDone();
      }
      return request(method, path, body);
    },
  };
}

function isBody(json: unknown): json is { error: string; code: string; hint?: unknown; key?: unknown; expected?: unknown } {
  return typeof json === "object" && json !== null && typeof (json as { error?: unknown }).error === "string" && typeof (json as { code?: unknown }).code === "string";
}

function badAnswer(status: number): CliError {
  return new CliError(
    exitOf(status, ""),
    { error: `the answer (HTTP ${status}) is not a Prefbase answer`, code: "bad_answer", hint: "check --url or PREFBASE_URL: it must be the Prefbase server's base URL, such as http://127.0.0.1:8841" },
    status,
  );
}

/** One line about a failed fetch, with the cause's code, such as ECONNREFUSED. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return "the request failed";
  const cause = err.cause;
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: unknown }).code;
    return `${typeof code === "string" ? `${code}: ` : ""}${cause.message}`;
  }
  return err.message;
}
