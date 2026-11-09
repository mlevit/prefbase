/**
 * The worker thread of one function run: QuickJS in WebAssembly, with no file, process, module or network access.
 * The runner (`runner.ts`) starts one worker per run and terminates it when the run ends.
 *
 * This file has no relative import at run time: the runner loads it as `sandbox.ts` under the tests and as
 * `sandbox.js` from `dist`. The limits come in `workerData`.
 *
 * The guest gets two host functions, and nothing else from the host. Both take and give strings only:
 * - fetch: a request as JSON. It returns a promise of the answer as JSON. The runner makes the request.
 * - log: one console line.
 * A prelude builds `ctx`, `ctx.fetch` and `console` from them before the function's own code runs.
 */
import { isMainThread, parentPort, workerData, type MessagePort } from "node:worker_threads";
import variantModule from "@jitl/quickjs-wasmfile-release-asyncify";
import { newQuickJSAsyncWASMModuleFromVariant, type QuickJSAsyncVariant, type QuickJSDeferredPromise, type QuickJSHandle } from "quickjs-emscripten-core";

// The package's types describe its CommonJS build, where the variant is `.default`. Its ES module, which this file
// loads, exports the variant itself.
const variant = ((variantModule as { default?: QuickJSAsyncVariant }).default ?? variantModule) as QuickJSAsyncVariant;

/** What the runner sends in `workerData`. */
export interface SandboxInput {
  source: string;
  /** JSON of `{ now, preference: { key, type }, options }`: the guest's `ctx` without env and fetch. */
  ctx: string;
  /** JSON of the allowed environment variables. */
  env: string;
  limits: { memoryBytes: number; stackBytes: number; cpuMs: number; resultBytes: number; requestBytes: number; logLines: number; logLineChars: number };
}

/** A message from the worker to the runner. */
export type SandboxMessage =
  | { type: "fetch"; id: number; request: string }
  | { type: "log"; line: string }
  | { type: "done"; ok: true; json: string; cpuMs: number }
  | { type: "done"; ok: false; code: SandboxErrorCode; message: string; cpuMs: number };

/** A message from the runner to the worker: the answer to a fetch, as JSON of `{ status, headers, body }` or `{ error }`. */
export interface FetchReply {
  type: "fetch-result";
  id: number;
  text: string;
}

export type SandboxErrorCode = "syntax_error" | "no_run" | "threw" | "cpu_limit" | "memory_limit" | "never_settled" | "invalid_result" | "result_too_large" | "worker_failed";

/**
 * Runs in the guest before the function's code. It captures what it needs, so the function cannot change how the
 * host functions are called, and returns `start`. The host keeps `start` and never puts it on `globalThis`.
 * It is a convenience, not a boundary: the host checks every string it gets from the guest.
 */
const PRELUDE = `(function (fetchHost, logHost) {
  "use strict";
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const toText = String;
  const keys = Object.keys;
  const freeze = Object.freeze;
  const format = (v) => {
    if (typeof v === "string") return v;
    try {
      const s = stringify(v);
      return s === undefined ? toText(v) : s;
    } catch {
      return toText(v);
    }
  };
  const log = (...args) => { logHost(args.map(format).join(" ")); };
  globalThis.console = freeze({ log, info: log, warn: log, error: log, debug: log });
  const fetch = (url, init) => {
    const i = init === undefined || init === null ? {} : init;
    const headers = {};
    if (i.headers !== undefined && i.headers !== null) for (const name of keys(i.headers)) headers[toText(name)] = toText(i.headers[name]);
    const request = { url: toText(url), method: i.method === undefined ? "GET" : toText(i.method), headers, body: i.body === undefined || i.body === null ? null : toText(i.body) };
    return fetchHost(stringify(request)).then((text) => {
      const r = parse(text);
      if (r.error !== undefined) throw new TypeError(r.error);
      const body = r.body;
      return freeze({
        ok: r.status >= 200 && r.status <= 299,
        status: r.status,
        headers: freeze(r.headers),
        text: () => Promise.resolve(body),
        json: () => Promise.resolve().then(() => parse(body)),
      });
    });
  };
  return function start(run, ctxText, envText) {
    const base = parse(ctxText);
    const ctx = freeze({ now: base.now, preference: freeze(base.preference), options: base.options, env: freeze(parse(envText)), fetch });
    return Promise.resolve()
      .then(() => run(ctx))
      .then((result) => {
        const text = stringify(result);
        if (typeof text !== "string") throw new TypeError("run(ctx) returned no JSON value");
        return text;
      });
  };
})`;

