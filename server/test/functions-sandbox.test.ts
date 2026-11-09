import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostFetch, isAllowed, parseAllowedHosts, type Resolve, type Send } from "../src/functions/fetch.js";
import { RUN_LIMITS } from "../src/functions/limits.js";
import { activeWorkers, runFunction, scrubber, type RunReport, type RunRequest, type RunSettings } from "../src/functions/runner.js";
import { json, startFakeApi, type FakeApi } from "./fake-api.js";

const SECRET = "s3cr3t-api-key-0123456789";
const BASE: Omit<RunRequest, "source"> = { preference: { key: "genres", type: "list" }, options: null, now: 1_762_400_000_000 };
const NONE: RunSettings = { allowed: [], env: {} };

const run = (source: string, settings: RunSettings = NONE, extra: Partial<RunRequest> = {}): Promise<RunReport> => runFunction({ ...BASE, ...extra, source }, settings);
const failure = (r: RunReport) => (r.outcome.ok ? "ok" : r.outcome.code);

/** Each run ends with its worker gone. */
afterEach(() => {
  expect(activeWorkers()).toBe(0);
});

describe("the sandbox", () => {
  it("runs async function run(ctx) and returns its JSON result, with ctx.now, ctx.preference and ctx.options", async () => {
    const r = await run("async function run(ctx) { return [ctx.now, ctx.preference.key, ctx.preference.type, ctx.options] }", NONE, { options: [{ value: "a" }] });
    expect(r.outcome).toEqual({ ok: true, value: [BASE.now, "genres", "list", [{ value: "a" }]] });
    expect(r.wallMs).toBeLessThan(RUN_LIMITS.wallMs);
  });

  it("stops an endless loop at the CPU limit, well within the deadline", async () => {
    const r = await run("async function run() { for (;;) {} }");
    expect(failure(r)).toBe("cpu_limit");
    expect(r.cpuMs).toBeGreaterThanOrEqual(RUN_LIMITS.cpuMs);
    expect(r.wallMs).toBeLessThan(3_000);
  });

  it("stops a loop that a catch block would restart, and an endless chain of promise jobs", async () => {
    expect(failure(await run("async function run() { for (;;) { try { for (;;) {} } catch (e) {} } }"))).toBe("cpu_limit");
    expect(failure(await run("async function run() { const f = async () => { await null; return f() }; return f() }"))).toBe("cpu_limit");
  });

  it("stops a memory bomb at the memory limit", async () => {
    const r = await run("async function run() { const a = []; for (;;) a.push(new Uint8Array(1 << 20)) }");
    expect(r.outcome).toEqual({ ok: false, code: "memory_limit", message: "InternalError: out of memory" });
    expect(r.wallMs).toBeLessThan(RUN_LIMITS.wallMs);
    // Many small objects: the CPU limit or the memory limit, whichever comes first.
    expect(["cpu_limit", "memory_limit"]).toContain(failure(await run("async function run() { const a = []; for (;;) a.push({ x: a.length }) }")));
  });

  it("stops a regular expression that backtracks without end", async () => {
    expect(failure(await run("async function run() { return /^(a+)+$/.test('a'.repeat(40) + 'b') }"))).toBe("cpu_limit");
  });

  it("stops deep recursion with a stack overflow, not a crash", async () => {
    const r = await run("async function run() { const f = (n) => f(n + 1) + 1; return f(0) }");
    expect(failure(r)).toBe("memory_limit");
  });

  it("has no process, require, global fetch, timers, std or os", async () => {
    const r = await run(
      "async function run() { return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof std, typeof os, typeof scriptArgs, typeof __pb_fetch, typeof module, typeof Deno, typeof Bun] }",
    );
    expect(r.outcome).toEqual({ ok: true, value: Array(11).fill("undefined") });
    expect(failure(await run("async function run() { return require('fs').readFileSync('/etc/passwd', 'utf8') }"))).toBe("threw");
    expect(failure(await run("async function run() { return process.env }"))).toBe("threw");
    expect(failure(await run("async function run() { return (await fetch('http://127.0.0.1:1/')).status }"))).toBe("threw");
  });

  it("refuses import: a static import is a syntax error, and import() rejects", async () => {
    expect(failure(await run("import fs from 'fs'; async function run() { return 1 }"))).toBe("syntax_error");
    const dynamic = await run("async function run() { const m = await import('fs'); return typeof m }");
    expect(failure(dynamic)).toBe("threw");
    expect(failure(await run("async function run() { const m = await import('data:text/javascript,export default 1'); return m.default }"))).toBe("threw");
  });

  it("reports a throw, a syntax error, a source with no run, and a promise that nothing settles", async () => {
    const thrown = await run("async function run() { throw new Error('boom') }");
    expect(thrown.outcome).toEqual({ ok: false, code: "threw", message: "Error: boom" });
    expect(failure(await run("async function run( {"))).toBe("syntax_error");
    expect(failure(await run("const x = 1"))).toBe("no_run");
    expect(failure(await run("var run = 3"))).toBe("no_run");
    expect(failure(await run("async function run() { await new Promise(() => {}) }"))).toBe("never_settled");
  });

  it("refuses a result that is no JSON value, and a huge one, without copying it out", async () => {
    expect(failure(await run("async function run() { return undefined }"))).toBe("threw");
    expect(failure(await run("async function run() { return () => 1 }"))).toBe("threw");
    const huge = await run("async function run() { return 'x'.repeat(10 * 1024 * 1024) }");
    expect(failure(huge)).toBe("result_too_large");
    expect(failure(await run("async function run() { return new Array(20000).fill('abcdef') }"))).toBe("result_too_large");
    // A result of exactly the cap passes: 65536 bytes of JSON.
    const fits = await run(`async function run() { return "${"y".repeat(RUN_LIMITS.resultBytes - 2)}" }`);
    expect(fits.outcome.ok).toBe(true);
  });

  it("gives ctx.env only the allowed names, scrubs their values from console lines and errors, and refuses a result that holds one", async () => {
    const settings: RunSettings = { allowed: [], env: { SEERR_KEY: SECRET } };
    const r = await run("async function run(ctx) { console.log('key', ctx.env.SEERR_KEY, {k: ctx.env.SEERR_KEY}); return [Object.keys(ctx.env), typeof ctx.env.HOME, typeof ctx.env.PATH] }", settings);
    expect(r.outcome).toEqual({ ok: true, value: [["SEERR_KEY"], "undefined", "undefined"] });
    expect(r.logs).toEqual(['key [env:SEERR_KEY] {"k":"[env:SEERR_KEY]"}']);
    const thrown = await run("async function run(ctx) { throw new Error('bad ' + ctx.env.SEERR_KEY) }", settings);
    expect(thrown.outcome).toEqual({ ok: false, code: "threw", message: "Error: bad [env:SEERR_KEY]" });
    const leaked = await run("async function run(ctx) { return ['x' + ctx.env.SEERR_KEY] }", settings);
    expect(leaked.outcome).toEqual({ ok: false, code: "secret_in_result", message: "the result holds the value of an environment variable" });
    expect(JSON.stringify([r, thrown, leaked])).not.toContain(SECRET);
  });

  it("keeps at most the log line cap", async () => {
    const r = await run("async function run() { for (let i = 0; i < 1000; i++) console.log('line ' + i, 'z'.repeat(2000)); return 1 }");
    expect(r.outcome.ok).toBe(true);
    expect(r.logs).toHaveLength(RUN_LIMITS.logLines);
    expect(r.logs.every((l) => l.length <= RUN_LIMITS.logLineChars)).toBe(true);
  });
});

