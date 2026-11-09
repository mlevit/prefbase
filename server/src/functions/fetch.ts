/**
 * `ctx.fetch`: the only door from a function to the network. The runner calls `hostFetch` for each request the guest
 * makes. The rules (the upstream design notes, "ctx.fetch"):
 * - The host and port must be on the allowlist (`PREFBASE_FUNCTION_ALLOWED_HOSTS`). An empty list allows nothing.
 *   The match is on the name as written in the URL, so `localhost` does not match a listed `127.0.0.1`.
 * - The name is resolved once, and the request connects to that address. There is no second lookup, so a DNS answer
 *   that changes between the check and the connect (DNS rebinding) cannot move the request.
 * - A redirect is followed only to a listed host, and each hop counts as a call.
 * - GET and POST only. Host, Connection, Content-Length and Transfer-Encoding cannot be set.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";

/** One entry of the allowlist. `port` null: the default port of the scheme (80 for http, 443 for https). */
export interface AllowedHost {
  /** Lower case. An IPv6 address without its brackets. */
  host: string;
  port: number | null;
}

export interface FetchLimits {
  fetchCalls: number;
  fetchMs: number;
  responseBytes: number;
  requestBytes: number;
}

/** What the guest sends: the prelude's JSON. */
export interface GuestRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface GuestResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** One request, for the log and the test run. Never the query, the headers or a body. */
export interface FetchSummary {
  method: string;
  host: string;
  /** The path without the query. The runner scrubs env values from it. */
  path: string;
  status: number | null;
  ms: number;
  bytes: number;
  /** Why the request was not sent, or failed. */
  error?: string;
  /** The rules refused the request, so it was never sent. */
  refused?: true;
}

/** Resolves a name to one address. Called once per request. */
export type Resolve = (host: string) => Promise<{ address: string; family: 4 | 6 }>;

/** Makes one HTTP request to a pinned address. Tests replace it. */
export type Send = (target: SendTarget, signal: AbortSignal, limits: FetchLimits) => Promise<GuestResponse>;

export interface SendTarget {
  url: URL;
  /** The name as written in the URL (for TLS and the Host header), and the address to connect to. */
  host: string;
  address: string;
  family: 4 | 6;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface FetchDeps {
  allowed: readonly AllowedHost[];
  limits: FetchLimits;
  /** The calls this run may still make. Each hop takes one. */
  budget: { left: number };
  /** Aborts every request of the run when the run ends. */
  signal: AbortSignal;
  resolve?: Resolve;
  send?: Send;
}

const REFUSED_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Parses `PREFBASE_FUNCTION_ALLOWED_HOSTS`: a comma list of `host` or `host:port`. Throws a message for a bad entry. */
export function parseAllowedHosts(text: string | undefined): AllowedHost[] {
  if (text === undefined || text.trim() === "") return [];
  return text
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((entry) => {
      // [v6]:port, [v6], v4:port, name:port, v4, name.
      const m = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(entry) ?? /^([^:[\]]+)(?::(\d{1,5}))?$/.exec(entry);
      const host = m?.[1]?.toLowerCase();
      const port = m?.[2] === undefined ? null : Number(m[2]);
      const name = host !== undefined && (isIP(host) !== 0 || /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*$/.test(host));
      if (host === undefined || !name || (port !== null && (port < 1 || port > 65535))) {
        throw new Error("is a comma list of host or host:port, such as api.example.com,127.0.0.1:5055,[::1]:8080");
      }
      return { host, port };
    });
}

/** True when the URL's host and port are listed. `host` alone allows the scheme's default port only. */
export function isAllowed(allowed: readonly AllowedHost[], url: URL): boolean {
  const host = hostOf(url);
  const port = portOf(url);
  return allowed.some((a) => a.host === host && (a.port ?? (url.protocol === "https:" ? 443 : 80)) === port);
}

/** Runs one guest request, with its redirects. Never throws: a refusal or a failure is `{ error }`. */
export async function hostFetch(request: GuestRequest, deps: FetchDeps): Promise<{ response?: GuestResponse; error?: string; summaries: FetchSummary[] }> {
  const summaries: FetchSummary[] = [];
  const resolve = deps.resolve ?? lookupOnce;
  const send = deps.send ?? sendHttp;
  const method = String(request.method).toUpperCase();
  const refuse = (error: string, url?: URL) => {
    summaries.push({ method, host: url === undefined ? "" : hostOf(url), path: url?.pathname ?? "", status: null, ms: 0, bytes: 0, error, refused: true });
    return { error: `ctx.fetch: ${error}`, summaries };
  };
  if (method !== "GET" && method !== "POST") return refuse("the method must be GET or POST");
  if (request.body !== null && method !== "POST") return refuse("only a POST has a body");
  if (request.body !== null && Buffer.byteLength(request.body, "utf8") > deps.limits.requestBytes) return refuse(`the body is larger than ${deps.limits.requestBytes} bytes`);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name) || /[\r\n\0]/.test(value)) return refuse(`the header ${JSON.stringify(name)} is not valid`);
    if (REFUSED_HEADERS.has(lower)) return refuse(`the header ${name} cannot be set`);
    headers[lower] = value;
  }
  // The body is read as text, so it must not be compressed.
  headers["accept-encoding"] = "identity";

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return refuse("the URL is not valid");
  }
  let hopMethod = method;
  let body = request.body;
  for (;;) {
    if (url.protocol !== "http:" && url.protocol !== "https:") return refuse("the URL must be http or https", url);
    if (url.username !== "" || url.password !== "") return refuse("the URL must not hold a user name or password", url);
    if (!isAllowed(deps.allowed, url)) return refuse(`${hostOf(url)}:${portOf(url)} is not in PREFBASE_FUNCTION_ALLOWED_HOSTS`, url);
    if (deps.budget.left <= 0) return refuse("this run made its last allowed call", url);
    deps.budget.left -= 1;

    const started = performance.now();
    const host = hostOf(url);
    let pinned: { address: string; family: 4 | 6 };
    try {
      pinned = isIP(host) === 0 ? await resolve(host) : { address: host, family: isIP(host) === 6 ? 6 : 4 };
    } catch {
      return refuse(`could not resolve ${host}`, url);
    }
    if (unusable(pinned.address)) return refuse(`${host} resolves to an address that cannot be used`, url);

    const timeout = AbortSignal.timeout(deps.limits.fetchMs);
    const signal = AbortSignal.any([deps.signal, timeout]);
    let response: GuestResponse;
    try {
      response = await send({ url, host, address: pinned.address, family: pinned.family, method: hopMethod, headers, body }, signal, deps.limits);
    } catch (err) {
      const error = timeout.aborted ? `the request took longer than ${deps.limits.fetchMs} ms` : err instanceof Error && err.message.startsWith("ctx.fetch: ") ? err.message.slice(11) : "the request failed";
      summaries.push({ method: hopMethod, host, path: url.pathname, status: null, ms: Math.round(performance.now() - started), bytes: 0, error });
      return { error: `ctx.fetch: ${error}`, summaries };
    }
    summaries.push({ method: hopMethod, host, path: url.pathname, status: response.status, ms: Math.round(performance.now() - started), bytes: Buffer.byteLength(response.body, "utf8") });

    const location = response.headers.location;
    if (!REDIRECTS.has(response.status) || location === undefined) return { response, summaries };
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return refuse("a redirect has a Location that is not a URL", url);
    }
    // 303, and 301 or 302 after a POST, go on as a GET without the body, as browsers do.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && hopMethod === "POST")) {
      hopMethod = "GET";
      body = null;
    }
    url = next;
  }
}

