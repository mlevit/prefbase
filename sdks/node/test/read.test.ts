import { describe, expect, it } from "vitest";
import { createPrefbase } from "../src/index.js";
import type { FetchLike } from "../src/types.js";
import { sleep, useClock, useWorld, type Settings } from "./helpers.js";

const world = useWorld();

describe("get", () => {
  it("returns the values, sources, meta and revision, and registers the request as the contract says", async () => {
    const server = await world.server();
    const state = await world.client(server).user("u1").segment<Settings>("settings").get();

    expect(state.values.theme).toBe("light");
    expect(state.values.fontSize).toBe(14);
    expect(state.values.tags).toEqual([]);
    expect(state.sources.theme).toBe("default");
    expect(state.meta).toEqual({});
    expect(state.revision).toBe(0);
    expect(state.stale).toBe(false);

    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request?.method).toBe("GET");
    expect(request?.path).toBe("/api/v1/projects/demo/users/u1/segments/settings");
    expect(request?.headers.authorization).toBe(`Bearer ${server.token}`);
  });

  it("reads a project-scope segment from its own path", async () => {
    const server = await world.server();
    const state = await world.client(server).segment<{ siteName: string }>("global").get();
    expect(state.values.siteName).toBe("Prefbase");
    expect(server.requests[0]?.path).toBe("/api/v1/projects/demo/segments/global");
  });

  it("encodes the project, the user and the segment in the path", async () => {
    const server = await world.server({ project: "demo.app-1" });
    const user = "a/b ../c?d#eé";
    const state = await world.client(server).user(user).segment("settings").get();
    expect(state.stale).toBe(false);
    expect(server.requests[0]?.path).toBe(`/api/v1/projects/demo.app-1/users/${encodeURIComponent(user)}/segments/settings`);
  });

  it("keeps a path prefix in the url, and ignores a trailing slash", async () => {
    const server = await world.server();
    const seen: string[] = [];
    const client = world.client(server, {
      url: `${server.url}/`,
      fetch: (input, init) => {
        seen.push(input);
        return fetch(input, init);
      },
    });
    await client.segment("global").get();
    expect(seen[0]).toBe(`${server.url}/api/v1/projects/demo/segments/global`);
  });

  it("returns its own copy, so a caller cannot change the cache", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    const first = await segment.get();
    first.values.tags.push("changed");
    first.values.theme = "changed";
    const second = await segment.get();
    expect(second.values.tags).toEqual([]);
    expect(second.values.theme).toBe("light");
  });

  it("shares one request between callers that ask at the same time", async () => {
    const server = await world.server();
    server.script({ kind: "delay", ms: 50 });
    const segment = world.client(server).user("u1").segment("settings");
    const [a, b, c] = await Promise.all([segment.get(), segment.get(), segment.get()]);
    expect(server.requests).toHaveLength(1);
    expect(a.values).toEqual(b.values);
    expect(c.stale).toBe(false);
  });
});