describe("ctx.fetch", () => {
  let api: FakeApi;
  beforeEach(async () => {
    api = await startFakeApi();
  });
  afterEach(async () => {
    await api.close();
  });
  const listed = (): RunSettings => ({ allowed: parseAllowedHosts(api.host), env: { SEERR_KEY: SECRET } });

  it("fetches a listed host, with headers and a POST body, and returns ok, status, headers, text() and json()", async () => {
    api.routes.set("/genres", (req, res) => {
      res.writeHead(200, { "content-type": "application/json", "x-echo": req.headers["x-api-key"] === SECRET ? "key" : "none" }).end(JSON.stringify([{ name: "Drama" }, { name: "Comedy" }]));
    });
    api.routes.set("/echo", (req, res) => res.writeHead(201, { "content-type": "text/plain" }).end(`${req.method} ${req.body}`));
    const source = `async function run(ctx) {
      const r = await ctx.fetch("${api.url}/genres?page=1", { headers: { "X-Api-Key": ctx.env.SEERR_KEY } });
      const genres = (await r.json()).map((g) => g.name);
      const p = await ctx.fetch("${api.url}/echo", { method: "POST", body: "hello" });
      return [r.ok, r.status, r.headers["x-echo"], genres, p.status, await p.text()];
    }`;
    const r = await run(source, listed());
    expect(r.outcome).toEqual({ ok: true, value: [true, 200, "key", ["Drama", "Comedy"], 201, "POST hello"] });
    expect(r.fetches.map((f) => [f.method, f.host, f.path, f.status])).toEqual([
      ["GET", "127.0.0.1", "/genres", 200],
      ["POST", "127.0.0.1", "/echo", 201],
    ]);
    // The summary never holds the query or a header.
    expect(JSON.stringify(r.fetches)).not.toContain("page=1");
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("allows no network at all with an empty list", async () => {
    api.routes.set("/x", json([1]));
    const r = await run(`async function run(ctx) { return (await ctx.fetch("${api.url}/x")).status }`, NONE);
    expect(failure(r)).toBe("fetch_refused");
    expect(api.received).toHaveLength(0);
  });

  it("refuses a host that is not listed, even when it resolves to a listed address, and a loopback address that is not listed", async () => {
    api.routes.set("/x", json([1]));
    for (const url of [`http://localhost:${api.port}/x`, `http://127.0.0.2:${api.port}/x`, `http://[::1]:${api.port}/x`, `http://127.0.0.1:${api.port + 1}/x`, "http://127.0.0.1/x", "http://example.com/x"]) {
      const r = await run(`async function run(ctx) { return (await ctx.fetch(${JSON.stringify(url)})).status }`, listed());
      expect([url, failure(r)]).toEqual([url, "fetch_refused"]);
    }
    expect(api.received).toHaveLength(0);
    // A function may catch the refusal and go on.
    const caught = await run(`async function run(ctx) { try { await ctx.fetch("http://localhost:${api.port}/x") } catch (e) { return String(e.message) } }`, listed());
    expect(caught.outcome).toEqual({ ok: true, value: `ctx.fetch: localhost:${api.port} is not in PREFBASE_FUNCTION_ALLOWED_HOSTS` });
  });

  it("follows a redirect to a listed host, and refuses one to a host that is not listed", async () => {
    api.routes.set("/to-listed", (_req, res) => res.writeHead(302, { location: "/final" }).end());
    api.routes.set("/final", json(["ok"]));
    api.routes.set("/to-other", (_req, res) => res.writeHead(301, { location: `http://localhost:${api.port}/final` }).end());
    const ok = await run(`async function run(ctx) { return (await ctx.fetch("${api.url}/to-listed")).json() }`, listed());
    expect(ok.outcome).toEqual({ ok: true, value: ["ok"] });
    expect(ok.fetches.map((f) => f.path)).toEqual(["/to-listed", "/final"]);
    const refused = await run(`async function run(ctx) { return (await ctx.fetch("${api.url}/to-other")).json() }`, listed());
    expect(failure(refused)).toBe("fetch_refused");
    expect(api.received.map((r) => r.path)).toEqual(["/to-listed", "/final", "/to-other"]);
  });

  it("allows at most 5 calls per run, and counts each redirect hop", async () => {
    api.routes.set("/n", json([1]));
    const r = await run(`async function run(ctx) { let n = 0; for (let i = 0; i < 6; i++) { try { await ctx.fetch("${api.url}/n"); n++ } catch (e) { return [n, e.message] } } return [n] }`, listed());
    expect(r.outcome).toEqual({ ok: true, value: [5, "ctx.fetch: this run made its last allowed call"] });
    expect(api.received).toHaveLength(RUN_LIMITS.fetchCalls);
  });

  it("refuses a response larger than 1 MB, a request body larger than 64 KB, other methods and the reserved headers", async () => {
    api.routes.set("/big", (_req, res) => res.writeHead(200).end("a".repeat(RUN_LIMITS.responseBytes + 1)));
    api.routes.set("/x", json([1]));
    const attempt = (call: string) => run(`async function run(ctx) { try { await ${call}; return "sent" } catch (e) { return e.message } }`, listed());
    const big = await attempt(`ctx.fetch("${api.url}/big")`);
    expect(big.outcome).toEqual({ ok: true, value: `ctx.fetch: the response is larger than ${RUN_LIMITS.responseBytes} bytes` });
    expect((await attempt(`ctx.fetch("${api.url}/x", { method: "POST", body: "b".repeat(${RUN_LIMITS.requestBytes + 1}) })`)).outcome).toEqual({
      ok: true,
      value: `ctx.fetch: the body is larger than ${RUN_LIMITS.requestBytes} bytes`,
    });
    expect((await attempt(`ctx.fetch("${api.url}/x", { method: "DELETE" })`)).outcome).toEqual({ ok: true, value: "ctx.fetch: the method must be GET or POST" });
    for (const header of ["Host", "Connection", "Content-Length", "Transfer-Encoding"]) {
      expect((await attempt(`ctx.fetch("${api.url}/x", { headers: { "${header}": "x" } })`)).outcome).toEqual({ ok: true, value: `ctx.fetch: the header ${header} cannot be set` });
    }
    expect((await attempt(`ctx.fetch("file:///etc/passwd")`)).outcome).toEqual({ ok: true, value: "ctx.fetch: the URL must be http or https" });
    expect(api.received.map((r) => r.path)).toEqual(["/big"]);
  });

  it("ends a call at its time limit and the whole run at the deadline, and terminates the worker", async () => {
    api.routes.set("/slow", (_req, res) => {
      setTimeout(() => res.writeHead(200).end("late"), 2_000);
    });
    const slowCall = await run(`async function run(ctx) { try { await ctx.fetch("${api.url}/slow") } catch (e) { return e.message } }`, { ...listed(), limits: { fetchMs: 200 } });
    expect(slowCall.outcome).toEqual({ ok: true, value: "ctx.fetch: the request took longer than 200 ms" });
    const deadline = await run(`async function run(ctx) { await ctx.fetch("${api.url}/slow"); return 1 }`, { ...listed(), limits: { wallMs: 500 } });
    expect(failure(deadline)).toBe("timeout");
    expect(deadline.wallMs).toBeLessThan(1_500);
  });

  it("counts the guest's CPU time only: a 2 s wait for ctx.fetch is free, and a long computation stops at the limit", async () => {
    api.routes.set("/slow", (_req, res) => {
      setTimeout(() => res.writeHead(200).end("late"), 2_000);
    });
    const waited = await run(`async function run(ctx) { return (await ctx.fetch("${api.url}/slow")).text() }`, listed());
    expect(waited.outcome).toEqual({ ok: true, value: "late" });
    expect(waited.wallMs).toBeGreaterThanOrEqual(2_000);
    expect(waited.cpuMs).toBeLessThan(RUN_LIMITS.cpuMs);
    // Bounded by work, not by a clock: it needs more than 2 s of CPU time (measured), so a busy host cannot let it end.
    const spin = await run("async function run() { let n = 0; for (let i = 0; i < 1e9; i++) n += i % 7; return n }");
    expect(failure(spin)).toBe("cpu_limit");
    expect(spin.cpuMs).toBeGreaterThanOrEqual(RUN_LIMITS.cpuMs);
    expect(spin.wallMs).toBeLessThan(3_000);
  });

  it("parses a 1 MB JSON answer inside the CPU limit", async () => {
    const items = Array.from({ length: 11_000 }, (_, i) => ({ id: i, name: `genre number ${i}`, tag: "x".repeat(40) }));
    api.routes.set("/large", json(items));
    const r = await run(`async function run(ctx) { const list = await (await ctx.fetch("${api.url}/large")).json(); return list.length }`, listed());
    expect(r.fetches[0]?.bytes).toBeGreaterThan(900_000);
    expect(r.fetches[0]?.bytes).toBeLessThanOrEqual(RUN_LIMITS.responseBytes);
    // Measured 2026-11-07 on a development machine, as CPU time: 38 to 47 ms, and up to 76 ms while the whole workspace
    // ran its tests. The limit is 250 ms (the upstream design notes, "Why 250 ms").
    expect(r.outcome).toEqual({ ok: true, value: 11_000 });
  });
});

describe("hostFetch", () => {
  const limits = { fetchCalls: 5, fetchMs: 1_000, responseBytes: 1024, requestBytes: 1024 };
  const request = (url: string) => ({ url, method: "GET", headers: {}, body: null });

  it("resolves a name once and connects to that address, so a changed DNS answer cannot move the request (DNS rebinding)", async () => {
    const answers = ["203.0.113.7", "127.0.0.1"];
    let lookups = 0;
    const resolve: Resolve = (host) => {
      lookups += 1;
      expect(host).toBe("api.example.test");
      return Promise.resolve({ address: answers[lookups - 1] ?? "127.0.0.1", family: 4 });
    };
    const targets: string[] = [];
    const send: Send = (target) => {
      targets.push(`${target.host} -> ${target.address}`);
      return Promise.resolve({ status: 200, headers: {}, body: "[]" });
    };
    const out = await hostFetch(request("https://api.example.test/genres"), { allowed: parseAllowedHosts("api.example.test"), limits, budget: { left: 5 }, signal: new AbortController().signal, resolve, send });
    expect(out.response?.status).toBe(200);
    expect(lookups).toBe(1);
    expect(targets).toEqual(["api.example.test -> 203.0.113.7"]);
  });

  it("sends the request to the pinned address with the name in the Host header, with no lookup of its own", async () => {
    const api = await startFakeApi();
    try {
      api.routes.set("/pinned", (req, res) => res.writeHead(200).end(String(req.headers.host)));
      // pinned.invalid does not resolve: the request reaches the fake API only through the pinned address.
      const resolve: Resolve = () => Promise.resolve({ address: "127.0.0.1", family: 4 });
      const out = await hostFetch(request(`http://pinned.invalid:${api.port}/pinned`), {
        allowed: parseAllowedHosts(`pinned.invalid:${api.port}`),
        limits,
        budget: { left: 5 },
        signal: new AbortController().signal,
        resolve,
      });
      expect(out.response).toMatchObject({ status: 200, body: `pinned.invalid:${api.port}` });
    } finally {
      await api.close();
    }
  });

  it("refuses an address that cannot be used, and a URL with credentials", async () => {
    const send: Send = () => Promise.reject(new Error("must not send"));
    const deps = { allowed: parseAllowedHosts("zero.test,user.test"), limits, budget: { left: 5 }, signal: new AbortController().signal, send };
    expect((await hostFetch(request("http://zero.test/"), { ...deps, resolve: () => Promise.resolve({ address: "0.0.0.0", family: 4 }) })).error).toBe(
      "ctx.fetch: zero.test resolves to an address that cannot be used",
    );
    expect((await hostFetch(request("http://u:p@user.test/"), { ...deps, resolve: () => Promise.resolve({ address: "203.0.113.1", family: 4 }) })).error).toBe(
      "ctx.fetch: the URL must not hold a user name or password",
    );
  });

  it("parses the allowlist and matches a bare host on the default port only", () => {
    const list = parseAllowedHosts(" API.example.com , 127.0.0.1:5055, [::1]:8080 ,seerr.lan");
    expect(list).toEqual([
      { host: "api.example.com", port: null },
      { host: "127.0.0.1", port: 5055 },
      { host: "::1", port: 8080 },
      { host: "seerr.lan", port: null },
    ]);
    expect(isAllowed(list, new URL("https://api.example.com/x"))).toBe(true);
    expect(isAllowed(list, new URL("http://api.example.com/x"))).toBe(true);
    expect(isAllowed(list, new URL("https://api.example.com:8443/x"))).toBe(false);
    expect(isAllowed(list, new URL("http://127.0.0.1:5055/"))).toBe(true);
    expect(isAllowed(list, new URL("http://127.0.0.1/"))).toBe(false);
    expect(isAllowed(list, new URL("http://[::1]:8080/"))).toBe(true);
    expect(isAllowed(list, new URL("http://seerr.lan.evil.test/"))).toBe(false);
    expect(parseAllowedHosts("")).toEqual([]);
    for (const bad of ["http://x", "a b", "x:0", "x:70000", "[::1", "-bad-.com"]) expect(() => parseAllowedHosts(bad)).toThrow(/host or host:port/);
  });

  it("scrubs every env value from a text, the longest first", () => {
    const scrub = scrubber({ A: "abc", LONG: "abcdef", EMPTY: "" });
    expect(scrub("x abcdef y abc")).toBe("x [env:LONG] y [env:A]");
  });
});