/** The default `Resolve`: one lookup, one address. */
export const lookupOnce: Resolve = async (host) => {
  const { address, family } = await dnsLookup(host, { verbatim: true });
  return { address, family: family === 6 ? 6 : 4 };
};

/** The default `Send`: node:http or node:https to the pinned address, with the name for TLS and the Host header. */
export const sendHttp: Send = (target, signal, limits) =>
  new Promise<GuestResponse>((resolve, reject) => {
    // Every lookup this request makes answers with the pinned address, so nothing resolves the name again.
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all === true) (callback as (err: null, addresses: { address: string; family: number }[]) => void)(null, [{ address: target.address, family: target.family }]);
      else callback(null, target.address, target.family);
    };
    const lib = target.url.protocol === "https:" ? https : http;
    const headers = { ...target.headers, ...(target.body !== null ? { "content-type": target.headers["content-type"] ?? "text/plain; charset=utf-8" } : {}) };
    const req = lib.request(
      {
        protocol: target.url.protocol,
        host: target.host,
        port: portOf(target.url),
        path: `${target.url.pathname}${target.url.search}`,
        method: target.method,
        headers,
        lookup,
        signal,
        agent: false,
        ...(target.url.protocol === "https:" && isIP(target.host) === 0 ? { servername: target.host } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > limits.responseBytes) {
            res.destroy();
            reject(new Error(`ctx.fetch: the response is larger than ${limits.responseBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const out: Record<string, string> = {};
          for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) out[name] = Array.isArray(value) ? value.join(", ") : value;
          resolve({ status: res.statusCode ?? 0, headers: out, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (target.body !== null) req.write(target.body);
    req.end();
  });

/** The host as the URL writes it, lower case, without IPv6 brackets. */
export function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
}

function portOf(url: URL): number {
  return url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
}

/** An address that no request may use: unspecified, broadcast or multicast. Loopback and private addresses are allowed when listed. */
function unusable(address: string): boolean {
  if (isIP(address) === 4) {
    const [a] = address.split(".").map(Number);
    return address === "0.0.0.0" || address === "255.255.255.255" || (a !== undefined && a >= 224 && a <= 239);
  }
  const v6 = address.toLowerCase();
  return v6 === "::" || v6 === "::0" || v6.startsWith("ff");
}
