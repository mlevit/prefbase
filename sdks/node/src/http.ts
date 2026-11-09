import type { FetchLike } from "./types.js";

/** What the SDK keeps of a response: the status, the ETag and the parsed JSON body (undefined when there is none). */
export interface HttpResult {
  status: number;
  etag: string | null;
  json: unknown;
}

/** The request never produced a response: a network error or a timeout. `reason` has the token removed. */
export class NetworkError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "NetworkError";
    this.reason = reason;
  }
}

export interface Transport {
  /** Sends one request. A GET gets one quick retry on a network error and on 502, 503 and 504. It throws `NetworkError`. */
  request(method: "GET" | "PATCH", path: string, init?: { headers?: Record<string, string>; body?: string }): Promise<HttpResult>;
}

const RETRY_DELAY_MS = 100;
const RETRY_STATUSES = new Set([502, 503, 504]);

/** Removes the token from a text, in case a custom `fetch` or a server repeats it. */
export function redact(text: string, token: string): string {
  return text.split(token).join("[token]");
}

export function createTransport(config: { baseUrl: string; token: string; timeoutMs: number; fetch: FetchLike }): Transport {
  const { baseUrl, token, timeoutMs, fetch } = config;

  /** Describes a failure in one line. It keeps no error object, only text without the token. */
  function describe(error: unknown): string {
    let text = error instanceof Error ? `${error.name}: ${error.message}` : "request failed";
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof Error) {
      const code = (cause as Error & { code?: unknown }).code;
      text += ` (${typeof code === "string" ? `${code}: ` : ""}${cause.message})`;
    }
    return redact(text, token);
  }

  async function once(
    method: string,
    path: string,
    init: { headers?: Record<string, string>; body?: string },
  ): Promise<HttpResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...init.headers },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: controller.signal,
      });
      // The timer keeps running while the body is read, so a server that stalls mid-body cannot hang the call.
      const text = await response.text();
      let json: unknown;
      if (text !== "") {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
      }
      return { status: response.status, etag: response.headers.get("etag"), json };
    } catch (error) {
      throw new NetworkError(timedOut ? `the request timed out after ${timeoutMs} ms` : describe(error));
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async request(method, path, init = {}) {
      if (method !== "GET") return once(method, path, init);
      let result: HttpResult | undefined;
      let failure: NetworkError | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        try {
          result = await once(method, path, init);
          failure = undefined;
          if (!RETRY_STATUSES.has(result.status)) return result;
        } catch (error) {
          failure = error as NetworkError;
          result = undefined;
        }
      }
      if (failure !== undefined) throw failure;
      return result as HttpResult;
    },
  };
}
