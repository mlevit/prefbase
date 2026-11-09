import { describe, expect, it } from "vitest";
import { createPrefbase, PrefbaseError, PrefbaseUnavailableError } from "../src/index.js";
import { collectLogger, useWorld, type Settings } from "./helpers.js";

const world = useWorld();

describe("a write the server refuses", () => {
  it("throws PrefbaseError with status, code, key, expected and hint for a value that does not fit", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");

    const error = await segment.set({ fontSize: 2.5 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrefbaseError);
    expect(error).toMatchObject({
      name: "PrefbaseError",
      status: 422,
      code: "invalid_type",
      key: "fontSize",
      expected: "int, from 8 to 40",
    });
    expect((error as PrefbaseError).hint).toContain("send");
    expect((error as PrefbaseError).message).toContain("fontSize");
  });

  it("names the code for each kind of refusal", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    await expect(segment.set({ theme: "neon" })).rejects.toMatchObject({ status: 422, code: "not_in_enum", key: "theme" });
    await expect(segment.set({ fontSize: 99 })).rejects.toMatchObject({ status: 422, code: "out_of_range" });
    await expect(segment.set({ tags: ["a", "b", "c", "d", "e", "f"] })).rejects.toMatchObject({ code: "too_many_items" });
    await expect(segment.set({ children: [{ age: 3 }] as never })).rejects.toMatchObject({ code: "missing_field" });
    await expect(segment.set({ nope: 1 } as never)).rejects.toMatchObject({ code: "unknown_preference", key: "nope" });
    await expect(segment.unset()).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  });

  it("leaves the cache and the values as they were", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    await segment.set({ fontSize: 20 });
    await expect(segment.set({ fontSize: 2.5 })).rejects.toBeInstanceOf(PrefbaseError);
    const state = await segment.get();
    expect(state.values.fontSize).toBe(20);
    expect(state.revision).toBe(1);
  });

  it("throws PrefbaseError 401 for a wrong token and 403 for a read-only token", async () => {
    const server = await world.server({ readOnly: true });
    const wrong = world.client(server, { token: "pbp_wrong" }).user("u1").segment<Settings>("settings");
    await expect(wrong.set({ fontSize: 20 })).rejects.toMatchObject({ name: "PrefbaseError", status: 401, code: "unauthorized" });
    const readOnly = world.client(server).user("u1").segment<Settings>("settings");
    await expect(readOnly.set({ fontSize: 20 })).rejects.toMatchObject({ status: 403, code: "token_read_only" });
  });

  it("throws PrefbaseError for a status without the error body, with a code from the status", async () => {
    const server = await world.server();
    server.script({ kind: "status", status: 418 });
    const error = await world.client(server).user("u1").segment<Settings>("settings").set({ fontSize: 20 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "PrefbaseError", status: 418, code: "http_418", hint: "" });
  });

  it("sends If-Match with the revision, and throws 412 when the segment moved on", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    const first = await segment.set({ fontSize: 20 });
    expect(first.revision).toBe(1);

    const ok = await segment.set({ fontSize: 21 }, { ifRevision: 1 });
    expect(ok.revision).toBe(2);
    expect(server.requests.at(-1)?.headers["if-match"]).toBe('"1"');

    // Another client writes in between.
    await world.client(server).user("u1").segment<Settings>("settings").set({ fontSize: 30 });
    await expect(segment.set({ fontSize: 22 }, { ifRevision: 2 })).rejects.toMatchObject({ status: 412, code: "revision_mismatch" });
  });

  it("reads the segment again after a 412 even inside the TTL, so the caller can retry with the new revision", async () => {
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 60_000 }).user("u1").segment<Settings>("settings");
    await segment.set({ fontSize: 20 });
    // An equal write from elsewhere moves the revision and leaves the values. The ETag covers the revision.
    await world.client(server).user("u1").segment<Settings>("settings").set({ fontSize: 20 });
    await expect(segment.set({ fontSize: 21 }, { ifRevision: 1 })).rejects.toMatchObject({ status: 412 });

    // The copy in memory is young, but the 412 expired it: this read asks the server, with the stored ETag.
    const state = await segment.get();
    const read = server.requests.at(-1);
    expect(read?.method).toBe("GET");
    expect(read?.headers["if-none-match"]).toBe(server.requests[0]?.etag);
    expect(read?.status).toBe(200);
    expect(state.revision).toBe(2);

    const retry = await segment.set({ fontSize: 21 }, { ifRevision: state.revision });
    expect(retry.values.fontSize).toBe(21);
    expect(retry.revision).toBe(3);
  });

  it("sets and unsets in one request with update, and guards it with ifRevision", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    await segment.set({ theme: "dark", fontSize: 20 });
    const state = await segment.update({ set: { theme: "light" }, unset: ["fontSize"] }, { ifRevision: 1 });
    expect(state.values).toMatchObject({ theme: "light", fontSize: 14 });
    expect(state.revision).toBe(2);
    expect(JSON.parse(server.requests.at(-1)?.body ?? "")).toEqual({ set: { theme: "light" }, unset: ["fontSize"] });
    expect(server.requests.at(-1)?.headers["if-match"]).toBe('"1"');
    await expect(segment.update({ set: { theme: "dark" }, unset: ["theme"] })).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  });
});

