/**
 * The server refused a request: it answered with a 4xx status. The fields come from the error body
 * `{ error, code, key?, expected?, hint }`. A write that fails validation has `code` `invalid_type`,
 * `not_in_enum`, `out_of_range` and so on, with the preference `key` and what was `expected`.
 */
export class PrefbaseError extends Error {
  readonly status: number;
  readonly code: string;
  readonly key?: string;
  readonly expected?: string;
  readonly hint: string;

  constructor(init: { message: string; status: number; code: string; key?: string; expected?: string; hint?: string }) {
    super(init.message);
    this.name = "PrefbaseError";
    this.status = init.status;
    this.code = init.code;
    if (init.key !== undefined) this.key = init.key;
    if (init.expected !== undefined) this.expected = init.expected;
    this.hint = init.hint ?? "";
  }
}

/**
 * The SDK could not get an answer. A read rejects with it only when no fallback exists. A write rejects with it
 * when the request fails, times out or the server answers 5xx. After a timeout the write may still have happened:
 * read the segment again to see. The SDK never queues or retries a write.
 */
export class PrefbaseUnavailableError extends Error {
  /** A short description of the failure, with the token removed. */
  readonly reason: string;
  /** The HTTP status, when the server answered. */
  readonly status?: number;

  constructor(message: string, init: { reason: string; status?: number }) {
    super(message);
    this.name = "PrefbaseUnavailableError";
    this.reason = init.reason;
    if (init.status !== undefined) this.status = init.status;
  }
}
