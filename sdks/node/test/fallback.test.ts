import { describe, expect, it } from "vitest";
import { createPrefbase, PrefbaseUnavailableError } from "../src/index.js";
import { shippedFrom } from "./fake-server.js";
import { collectLogger, useClock, useWorld, type Settings } from "./helpers.js";

const world = useWorld();

describe("a read never fails while a fallback exists", () => {
  it("answers from memory, marked stale, when the server is gone and the entry has expired", async () => {
    const clock = useClock();
    const server = await world.server();
    const { logger, lines } = collectLogger();
    const segment = world.client(server, { ttlMs: 1000, logger }).user("u1").segment<Settings>("settings");

    await segment.set({ fontSize: 22 });
    await server.stop();
    clock.advance(1001);

    const state = await segment.get();
    expect(state.values.fontSize).toBe(22);
    expect(state.sources.fontSize).toBe("user");
    expect(state.stale).toBe(true);

    // One warning for the outage, not one per read.
    await segment.get();
    await segment.get();
    expect(lines.filter((l) => l.includes("cannot read segment"))).toHaveLength(1);
  });

  it("is fresh again when the server comes back, and warns again on the next outage", async () => {
    const clock = useClock();
    const server = await world.server();
    const { logger, lines } = collectLogger();
    const segment = world.client(server, { ttlMs: 1000, logger }).user("u1").segment("settings");

    await segment.get();
    await server.stop();
    clock.advance(1001);
    expect((await segment.get()).stale).toBe(true);

    await server.restart();
    expect((await segment.get()).stale).toBe(false);

    await server.stop();
    clock.advance(1001);
    expect((await segment.get()).stale).toBe(true);
    expect(lines.filter((l) => l.includes("cannot read segment"))).toHaveLength(2);
  });

  it("keeps the entry's old ETag across a failure, so the first answer after it can be a 304", async () => {
    const clock = useClock();
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 1000 }).user("u1").segment("settings");

    await segment.get();
    const etag = server.requests[0]?.etag;
    server.always({ kind: "status", status: 503 });
    clock.advance(1001);
    expect((await segment.get()).stale).toBe(true);
    server.always(null);
    clock.advance(1001);
    expect((await segment.get()).stale).toBe(false);
    expect(server.requests.at(-1)?.headers["if-none-match"]).toBe(etag);
    expect(server.requests.at(-1)?.status).toBe(304);
  });

  it("answers from the copy on disk, marked stale, after a restart with the server down", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    await world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").set({ theme: "dark" });
    await server.stop();

    // A new client: nothing in memory, as after a restart.
    const state = await world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").get();
    expect(state.values.theme).toBe("dark");
    expect(state.sources.theme).toBe("user");
    expect(state.revision).toBe(1);
    expect(state.stale).toBe(true);
  });

  it("prefers the copy in memory to the copy on disk", async () => {
    const clock = useClock();
    const server = await world.server();
    const cacheDir = await world.dir();
    const segment = world.client(server, { cacheDir, ttlMs: 1000 }).user("u1").segment<Settings>("settings");
    await segment.set({ theme: "dark" });
    // Another process wrote to disk later; this client's memory is still its own.
    await world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").set({ theme: "light", fontSize: 30 });
    await server.stop();
    clock.advance(1001);
    const state = await segment.get();
    expect(state.values.theme).toBe("dark");
    expect(state.stale).toBe(true);
  });

  it("answers with the defaults of prefbase.json on a cold start with no copy", async () => {
    const server = await world.server();
    const definition = shippedFrom(server);
    await server.stop();
    const state = await world.client(server, { definition }).user("u1").segment<Settings>("settings").get();
    expect(state.values).toEqual({
      theme: "light",
      fontSize: 14,
      notifications: true,
      timezone: null,
      ratio: 1.5,
      tags: [],
      children: [],
      limits: {},
    });
    expect(Object.values(state.sources).every((s) => s === "default")).toBe(true);
    expect(state.revision).toBe(0);
    expect(state.stale).toBe(true);
  });

  it("falls back in order: memory, then disk, then prefbase.json, then PrefbaseUnavailableError", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    const definition = shippedFrom(server);
    await world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").set({ fontSize: 30 });
    await server.stop();

    const withDisk = await world.client(server, { cacheDir, definition }).user("u1").segment<Settings>("settings").get();
    expect(withDisk.values.fontSize).toBe(30);

    const otherUser = await world.client(server, { cacheDir, definition }).user("u2").segment<Settings>("settings").get();
    expect(otherUser.values.fontSize).toBe(14);

    const nothing = world.client(server, { cacheDir }).user("u2").segment<Settings>("settings").get();
    await expect(nothing).rejects.toBeInstanceOf(PrefbaseUnavailableError);
    await expect(nothing).rejects.toMatchObject({ name: "PrefbaseUnavailableError" });
  });

  it("rejects with a segment that prefbase.json does not list, even with prefbase.json", async () => {
    const server = await world.server();
    const definition = shippedFrom(server);
    await server.stop();
    await expect(world.client(server, { definition }).segment("unlisted").get()).rejects.toBeInstanceOf(PrefbaseUnavailableError);
  });

  it("falls back on a status the server should not send, with the code in the warning", async () => {
    const server = await world.server();
    const { logger, lines } = collectLogger();
    const definition = shippedFrom(server);
    server.always({ kind: "status", status: 401, body: { error: "missing or invalid token", code: "unauthorized", hint: "x" } });
    const state = await world.client(server, { definition, logger }).user("u1").segment<Settings>("settings").get();
    expect(state.stale).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("401 unauthorized");
    // A 401 is not retried: the token will not get better in 100 ms.
    expect(server.requests).toHaveLength(1);
  });

  it("falls back on a 200 whose body is not a segment", async () => {
    const server = await world.server();
    server.always({ kind: "status", status: 200, body: { hello: "world" } });
    await expect(world.client(server).user("u1").segment("settings").get()).rejects.toMatchObject({
      name: "PrefbaseUnavailableError",
    });
  });

  it("reports why when nothing is left to fall back on", async () => {
    const server = await world.server();
    server.always({ kind: "status", status: 404, body: { error: "no such segment", code: "segment_not_found", hint: "x" } });
    const error = await world.client(server).user("u1").segment("settings").get().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrefbaseUnavailableError);
    expect((error as PrefbaseUnavailableError).reason).toContain("404 segment_not_found");
  });
});