describe("a write the SDK cannot deliver", () => {
  it("throws PrefbaseUnavailableError when the server is down, and queues nothing", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    const segment = world.client(server, { cacheDir }).user("u1").segment<Settings>("settings");
    await segment.get();
    await server.stop();

    const error = await segment.set({ fontSize: 22 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrefbaseUnavailableError);
    expect(error).not.toBeInstanceOf(PrefbaseError);
    expect((error as PrefbaseUnavailableError).reason).not.toBe("");

    // Nothing was kept: the cache and the copy on disk show the old value, and the server never gets the write later.
    expect((await segment.get()).values.fontSize).toBe(14);
    await server.restart();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
    expect((await world.client(server).user("u1").segment<Settings>("settings").get()).values.fontSize).toBe(14);
  });

  it("is not retried on a network error: one request only", async () => {
    const server = await world.server();
    server.always({ kind: "drop" });
    await expect(world.client(server).user("u1").segment<Settings>("settings").set({ fontSize: 22 })).rejects.toBeInstanceOf(
      PrefbaseUnavailableError,
    );
    expect(server.requests).toHaveLength(1);
  });

  it("throws PrefbaseUnavailableError after timeoutMs, once", async () => {
    const server = await world.server();
    server.always({ kind: "hang" });
    const error = await world
      .client(server, { timeoutMs: 100 })
      .user("u1")
      .segment<Settings>("settings")
      .set({ fontSize: 22 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrefbaseUnavailableError);
    expect((error as PrefbaseUnavailableError).reason).toContain("timed out after 100 ms");
    expect(server.requests).toHaveLength(1);
  });

  it("throws PrefbaseUnavailableError with the status for a 5xx, once", async () => {
    for (const status of [500, 502, 503]) {
      const server = await world.server();
      server.always({ kind: "status", status, body: { error: "internal error", code: "internal" } });
      const error = await world.client(server).user("u1").segment<Settings>("settings").set({ fontSize: 22 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PrefbaseUnavailableError);
      expect((error as PrefbaseUnavailableError).status).toBe(status);
      expect(server.requests).toHaveLength(1);
    }
  });

  it("throws PrefbaseUnavailableError for a 200 whose body is not a segment", async () => {
    const server = await world.server();
    server.always({ kind: "status", status: 200, body: { ok: true } });
    await expect(world.client(server).user("u1").segment<Settings>("settings").set({ fontSize: 22 })).rejects.toBeInstanceOf(
      PrefbaseUnavailableError,
    );
  });

  it("makes definitions and explain throw too, as they are not reads that fall back", async () => {
    const server = await world.server();
    await server.stop();
    const client = world.client(server);
    await expect(client.definitions()).rejects.toBeInstanceOf(PrefbaseUnavailableError);
    await expect(client.user("u1").segment("settings").explain("theme")).rejects.toBeInstanceOf(PrefbaseUnavailableError);
  });
});

describe("the options", () => {
  const base = { url: "http://127.0.0.1:1", token: "pbp_x", project: "demo" };

  it("refuses a bad option at creation, without repeating the url", () => {
    expect(() => createPrefbase({ ...base, url: "not a url" })).toThrow(TypeError);
    expect(() => createPrefbase({ ...base, url: "ftp://host" })).toThrow(/http or https/);
    expect(() => createPrefbase({ ...base, url: "http://user:hunter2@" })).toThrow(/http or https/);
    try {
      createPrefbase({ ...base, url: "ftp://user:hunter2@host" });
    } catch (error) {
      expect((error as Error).message).not.toContain("hunter2");
    }
    expect(() => createPrefbase({ ...base, token: "" })).toThrow(/token/);
    expect(() => createPrefbase({ ...base, project: "" })).toThrow(/project/);
    expect(() => createPrefbase({ ...base, ttlMs: -1 })).toThrow(/ttlMs/);
    expect(() => createPrefbase({ ...base, timeoutMs: 0 })).toThrow(/timeoutMs/);
  });

  it("refuses an empty user id and an empty segment name", () => {
    const client = createPrefbase(base);
    expect(() => client.user("")).toThrow(/user id/);
    expect(() => client.segment("")).toThrow(/segment/);
    expect(() => client.user("u").segment("")).toThrow(/segment/);
  });

  it("uses the logger it is given, and survives a logger that throws", async () => {
    const server = await world.server();
    const { logger, lines } = collectLogger();
    server.always({ kind: "status", status: 404, body: { error: "x", code: "segment_not_found", hint: "x" } });
    const definition = { project: "demo", definition_version: 1, segments: [{ key: "settings", scope: "user" as const, preferences: [] }] };
    await world.client(server, { logger, definition }).user("u1").segment("settings").get();
    expect(lines).toHaveLength(1);

    const throwing = { warn: () => { throw new Error("logger broke"); } };
    await expect(world.client(server, { logger: throwing, definition }).user("u1").segment("settings").get()).resolves.toMatchObject({ stale: true });
  });

  it("uses the fetch it is given", async () => {
    const calls: string[] = [];
    const client = createPrefbase({
      ...base,
      fetch: (input) => {
        calls.push(input);
        return Promise.resolve(Response.json({ values: { a: 1 }, sources: { a: "user" }, meta: {}, revision: 3 }, { headers: { ETag: '"x"' } }));
      },
    });
    const state = await client.user("u1").segment("s").get();
    expect(state).toMatchObject({ values: { a: 1 }, revision: 3, stale: false });
    expect(calls).toEqual(["http://127.0.0.1:1/api/v1/projects/demo/users/u1/segments/s"]);
  });
});
