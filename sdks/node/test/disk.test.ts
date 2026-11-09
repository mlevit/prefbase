import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyPath, readCopy, readCopySync, writeCopy } from "../src/disk.js";
import { PrefbaseUnavailableError } from "../src/index.js";
import type { RawState } from "../src/state.js";
import { shippedFrom } from "./fake-server.js";
import { collectLogger, useWorld, type Settings } from "./helpers.js";

const world = useWorld();

const state = (revision: number, fontSize = 14): RawState => ({
  values: { fontSize },
  sources: { fontSize: "default" },
  meta: {},
  revision,
});
const key = { project: "demo", user: "u1", segment: "settings" };

describe("the copy on disk", () => {
  it("writes one file per project, user and segment, with mode 0600, in a folder made on demand", async () => {
    const server = await world.server();
    const root = await world.dir();
    const cacheDir = join(root, "deep", "cache");
    const client = world.client(server, { cacheDir });

    await client.user("u1").segment("settings").get();
    await client.user("u2").segment("settings").get();
    await client.segment("global").get();

    const files = await readdir(cacheDir);
    expect(files).toHaveLength(3);
    expect(files.every((f) => /^[0-9a-f]{64}\.json$/.test(f))).toBe(true);

    const file = copyPath(cacheDir, key);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(cacheDir)).mode & 0o777).toBe(0o700);

    const record = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    expect(record).toMatchObject({ format: 1, project: "demo", user: "u1", segment: "settings" });
    expect(record.state).toMatchObject({ revision: 0, values: { theme: "light" } });
    // The token is not in the file.
    expect(JSON.stringify(record)).not.toContain(server.token);
  });

  it("keeps a user id such as ../../x inside the folder", async () => {
    const server = await world.server();
    const root = await world.dir();
    const cacheDir = join(root, "cache");
    await world.client(server, { cacheDir }).user("../../x/../../etc/passwd").segment("settings").get();
    expect(await readdir(root)).toEqual(["cache"]);
    expect(await readdir(cacheDir)).toHaveLength(1);
    expect((await readdir(cacheDir))[0]).not.toContain("passwd");
  });

  it("saves the state after a write, and leaves no temporary file", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    const segment = world.client(server, { cacheDir }).user("u1").segment<Settings>("settings");
    await segment.get();
    await segment.set({ fontSize: 30 });

    const saved = await readCopy(cacheDir, key);
    expect(saved?.values.fontSize).toBe(30);
    expect(saved?.revision).toBe(1);
    expect((await readdir(cacheDir)).every((f) => f.endsWith(".json"))).toBe(true);
  });

  it("is written atomically: a reader never sees half a file while it is replaced", async () => {
    const cacheDir = await world.dir();
    await writeCopy(cacheDir, key, state(0));
    const big = (revision: number): RawState => ({ ...state(revision), values: { text: "x".repeat(400_000) } });

    let writing = true;
    const writes = Promise.all(Array.from({ length: 40 }, (_, i) => writeCopy(cacheDir, key, big(i + 1)))).finally(() => (writing = false));
    let reads = 0;
    while (writing) {
      const seen = readCopySync(cacheDir, key);
      expect(seen).not.toBeNull();
      reads++;
      await new Promise((resolve) => setImmediate(resolve));
    }
    await writes;
    expect(reads).toBeGreaterThan(0);
    expect((await readdir(cacheDir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("removes its temporary file when the write fails", async () => {
    const cacheDir = await world.dir();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(writeCopy(cacheDir, key, { ...state(0), values: circular as never })).rejects.toThrow();
    expect(await readdir(cacheDir)).toEqual([]);
  });
});

describe("a copy that cannot be used", () => {
  const damage: [string, (valid: string) => string][] = [
    ["an empty file", () => ""],
    ["text that is not JSON", () => "this is not json"],
    ["a file cut in half", (valid) => valid.slice(0, Math.floor(valid.length / 2))],
    ["a JSON array", () => "[]"],
    ["a record of another format", (valid) => valid.replace('"format":1', '"format":2')],
    ["a record of another user", (valid) => valid.replace('"user":"u1"', '"user":"u2"')],
    ["a record of another segment", (valid) => valid.replace('"segment":"settings"', '"segment":"global"')],
    ["a record without a state", () => JSON.stringify({ format: 1, ...key })],
    ["a state of the wrong shape", () => JSON.stringify({ format: 1, ...key, state: { values: [], sources: {}, meta: {}, revision: 1 } })],
    ["a state with a text revision", () => JSON.stringify({ format: 1, ...key, state: { values: {}, sources: {}, meta: {}, revision: "1" } })],
  ];

  it.each(damage)("ignores %s, and falls back to prefbase.json", async (_name, damageIt) => {
    const server = await world.server();
    const cacheDir = await world.dir();
    const definition = shippedFrom(server);
    await world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").set({ fontSize: 33 });
    const file = copyPath(cacheDir, key);
    await writeFile(file, damageIt(await readFile(file, "utf8")));
    await server.stop();

    const client = world.client(server, { cacheDir, definition });
    const read = await client.user("u1").segment<Settings>("settings").get();
    expect(read.values.fontSize).toBe(14);
    expect(read.stale).toBe(true);

    const sync = client.user("u1").segment<Settings>("settings").getSync();
    expect(sync?.values.fontSize).toBe(14);

    // Without prefbase.json there is nothing left.
    const bare = world.client(server, { cacheDir }).user("u1").segment<Settings>("settings");
    await expect(bare.get()).rejects.toBeInstanceOf(PrefbaseUnavailableError);
    expect(bare.getSync()).toBeNull();
  });

  it("replaces a damaged copy at the next good read", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    await mkdir(cacheDir, { recursive: true });
    await writeFile(copyPath(cacheDir, key), "garbage");
    await world.client(server, { cacheDir }).user("u1").segment("settings").get();
    expect((await readCopy(cacheDir, key))?.revision).toBe(0);
  });

  it("does not fail a read or a write when the folder cannot be made, and warns once", async () => {
    const server = await world.server();
    const root = await world.dir();
    const blocker = join(root, "file");
    await writeFile(blocker, "x");
    const { logger, lines } = collectLogger();
    const segment = world.client(server, { cacheDir: join(blocker, "cache"), logger }).user("u1").segment<Settings>("settings");

    expect((await segment.get()).stale).toBe(false);
    expect((await segment.set({ fontSize: 20 })).values.fontSize).toBe(20);
    await world.client(server, { cacheDir: join(blocker, "cache"), logger }).user("u2").segment("settings").get();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("cannot save the copy on disk");
    expect(lines[0]).toContain("ENOTDIR");
  });
});

describe("getSync", () => {
  it("reads the copy on disk without the network", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    await world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").set({ theme: "dark" });
    server.requests.length = 0;

    const fresh = world.client(server, { cacheDir }).user("u1").segment<Settings>("settings");
    const state = fresh.getSync();
    expect(state?.values.theme).toBe("dark");
    expect(state?.sources.theme).toBe("user");
    expect(state?.stale).toBe(true);
    expect(server.requests).toHaveLength(0);

    // It does not fill the cache, so the first get still asks the server.
    await fresh.get();
    expect(server.requests).toHaveLength(1);
  });

  it("falls back to the defaults of prefbase.json, with or without a cacheDir", async () => {
    const server = await world.server();
    const definition = shippedFrom(server);
    const cacheDir = await world.dir();
    for (const options of [{ definition }, { definition, cacheDir }]) {
      const state = world.client(server, options).user("u1").segment<Settings>("settings").getSync();
      expect(state?.values.fontSize).toBe(14);
      expect(state?.sources.fontSize).toBe("default");
      expect(state?.revision).toBe(0);
      expect(state?.stale).toBe(true);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("returns null when there is neither a copy nor a definition for the segment", async () => {
    const server = await world.server();
    expect(world.client(server).user("u1").segment("settings").getSync()).toBeNull();
    expect(world.client(server, { definition: shippedFrom(server) }).segment("unlisted").getSync()).toBeNull();
  });

  it("works for a project-scope segment", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    await world.client(server, { cacheDir }).segment<{ siteName: string }>("global").set({ siteName: "Home" });
    expect(world.client(server, { cacheDir }).segment<{ siteName: string }>("global").getSync()?.values.siteName).toBe("Home");
  });

  it("never throws: not for a cacheDir that is a file, nor for a folder it cannot read", async () => {
    const server = await world.server();
    const root = await world.dir();
    const file = join(root, "file");
    await writeFile(file, "x");
    const definition = shippedFrom(server);
    expect(world.client(server, { cacheDir: file, definition }).user("u1").segment<Settings>("settings").getSync()?.values.fontSize).toBe(14);
    expect(world.client(server, { cacheDir: join(file, "sub") }).user("u1").segment("settings").getSync()).toBeNull();
  });
});