/**
 * Milliseconds of CPU time that this thread has used (user and system). The interrupt handler reads it, so the CPU
 * limit counts CPU time, not wall-clock time. Node 22.19 added `process.threadCpuUsage`. On an older Node it falls back
 * to the wall clock, and the limit then counts a pause of the thread too.
 */
const clock: () => number =
  typeof (process as { threadCpuUsage?: unknown }).threadCpuUsage === "function"
    ? () => {
        const u = process.threadCpuUsage();
        return (u.user + u.system) / 1000;
      }
    : () => performance.now();

if (!isMainThread && parentPort !== null) {
  const port = parentPort;
  void main(port, workerData as SandboxInput).catch((err: unknown) => {
    post(port, { type: "done", ok: false, code: "worker_failed", message: err instanceof Error ? err.message : String(err), cpuMs: 0 });
  });
}

function post(port: MessagePort, message: SandboxMessage): void {
  port.postMessage(message);
}

async function main(port: MessagePort, input: SandboxInput): Promise<void> {
  const { limits } = input;
  const module = await newQuickJSAsyncWASMModuleFromVariant(variant);
  // Never `setModuleLoader`: without a loader, `import()` rejects. The code runs as a global script, so a static
  // `import` is a syntax error. Never call `decodeBinaryJSON`: it feeds bytes to the bytecode reader (CVE-2026-88378).
  const rt = module.newRuntime();
  rt.setMemoryLimit(limits.memoryBytes);
  rt.setMaxStackSize(limits.stackBytes);

  // CPU: the CPU time of this worker thread while it runs the guest. `since` is set while the guest runs. A wait for
  // ctx.fetch is outside the guest, and a busy host that pauses the thread adds no CPU time, so neither counts.
  let cpu = 0;
  let since: number | null = null;
  const spent = () => cpu + (since === null ? 0 : clock() - since);
  rt.setInterruptHandler(() => spent() > limits.cpuMs);
  const guest = <T>(fn: () => T): T => {
    since = clock();
    try {
      return fn();
    } finally {
      cpu += clock() - since;
      since = null;
    }
  };

  const vm = rt.newContext();
  let finished = false;
  const finish = (message: SandboxMessage) => {
    if (finished) return;
    finished = true;
    post(port, message);
  };
  const fail = (code: SandboxErrorCode, message: string) => finish({ type: "done", ok: false, code, message, cpuMs: Math.round(spent()) });

  /** The text of a thrown guest value: `name: message` for an error. It runs guest getters, so it counts as guest time. */
  const errorText = (handle: QuickJSHandle): string => {
    try {
      return guest(() => {
        if (vm.typeof(handle) !== "object") return String(vm.dump(handle));
        const name = vm.getProp(handle, "name");
        const message = vm.getProp(handle, "message");
        const text = `${vm.typeof(name) === "string" ? vm.getString(name) : "Error"}: ${vm.typeof(message) === "string" ? vm.getString(message) : ""}`;
        name.dispose();
        message.dispose();
        return text;
      });
    } catch {
      return "Error";
    }
  };
  /**
   * The code of a failure, from the error text and the CPU spent. Memory comes first: a native call (an allocation, a
   * copy) does not reach the interrupt handler, so a memory bomb can pass the CPU limit before it runs out of memory.
   */
  const codeOf = (text: string, otherwise: SandboxErrorCode): SandboxErrorCode => {
    if (/out of memory|stack overflow|Maximum call stack/i.test(text)) return "memory_limit";
    if (spent() > limits.cpuMs) return "cpu_limit";
    return otherwise;
  };

  let nextId = 1;
  const inflight = new Map<number, QuickJSDeferredPromise>();
  const fetchFn = vm.newFunction("fetch", (requestHandle) => {
    const deferred = vm.newPromise();
    const id = nextId++;
    inflight.set(id, deferred);
    const request = vm.typeof(requestHandle) === "string" ? vm.getString(requestHandle) : "";
    // The runner checks the request again. This only keeps a huge one from crossing the thread.
    if (request.length > limits.requestBytes * 2 + 16_384) {
      setImmediate(() => reply({ type: "fetch-result", id, text: JSON.stringify({ error: "ctx.fetch: the request is too large" }) }));
    } else {
      post(port, { type: "fetch", id, request });
    }
    return deferred.handle;
  });
  let lines = 0;
  const logFn = vm.newFunction("log", (lineHandle) => {
    if (lines >= limits.logLines) return;
    lines += 1;
    const line = vm.typeof(lineHandle) === "string" ? vm.getString(lineHandle) : "";
    post(port, { type: "log", line: line.slice(0, limits.logLineChars) });
  });

  // The prelude: a function of the two host functions that returns `start`.
  const prelude = guest(() => vm.evalCode(PRELUDE, "prelude.js", { type: "global", strict: true }));
  if (prelude.error) {
    const text = errorText(prelude.error);
    fail("worker_failed", `the prelude did not compile: ${text}`);
    return;
  }
  const made = guest(() => vm.callFunction(prelude.value, vm.undefined, fetchFn, logFn));
  if (made.error) {
    fail("worker_failed", `the prelude failed: ${errorText(made.error)}`);
    return;
  }
  const start = made.value;

  // The function's own code, as a global script.
  const loaded = guest(() => vm.evalCode(input.source, "function.js", { type: "global" }));
  if (loaded.error) {
    const text = errorText(loaded.error);
    fail(codeOf(text, /^SyntaxError/.test(text) ? "syntax_error" : "threw"), text);
    return;
  }
  const run = guest(() => vm.getProp(vm.global, "run"));
  if (vm.typeof(run) !== "function") {
    fail("no_run", "the source defines no function run(ctx)");
    return;
  }
  const started = guest(() => vm.callFunction(start, vm.undefined, run, vm.newString(input.ctx), vm.newString(input.env)));
  if (started.error) {
    const text = errorText(started.error);
    fail(codeOf(text, "threw"), text);
    return;
  }
  const promise = started.value;

  const settle = () => {
    if (finished) return;
    const jobs = guest(() => rt.executePendingJobs(-1));
    if (jobs.error) {
      // A job that throws outside a promise chain: an interrupt or an engine error.
      const text = errorText(jobs.error);
      fail(codeOf(text, "threw"), text);
      return;
    }
    const state = vm.getPromiseState(promise);
    if (state.type === "rejected") {
      const text = errorText(state.error);
      fail(codeOf(text, "threw"), text);
      return;
    }
    if (state.type === "fulfilled") {
      deliver(state.value);
      return;
    }
    // Pending, with nothing that could settle it: the guest has no timers, so only a fetch answer can. An interrupt
    // inside a job can leave the promise pending too, so the CPU spent decides the code.
    if (inflight.size === 0 && !rt.hasPendingJob()) {
      if (spent() > limits.cpuMs) fail("cpu_limit", "InternalError: interrupted");
      else fail("never_settled", "run(ctx) returned a promise that nothing can settle");
    }
  };

  const deliver = (value: QuickJSHandle) => {
    if (vm.typeof(value) !== "string") {
      fail("invalid_result", "run(ctx) returned no JSON value");
      return;
    }
    // The length first, so a huge string is never copied out of the guest.
    const length = vm.getProp(value, "length");
    const units = vm.typeof(length) === "number" ? vm.getNumber(length) : Infinity;
    length.dispose();
    if (units > limits.resultBytes) {
      fail("result_too_large", `the result is larger than ${limits.resultBytes} bytes of JSON`);
      return;
    }
    const json = vm.getString(value);
    if (Buffer.byteLength(json, "utf8") > limits.resultBytes) {
      fail("result_too_large", `the result is larger than ${limits.resultBytes} bytes of JSON`);
      return;
    }
    finish({ type: "done", ok: true, json, cpuMs: Math.round(spent()) });
  };

  const reply = (msg: FetchReply) => {
    const deferred = inflight.get(msg.id);
    if (deferred === undefined || finished) return;
    inflight.delete(msg.id);
    const text = vm.newString(msg.text);
    deferred.resolve(text);
    text.dispose();
    settle();
  };
  port.on("message", (msg: FetchReply) => {
    if (msg.type === "fetch-result") reply(msg);
  });

  settle();
}