describe("retries and timeouts", () => {
  it("retries a GET once on 502, 503 and 504", async () => {
    for (const status of [502, 503, 504]) {
      const server = await world.server();
      server.script({ kind: "status", status });
      const state = await world.client(server).user("u1").segment("settings").get();
      expect(state.stale).toBe(false);
      expect(server.requests.map((r) => r.status)).toEqual([status, 200]);
    }
  });

  it("retries a GET once on a dropped connection", async () => {
    const server = await world.server();
    server.script({ kind: "drop" });
    const state = await world.client(server).user("u1").segment("settings").get();
    expect(state.stale).toBe(false);
    expect(server.requests).toHaveLength(2);
  });

  it("retries only once", async () => {
    const server = await world.server();
    const definition = shippedFrom(server);
    server.always({ kind: "status", status: 503 });
    const state = await world.client(server, { definition }).user("u1").segment("settings").get();
    expect(state.stale).toBe(true);
    expect(server.requests).toHaveLength(2);
  });

  it("does not retry a 500", async () => {
    const server = await world.server();
    const definition = shippedFrom(server);
    server.always({ kind: "status", status: 500, body: { error: "internal error", code: "internal" } });
    const state = await world.client(server, { definition }).user("u1").segment("settings").get();
    expect(state.stale).toBe(true);
    expect(server.requests).toHaveLength(1);
  });

  it("gives up on a server that does not answer, after timeoutMs, and falls back", async () => {
    const server = await world.server();
    const definition = shippedFrom(server);
    server.always({ kind: "hang" });
    const started = Date.now();
    const state = await world.client(server, { definition, timeoutMs: 100 }).user("u1").segment<Settings>("settings").get();
    expect(state.stale).toBe(true);
    expect(state.values.fontSize).toBe(14);
    // Two attempts of 100 ms and the short wait between them.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(server.requests).toHaveLength(2);
  });

  it("names the timeout when there is nothing to fall back on", async () => {
    const server = await world.server();
    server.always({ kind: "hang" });
    const error = await world.client(server, { timeoutMs: 80 }).user("u1").segment("settings").get().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrefbaseUnavailableError);
    expect((error as PrefbaseUnavailableError).reason).toContain("timed out after 80 ms");
  });

  it("times out a server that stalls while it sends the body", async () => {
    // A server that sends the headers, then nothing.
    const { createServer } = await import("node:http");
    const stalled = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"values":');
    });
    await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
    try {
      const address = stalled.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const client = createPrefbase({ url: `http://127.0.0.1:${port}`, token: "pbp_x", project: "demo", timeoutMs: 100 });
      await expect(client.user("u1").segment("settings").get()).rejects.toBeInstanceOf(PrefbaseUnavailableError);
    } finally {
      stalled.closeAllConnections();
      stalled.close();
    }
  });
});