describe("the memory cache", () => {
  it("answers from memory inside the TTL and asks again after it", async () => {
    const clock = useClock();
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 1000 }).user("u1").segment("settings");

    await segment.get();
    clock.advance(999);
    await segment.get();
    expect(server.requests).toHaveLength(1);

    clock.advance(2);
    await segment.get();
    expect(server.requests).toHaveLength(2);
  });

  it("sends the stored ETag after the TTL, and a 304 renews the entry", async () => {
    const clock = useClock();
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 1000 }).user("u1").segment<Settings>("settings");

    await segment.get();
    const etag = server.requests[0]?.etag;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);

    clock.advance(1001);
    const renewed = await segment.get();
    expect(server.requests[1]?.headers["if-none-match"]).toBe(etag);
    expect(server.requests[1]?.status).toBe(304);
    expect(renewed.values.fontSize).toBe(14);
    expect(renewed.stale).toBe(false);

    // The 304 renewed the entry: the next read inside the TTL asks nobody.
    clock.advance(500);
    await segment.get();
    expect(server.requests).toHaveLength(2);

    // And the entry expires a full TTL after the 304.
    clock.advance(501);
    await segment.get();
    expect(server.requests).toHaveLength(3);
    expect(server.requests[2]?.headers["if-none-match"]).toBe(etag);
  });

  it("returns the new value when only a default changed, never a 304 with the old one", async () => {
    const clock = useClock();
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 1000 }).user("u1").segment<Settings>("settings");

    const before = await segment.get();
    expect(before.values.fontSize).toBe(14);
    const firstEtag = server.requests[0]?.etag;

    // Nobody wrote anything for this user: the revision stays the same, but the default changes.
    server.setDefault("settings", "fontSize", 20);
    clock.advance(1001);

    const after = await segment.get();
    expect(after.values.fontSize).toBe(20);
    expect(after.sources.fontSize).toBe("default");
    expect(after.revision).toBe(before.revision);

    // The second request was conditional with the old ETag, and the server answered 200 with a new one.
    const second = server.requests[1];
    expect(second?.headers["if-none-match"]).toBe(firstEtag);
    expect(second?.status).toBe(200);
    expect(second?.etag).not.toBe(firstEtag);

    // The new ETag is the one the SDK sends next.
    clock.advance(1001);
    await segment.get();
    expect(server.requests[2]?.headers["if-none-match"]).toBe(second?.etag);
    expect(server.requests[2]?.status).toBe(304);
  });

  it("sends no conditional header on the first read, and none when the response had no ETag", async () => {
    const clock = useClock();
    const server = await world.server();
    const bare: FetchLike = async (input, init) => {
      const real = await fetch(input, init);
      const headers = new Headers(real.headers);
      headers.delete("etag");
      return new Response(await real.text(), { status: real.status, headers });
    };
    const segment = world.client(server, { ttlMs: 1000, fetch: bare }).user("u1").segment("settings");
    await segment.get();
    clock.advance(1001);
    await segment.get();
    expect(server.requests[0]?.headers["if-none-match"]).toBeUndefined();
    expect(server.requests[1]?.headers["if-none-match"]).toBeUndefined();
  });

  it("asks the server on every read when ttlMs is 0, with the stored ETag", async () => {
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 0 }).user("u1").segment("settings");
    await segment.get();
    await segment.get();
    expect(server.requests.map((r) => r.status)).toEqual([200, 304]);
  });

  it("keeps separate entries per user and per segment", async () => {
    const server = await world.server();
    const client = world.client(server);
    await client.user("a").segment<Settings>("settings").set({ fontSize: 30 });
    const a = await client.user("a").segment<Settings>("settings").get();
    const b = await client.user("b").segment<Settings>("settings").get();
    expect(a.values.fontSize).toBe(30);
    expect(b.values.fontSize).toBe(14);
  });

  it("does not trust an entry as fresh when the clock went back", async () => {
    const clock = useClock();
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 10_000 }).user("u1").segment("settings");
    await segment.get();
    clock.advance(-5000);
    await segment.get();
    expect(server.requests).toHaveLength(2);
  });

  it("keeps at most 1000 segments in memory, the newest ones", async () => {
    let calls = 0;
    const answer: FetchLike = () => {
      calls++;
      return Promise.resolve(Response.json({ values: {}, sources: {}, meta: {}, revision: 0 }));
    };
    const client = createPrefbase({ url: "http://127.0.0.1:1", token: "pbp_x", project: "demo", fetch: answer });
    for (let i = 0; i < 1005; i++) await client.user(`u${i}`).segment("s").get();
    expect(calls).toBe(1005);
    await client.user("u1004").segment("s").get();
    expect(calls).toBe(1005);
    await client.user("u0").segment("s").get();
    expect(calls).toBe(1006);
  });

  it("drops everything in memory on invalidate, so the next read is a full request", async () => {
    const server = await world.server();
    const client = world.client(server);
    const segment = client.user("u1").segment("settings");
    await segment.get();
    client.invalidate();
    await segment.get();
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]?.headers["if-none-match"]).toBeUndefined();
  });
});

