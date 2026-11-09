import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { copyPath } from "../src/disk.js";
import { shippedFrom } from "./fake-server.js";
import { collectLogger, useClock, useWorld, type Settings } from "./helpers.js";

const world = useWorld();
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("refresh and getSync, for an app that reads settings without waiting", () => {
  it("serves getSync from memory after a refresh, fresh inside the TTL and stale after it", async () => {
    const clock = useClock();
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 1000 }).user("u1").segment<Settings>("settings");
    server.setStored("settings", "u1", "theme", "dark");

    expect(segment.getSync()).toBeNull();
    const fresh = await segment.refresh();
    expect(fresh?.values.theme).toBe("dark");
    expect(fresh?.stale).toBe(false);

    const requests = server.requests.length;
    expect(segment.getSync()).toMatchObject({ values: { theme: "dark" }, sources: { theme: "user" }, stale: false });
    clock.advance(1001);
    expect(segment.getSync()).toMatchObject({ values: { theme: "dark" }, stale: true });
    expect(server.requests).toHaveLength(requests); // getSync never sends a request
  });

  it("asks the server on every refresh, whatever the TTL, and an unchanged state costs a 304", async () => {
    const server = await world.server();
    const segment = world.client(server, { ttlMs: 60_000 }).user("u1").segment<Settings>("settings");
    await segment.refresh();
    await segment.refresh();
    expect(server.requests.map((r) => r.status)).toEqual([200, 304]);
    expect(server.requests[1]?.headers["if-none-match"]).toBe(server.requests[0]?.etag);
  });

  it("shows a change after the next refresh", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    await segment.refresh();
    expect(segment.getSync()?.values.theme).toBe("light");

    server.setStored("settings", "u1", "theme", "dark");
    expect(segment.getSync()?.values.theme).toBe("light"); // nothing changes until a refresh
    await segment.refresh();
    expect(segment.getSync()?.values.theme).toBe("dark");
  });

  it("never rejects: a refresh with the server down resolves null, and getSync keeps the last value", async () => {
    const server = await world.server();
    const { logger, lines } = collectLogger();
    const segment = world.client(server, { logger }).user("u1").segment<Settings>("settings");
    server.setStored("settings", "u1", "theme", "dark");
    await segment.refresh();
    await server.stop();

    await expect(segment.refresh()).resolves.toBeNull();
    await expect(segment.refresh()).resolves.toBeNull();
    expect(segment.getSync()?.values.theme).toBe("dark");
    expect(lines.filter((l) => l.includes("cannot read segment"))).toHaveLength(1);

    // With nothing to fall back on it is still a null, not a rejection.
    await expect(world.client(server).user("u2").segment("settings").refresh()).resolves.toBeNull();
  });

  it("resolves null for a 4xx too, and for a body that is not a segment", async () => {
    const server = await world.server();
    server.always({ kind: "status", status: 401, body: { error: "x", code: "unauthorized", hint: "x" } });
    await expect(world.client(server).user("u1").segment("settings").refresh()).resolves.toBeNull();
    server.always({ kind: "status", status: 200, body: { nope: true } });
    await expect(world.client(server).user("u1").segment("settings").refresh()).resolves.toBeNull();
  });

  it("saves what a refresh reads on disk, so a restarted app finds it at boot", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    server.setStored("settings", "u1", "theme", "dark");
    await world.client(server, { cacheDir }).user("u1").segment("settings").refresh();

    const boot = world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").getSync();
    expect(boot).toMatchObject({ values: { theme: "dark" }, stale: true });
  });

  it("reads the disk once: the next getSync comes from memory", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    server.setStored("settings", "u1", "theme", "dark");
    await world.client(server, { cacheDir }).user("u1").segment("settings").refresh();

    const segment = world.client(server, { cacheDir }).user("u1").segment<Settings>("settings");
    expect(segment.getSync()?.values.theme).toBe("dark");
    await rm(copyPath(cacheDir, { project: "demo", user: "u1", segment: "settings" }));
    expect(segment.getSync()?.values.theme).toBe("dark");
    // A get() after that asks the server, because the copy from disk counts as expired.
    expect((await segment.get()).stale).toBe(false);
    expect(server.requests.at(-1)?.headers["if-none-match"]).toBeUndefined();
  });

  it("falls back to the defaults of prefbase.json for getSync, and refresh replaces them", async () => {
    const server = await world.server();
    const segment = world.client(server, { definition: shippedFrom(server) }).user("u1").segment<Settings>("settings");
    expect(segment.getSync()).toMatchObject({ values: { theme: "light" }, sources: { theme: "default" }, stale: true });
    server.setStored("settings", "u1", "theme", "dark");
    await segment.refresh();
    expect(segment.getSync()).toMatchObject({ values: { theme: "dark" }, sources: { theme: "user" }, stale: false });
  });

  it("works for a project-scope segment", async () => {
    const server = await world.server();
    const segment = world.client(server).segment<{ siteName: string }>("global");
    server.setStored("global", null, "siteName", "Home");
    await segment.refresh();
    expect(segment.getSync()?.values.siteName).toBe("Home");
  });
});

describe("a CommonJS app, started twice (as launchd restarts a job)", () => {
  const run = async (url: string, token: string, cacheDir: string) => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(root, "test", "fixtures", "launchd.cjs"), url, token, cacheDir], {
      cwd: root,
    });
    return JSON.parse(stdout) as { before: unknown; refreshed: boolean; after: unknown };
  };

  it("has nothing at the first start, then reads the copy on disk at the second start even with the server down", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    server.setStored("settings", "owner", "theme", "dark");

    const first = await run(server.url, server.token, cacheDir);
    expect(first).toEqual({ before: null, refreshed: true, after: { theme: "dark", stale: false } });

    await server.stop();
    const second = await run(server.url, server.token, cacheDir);
    expect(second).toEqual({ before: { theme: "dark", stale: true }, refreshed: false, after: { theme: "dark", stale: true } });
  });
});
