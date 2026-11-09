/**
 * The limits of one function run (the upstream design notes, "Functions"). The definition limits (source size, TTL, options
 * size) are in `domain/functions.ts`, because the domain checks them when a definition is saved.
 */
export interface RunLimits {
  /** The QuickJS heap of one run. An allocation past it fails with an out-of-memory error in the guest. */
  memoryBytes: number;
  /** The QuickJS stack of one run. Deeper recursion fails with a stack overflow in the guest. */
  stackBytes: number;
  /**
   * CPU time of the worker thread while it runs the function's own JavaScript. A wait for ctx.fetch does not count, and
   * a busy host that pauses the thread does not count either. The interrupt handler stops it.
   */
  cpuMs: number;
  /** The whole run, fetches included. Then the host terminates the worker. */
  wallMs: number;
  /** ctx.fetch calls per run. Each redirect hop counts as one call. */
  fetchCalls: number;
  /** One ctx.fetch call, from the connect to the last byte. */
  fetchMs: number;
  /** One response body. */
  responseBytes: number;
  /** One request body. */
  requestBytes: number;
  /** The result, as UTF-8 JSON. */
  resultBytes: number;
  /** console lines kept for a test run, and the characters kept of each. */
  logLines: number;
  logLineChars: number;
}

export const RUN_LIMITS: Readonly<RunLimits> = Object.freeze({
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 256 * 1024,
  // 250 ms: a 968 KB JSON answer took up to 76 ms of CPU time on a busy machine, so 100 ms was tight.
  cpuMs: 250,
  wallMs: 10_000,
  fetchCalls: 5,
  fetchMs: 5_000,
  responseBytes: 1024 * 1024,
  requestBytes: 64 * 1024,
  resultBytes: 64 * 1024,
  logLines: 50,
  logLineChars: 500,
});

/**
 * The V8 heap of the worker thread that hosts QuickJS. The guest's memory is WebAssembly memory outside this heap.
 * This caps what the host side of the worker can hold: the result text and the response bodies passed through it.
 */
export const WORKER_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });

/** Why a run failed. It is stored, logged and shown to an admin. It never holds a value. */
export const RUN_ERROR_CODES = [
  "syntax_error",
  "no_run",
  "threw",
  "fetch_refused",
  "cpu_limit",
  "memory_limit",
  "timeout",
  "never_settled",
  "invalid_result",
  "result_too_large",
  "secret_in_result",
  "worker_failed",
] as const;
export type RunErrorCode = (typeof RUN_ERROR_CODES)[number];