describe("a write and the cache", () => {
  it("returns the new state and updates the cache at once", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");

    const written = await segment.set({ theme: "dark", fontSize: 18 });
    expect(written.values.theme).toBe("dark");
    expect(written.values.fontSize).toBe(18);
    expect(written.sources.theme).toBe("user");
    expect(written.sources.notifications).toBe("default");
    expect(written.revision).toBe(1);
    expect(written.stale).toBe(false);

    const request = server.requests[0];
    expect(request?.method).toBe("PATCH");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request?.body ?? "")).toEqual({ set: { theme: "dark", fontSize: 18 } });

    const read = await segment.get();
    expect(read.values.theme).toBe("dark");
    expect(server.requests).toHaveLength(1);
  });

  it("stores the ETag of the write response, so the next conditional read can be a 304", async () => {
    const clock = useClock();
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 1000 }).user("u1").segment<Settings>("settings");

    await segment.set({ fontSize: 18 });
    clock.advance(1001);
    const read = await segment.get();
    expect(server.requests[1]?.headers["if-none-match"]).toBe(server.requests[0]?.etag);
    expect(server.requests[1]?.status).toBe(304);
    expect(read.values.fontSize).toBe(18);
  });

  it("unset and reset put the default back", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    await segment.set({ theme: "dark", fontSize: 18, notifications: false });

    const one = await segment.reset("theme");
    expect(one.values.theme).toBe("light");
    expect(one.sources.theme).toBe("default");
    expect(one.values.fontSize).toBe(18);

    const two = await segment.unset("fontSize", "notifications");
    expect(two.values).toMatchObject({ fontSize: 14, notifications: true });
    expect(JSON.parse(server.requests[1]?.body ?? "")).toEqual({ unset: ["theme"] });
    expect(JSON.parse(server.requests[2]?.body ?? "")).toEqual({ unset: ["fontSize", "notifications"] });
  });

  it("writes a project-scope segment without a user", async () => {
    const server = await world.server();
    const segment = world.client(server).segment<{ siteName: string }>("global");
    const state = await segment.set({ siteName: "Home" });
    expect(state.values.siteName).toBe("Home");
    expect(state.sources.siteName).toBe("project");
    expect(server.requests[0]?.path).toBe("/api/v1/projects/demo/segments/global");
  });

  it("does not let a read that began before a write overwrite the newer state in the cache", async () => {
    const server = await world.server();
    let held = false;
    const lateFirstGet: FetchLike = async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === "GET" && !held) {
        held = true;
        await sleep(150); // The server has already answered with the old state.
      }
      return response;
    };
    const segment = world.client(server, { fetch: lateFirstGet }).user("u1").segment<Settings>("settings");

    const slowRead = segment.get();
    await sleep(30);
    await segment.set({ fontSize: 30 });
    const old = await slowRead;
    expect(old.values.fontSize).toBe(14);

    const after = await segment.get();
    expect(after.values.fontSize).toBe(30);
    expect(server.requests.filter((r) => r.method === "GET")).toHaveLength(1);
  });
});

describe("definitions and explain", () => {
  it("returns the published definitions", async () => {
    const server = await world.server();
    const defs = await world.client(server).definitions();
    expect(defs.definition_version).toBe(1);
    const settings = defs.segments.find((s) => s.key === "settings");
    expect(settings?.scope).toBe("user");
    expect(settings?.preferences.find((p) => p.key === "theme")).toMatchObject({ type: "string", state: "public", default: "light" });
    expect(server.requests[0]?.path).toBe("/api/v1/projects/demo/definitions");
  });

  it("explains why a user sees a value", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    await segment.set({ fontSize: 18 });
    const explained = await segment.explain("fontSize");
    expect(explained).toMatchObject({ key: "fontSize", type: "int", default: 14, stored: 18, stored_valid: true, value: 18, source: "user" });
    expect(server.requests[1]?.path).toBe("/api/v1/projects/demo/users/u1/segments/settings/explain/fontSize");

    const project = await world.client(server).segment<{ siteName: string }>("global").explain("siteName");
    expect(project).toMatchObject({ source: "default", stored: null, stored_valid: null });
  });

  it("rejects explain of a key that does not exist with the server's error", async () => {
    const server = await world.server();
    await expect(world.client(server).user("u1").segment("settings").explain("nope")).rejects.toMatchObject({
      name: "PrefbaseError",
      status: 404,
      code: "preference_not_found",
      key: "nope",
    });
  });
});
