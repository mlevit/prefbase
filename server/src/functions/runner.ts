/**
 * Runs one function in a fresh worker thread (`sandbox.ts`) and ends the worker when the run ends.
 * The worker gets an empty `process.env`: the only environment values it sees are the allowed ones, in `workerData`.
 * It has no network: each `ctx.fetch` comes here as a message, and `hostFetch` makes the request.
 */
import { Worker } from "node:worker_threads";
import type { JsonValue } from "../domain/types.js";
import { hostFetch, type AllowedHost, type FetchSummary, type GuestRequest, type Resolve, type Send } from "./fetch.js";
import { RUN_LIMITS, WORKER_RESOURCE_LIMITS, type RunErrorCode, type RunLimits } from "./limits.js";
import type { FetchReply, SandboxInput, SandboxMessage } from "./sandbox.js";

/** What one run computes. */
export interface RunRequest {
  source: string;
  preference: { key: string; type: string };
  /** For a default function: the options on offer now, or null. An options function gets null. A value is a scalar, a list's object item or a map's key. */
  options: { value: JsonValue; label?: string }[] | null;
  /** `ctx.now`, from the app's clock. */
  now: number;
}

/** Where a run may reach, and what it may read. */
export interface RunSettings {
  allowed: readonly AllowedHost[];
  /** The values of the names in `PREFBASE_FUNCTION_ENV`, as `ctx.env`. */
  env: Readonly<Record<string, string>>;
  /** Tests only: smaller limits. */
  limits?: Partial<RunLimits>;
  /** Tests only: a resolver or a sender in place of DNS and node:http. */
  resolve?: Resolve;
  send?: Send;
}

export type RunOutcome = { ok: true; value: JsonValue } | { ok: false; code: RunErrorCode; message: string };

/** The outcome of a run, with what a test run shows. Env values are scrubbed from every text in it. */
export interface RunReport {
  outcome: RunOutcome;
  logs: string[];
  fetches: FetchSummary[];
  cpuMs: number;
  wallMs: number;
}

// The worker file next to this module: sandbox.ts under the tests, sandbox.js in dist.
const WORKER_URL = new URL(import.meta.url.endsWith(".ts") ? "./sandbox.ts" : "./sandbox.js", import.meta.url);

let active = 0;

/** The workers that have not exited yet. A test checks that a run leaves none behind. */
export function activeWorkers(): number {
  return active;
}

/** Replaces each env value in a text with `[env:NAME]`, so a secret never reaches a log line, an error or an answer. */
export function scrubber(env: Readonly<Record<string, string>>): (text: string) => string {
  const pairs = Object.entries(env)
    .filter(([, value]) => value !== "")
    .sort((a, b) => b[1].length - a[1].length);
  return (text) => pairs.reduce((out, [name, value]) => out.split(value).join(`[env:${name}]`), text);
}

/** Runs the function and resolves once its worker has exited. Never rejects: a failure is `outcome.ok: false`. */
export function runFunction(request: RunRequest, settings: RunSettings): Promise<RunReport> {
  const limits: RunLimits = { ...RUN_LIMITS, ...settings.limits };
  const scrub = scrubber(settings.env);
  const secrets = Object.values(settings.env).filter((v) => v !== "");
  const started = performance.now();
  const controller = new AbortController();
  const budget = { left: limits.fetchCalls };
  const logs: string[] = [];
  const fetches: FetchSummary[] = [];
  let refused = false;
  let cpuMs = 0;

  const input: SandboxInput = {
    source: request.source,
    ctx: JSON.stringify({ now: request.now, preference: request.preference, options: request.options }),
    env: JSON.stringify(settings.env),
    limits: {
      memoryBytes: limits.memoryBytes,
      stackBytes: limits.stackBytes,
      cpuMs: limits.cpuMs,
      resultBytes: limits.resultBytes,
      requestBytes: limits.requestBytes,
      logLines: limits.logLines,
      logLineChars: limits.logLineChars,
    },
  };
  // env: {} gives the worker an empty process.env. stdout and stderr: the worker's own output is read and dropped here.
  const worker = new Worker(WORKER_URL, { workerData: input, env: {}, resourceLimits: { ...WORKER_RESOURCE_LIMITS }, stdout: true, stderr: true });
  active += 1;
  worker.stdout.resume();
  worker.stderr.resume();

  return new Promise<RunReport>((resolve) => {
    let outcome: RunOutcome | null = null;
    const end = (o: RunOutcome) => {
      if (outcome !== null) return;
      outcome = o.ok ? o : { ...o, message: scrub(o.message) };
      clearTimeout(timer);
      controller.abort();
      void worker.terminate();
    };
    const timer = setTimeout(() => {
      end({ ok: false, code: "timeout", message: `the run took longer than ${limits.wallMs} ms` });
    }, limits.wallMs);

    worker.on("message", (msg: SandboxMessage) => {
      if (outcome !== null) return;
      if (msg.type === "log") {
        if (logs.length < limits.logLines) logs.push(scrub(msg.line).slice(0, limits.logLineChars));
      } else if (msg.type === "fetch") {
        void answerFetch(msg.id, msg.request);
      } else {
        cpuMs = msg.cpuMs;
        if (!msg.ok) {
          end({ ok: false, code: msg.code === "threw" && refused ? "fetch_refused" : msg.code, message: msg.message });
        } else if (secrets.some((s) => msg.json.includes(s))) {
          end({ ok: false, code: "secret_in_result", message: "the result holds the value of an environment variable" });
        } else {
          end(parseResult(msg.json));
        }
      }
    });
    worker.on("error", (err) => {
      end({ ok: false, code: "worker_failed", message: err.message });
    });
    worker.on("exit", () => {
      active -= 1;
      end({ ok: false, code: "worker_failed", message: "the worker stopped before the run ended" });
      resolve({ outcome: outcome ?? { ok: false, code: "worker_failed", message: "no outcome" }, logs, fetches, cpuMs, wallMs: Math.round(performance.now() - started) });
    });

    const answerFetch = async (id: number, text: string) => {
      const request = parseRequest(text);
      const result =
        request === null
          ? { error: "ctx.fetch: the request is not valid", summaries: [] }
          : await hostFetch(request, {
              allowed: settings.allowed,
              limits,
              budget,
              signal: controller.signal,
              ...(settings.resolve !== undefined ? { resolve: settings.resolve } : {}),
              ...(settings.send !== undefined ? { send: settings.send } : {}),
            });
      for (const s of result.summaries) {
        if (s.refused === true) refused = true;
        fetches.push({ ...s, path: scrub(s.path), ...(s.error !== undefined ? { error: scrub(s.error) } : {}) });
      }
      if (outcome !== null) return;
      const reply: FetchReply = {
        type: "fetch-result",
        id,
        text: JSON.stringify(result.response !== undefined ? result.response : { error: scrub(result.error ?? "ctx.fetch: the request failed") }),
      };
      worker.postMessage(reply);
    };
  });
}

/** The result text from the guest. The host parses it again: it trusts no check made in the guest. */
function parseResult(json: string): RunOutcome {
  try {
    return { ok: true, value: JSON.parse(json) as JsonValue };
  } catch {
    return { ok: false, code: "invalid_result", message: "the result is not JSON" };
  }
}

/** The guest's request JSON, checked field by field. Null when it is not a request. */
function parseRequest(text: string): GuestRequest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const headers = r.headers;
  if (typeof r.url !== "string" || typeof r.method !== "string" || (r.body !== null && typeof r.body !== "string")) return null;
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return null;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") return null;
    out[name] = value;
  }
  return { url: r.url, method: r.method, headers: out, body: r.body };
}
