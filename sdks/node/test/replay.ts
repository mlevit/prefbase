import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";

/**
 * A replay server for the golden contract files (`server/test/fixtures/contract/*.json`, format in
 * the upstream design notes, "Golden contract files"). It serves one file: each request that arrives must match the next
 * step, and the answer is the recorded response. A request that differs is written to `problems`, and the server
 * still sends the recorded answer, so the replay goes on and the test reports every difference at the end.
 *
 * It ignores `before`, which only the server's own test acts on.
 */

export interface GoldenStep {
  request: { method: string; path: string; headers: Record<string, string>; body?: unknown };
  response: { status: number; headers?: Record<string, string | null>; body?: unknown };
  capture?: Record<string, string>;
  before?: unknown;
}

export interface GoldenFile {
  name: string;
  steps: GoldenStep[];
}

/** The tokens a file names with `{{TOKEN}}` and the rest. The values are made up: the replay server accepts any. */
export const REPLAY_TOKENS: Record<string, string> = {
  TOKEN: "pbp_replay_rw_token",
  RO_TOKEN: "pbp_replay_ro_token",
  OTHER_TOKEN: "pbp_replay_other_token",
  REVOKED_TOKEN: "pbp_replay_revoked_token",
  ADMIN_TOKEN: "pba_replay_admin_token",
};

export interface Replay {
  url: string;
  /** The value of each `{{name}}`: the tokens, and what the steps captured so far. */
  vars: Record<string, string>;
  /** What did not match, one line each. */
  problems: string[];
  /** How many requests arrived. */
  served(): number;
  close(): Promise<void>;
}

/** Replaces each `{{name}}` with its value. It throws for a name it does not know, so a typo in a file fails the test. */
export function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new Error(`the golden file uses {{${name}}}, which no earlier step captured`);
    return value;
  });
}

/** A header of a request or response record, by name without regard to case. */
export function headerOf<T>(headers: Record<string, T> | undefined, name: string): T | undefined {
  const key = Object.keys(headers ?? {}).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined || headers === undefined ? undefined : headers[key];
}

export async function startReplay(file: GoldenFile): Promise<Replay> {
  const vars: Record<string, string> = { ...REPLAY_TOKENS };
  const problems: string[] = [];
  const sockets = new Set<Socket>();
  let index = 0;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const at = index++;
      const step = file.steps[at];
      const label = `${file.name} step ${at + 1}`;
      if (step === undefined) {
        problems.push(`${label}: the file has no such step, but ${req.method} ${req.url} arrived`);
        res.writeHead(599).end();
        return;
      }
      try {
        compare(step, req.method ?? "", req.url ?? "", req.headers, Buffer.concat(chunks).toString("utf8"), label);
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
      for (const [name, spec] of Object.entries(step.capture ?? {})) {
        const value = capture(step, spec);
        if (value === undefined) problems.push(`${label}: nothing to capture for ${name} from ${spec}`);
        else vars[name] = value;
      }
      // A null header value means "the answer must not have it", so it is not sent.
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(step.response.headers ?? {})) if (value !== null) headers[name] = value;
      if (step.response.body === undefined) {
        res.writeHead(step.response.status, headers).end();
      } else {
        res.writeHead(step.response.status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(step.response.body));
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  function compare(
    step: GoldenStep,
    method: string,
    target: string,
    headers: Record<string, string | string[] | undefined>,
    body: string,
    label: string,
  ): void {
    const wantPath = fill(step.request.path, vars);
    if (method !== step.request.method) problems.push(`${label}: method ${method}, the file says ${step.request.method}`);
    if (target !== wantPath) problems.push(`${label}: path ${target}, the file says ${wantPath}`);
    // Only the headers a file lists are compared.
    for (const [name, value] of Object.entries(step.request.headers)) {
      const want = fill(value, vars);
      const got = headers[name.toLowerCase()];
      if (got !== want) problems.push(`${label}: header ${name} is ${JSON.stringify(got)}, the file says ${JSON.stringify(want)}`);
    }
    if (step.request.body === undefined) {
      if (body !== "") problems.push(`${label}: the request has a body, the file says it has none`);
    } else if (body === "" || !isDeepStrictEqual(JSON.parse(body) as unknown, step.request.body)) {
      problems.push(`${label}: body ${body}, the file says ${JSON.stringify(step.request.body)}`);
    }
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    vars,
    problems,
    served: () => index,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** `headers.<name>` or `body.<dotted.path>` of the recorded response. */
function capture(step: GoldenStep, spec: string): string | undefined {
  if (spec.startsWith("headers.")) return headerOf(step.response.headers, spec.slice("headers.".length)) ?? undefined;
  if (!spec.startsWith("body.")) return undefined;
  let value: unknown = step.response.body;
  for (const part of spec.slice("body.".length).split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
}
