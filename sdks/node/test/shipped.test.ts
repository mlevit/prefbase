import { describe, expect, it } from "vitest";
import { createPrefbase } from "../src/index.js";
import type { ShippedDefinition } from "../src/types.js";
import { shippedFrom } from "./fake-server.js";
import { collectLogger, useClock, useWorld, type Settings } from "./helpers.js";

const world = useWorld();

/** The app shipped `prefbase.json` before the server changed. Then the server stores a value the app cannot understand. */
async function oldApp() {
  const server = await world.server();
  const definition = shippedFrom(server);
  const { logger, lines } = collectLogger();
  const segment = world.client(server, { definition, logger }).user("u1").segment<Settings>("settings");
  return { server, definition, logger, lines, segment };
}

describe("every value is checked against the definition the app shipped", () => {
  it("replaces a new enum member with the app's default, marks it incompatible and warns once", async () => {
    const { server, segment, lines } = await oldApp();
    // The server widens the enum and the user picks the new member.
    const theme = server.segments[0]?.preferences.find((p) => p.key === "theme");
    if (theme === undefined) throw new Error("no theme");
    theme.def = { ...theme.def, constraints: { enum: ["light", "dark", "system"] } };
    server.setStored("settings", "u1", "theme", "system");
    server.setStored("settings", "u1", "fontSize", 22);

    const state = await segment.get();
    expect(state.values.theme).toBe("light");
    expect(state.sources.theme).toBe("incompatible");
    // The other keys are not touched.
    expect(state.values.fontSize).toBe(22);
    expect(state.sources.fontSize).toBe("user");
    expect(state.stale).toBe(false);

    const again = await segment.get();
    expect(again.sources.theme).toBe("incompatible");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("settings.theme");
    expect(lines[0]).not.toContain("system");
  });

  it("replaces a null for a key the app does not allow to be null", async () => {
    const { server, segment } = await oldApp();
    const size = server.segments[0]?.preferences.find((p) => p.key === "fontSize");
    if (size === undefined) throw new Error("no fontSize");
    size.def = { ...size.def, nullable: true };
    server.setStored("settings", "u1", "fontSize", null);

    const state = await segment.get();
    expect(state.values.fontSize).toBe(14);
    expect(state.sources.fontSize).toBe("incompatible");
  });

  it("replaces 2.5 where the app expects an int", async () => {
    const { server, segment } = await oldApp();
    const size = server.segments[0]?.preferences.find((p) => p.key === "fontSize");
    if (size === undefined) throw new Error("no fontSize");
    size.def = { type: "double", default: 14 };
    server.setStored("settings", "u1", "fontSize", 2.5);

    const state = await segment.get();
    expect(state.values.fontSize).toBe(14);
    expect(state.sources.fontSize).toBe("incompatible");
  });

  it("replaces a changed list item, a bigger list and a wider range", async () => {
    const { server, segment } = await oldApp();
    const find = (key: string) => {
      const pref = server.segments[0]?.preferences.find((p) => p.key === key);
      if (pref === undefined) throw new Error(`no ${key}`);
      return pref;
    };
    find("tags").def = { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 9 } };
    find("fontSize").def = { type: "int", default: 14, constraints: { min: 1, max: 99 } };
    find("children").def = {
      type: "list",
      element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" }, email: { type: "string" } } },
      default: [],
    };
    server.setStored("settings", "u1", "tags", ["a", "b", "c", "d", "e", "f"]);
    server.setStored("settings", "u1", "fontSize", 60);
    server.setStored("settings", "u1", "children", [{ name: "Ann", email: "ann@example.com" }]);

    const state = await segment.get();
    expect(state.sources).toMatchObject({ tags: "incompatible", fontSize: "incompatible", children: "incompatible" });
    expect(state.values).toMatchObject({ tags: [], fontSize: 14, children: [] });
  });

  it("covers a value that was fine when the server sent it and is stored on disk", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    // A client without a definition, as if the app had shipped none, saves the value "system".
    const theme = server.segments[0]?.preferences.find((p) => p.key === "theme");
    if (theme === undefined) throw new Error("no theme");
    const definition = shippedFrom(server);
    theme.def = { ...theme.def, constraints: { enum: ["light", "dark", "system"] } };
    await world.client(server, { cacheDir }).user("u1").segment<Settings>("settings").set({ theme: "system" });
    await server.stop();

    const { logger, lines } = collectLogger();
    const state = await world.client(server, { cacheDir, definition, logger }).user("u1").segment<Settings>("settings").get();
    expect(state.stale).toBe(true);
    expect(state.values.theme).toBe("light");
    expect(state.sources.theme).toBe("incompatible");
    expect(lines.filter((l) => l.includes("settings.theme"))).toHaveLength(1);
  });

  it("covers getSync as well", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    const definition = shippedFrom(server);
    server.setStored("settings", "u1", "fontSize", 20);
    const theme = server.segments[0]?.preferences.find((p) => p.key === "theme");
    if (theme === undefined) throw new Error("no theme");
    theme.def = { ...theme.def, constraints: { enum: ["light", "dark", "system"] } };
    server.setStored("settings", "u1", "theme", "system");
    await world.client(server, { cacheDir }).user("u1").segment("settings").get();

    const state = world.client(server, { cacheDir, definition }).user("u1").segment<Settings>("settings").getSync();
    expect(state?.values).toMatchObject({ theme: "light", fontSize: 20 });
    expect(state?.sources).toMatchObject({ theme: "incompatible", fontSize: "user" });
    expect(state?.stale).toBe(true);
  });

  it("covers a write response too", async () => {
    const { server, segment } = await oldApp();
    const theme = server.segments[0]?.preferences.find((p) => p.key === "theme");
    if (theme === undefined) throw new Error("no theme");
    theme.def = { ...theme.def, constraints: { enum: ["light", "dark", "system"] } };
    server.setStored("settings", "u1", "theme", "system");
    const state = await segment.set({ fontSize: 18 });
    expect(state.values).toMatchObject({ theme: "light", fontSize: 18 });
    expect(state.sources.theme).toBe("incompatible");
  });

  it("passes a key the app does not know through unchanged", async () => {
    const { server, segment } = await oldApp();
    server.segments[0]?.preferences.push({ key: "accent", def: { type: "string", default: "blue" } });
    server.setStored("settings", "u1", "accent", "green");

    const state = await segment.get();
    expect(state.values).toMatchObject({ accent: "green" });
    expect(state.sources).toMatchObject({ accent: "user" });
  });

  it("gives a key the app lists but the server no longer sends the app's own default", async () => {
    const { server, segment } = await oldApp();
    const settings = server.segments[0];
    if (settings === undefined) throw new Error("no settings");
    settings.preferences = settings.preferences.map((p) => (p.key === "notifications" ? { ...p, state: "retired" as const } : p));

    const state = await segment.get();
    expect(state.values.notifications).toBe(true);
    expect(state.sources.notifications).toBe("default");
  });

  it("does nothing without a definition: the server's values are passed through", async () => {
    const server = await world.server();
    server.setStored("settings", "u1", "fontSize", 22);
    const state = await world.client(server).user("u1").segment<Settings>("settings").get();
    expect(state.values.fontSize).toBe(22);
    expect(state.sources.fontSize).toBe("user");
  });

  it("rejects a prefbase.json that is not shaped like one, without repeating it", () => {
    const create = (definition: unknown) =>
      createPrefbase({ url: "http://127.0.0.1:1", token: "pbp_x", project: "demo", definition: definition as ShippedDefinition });
    expect(() => create({})).toThrow(/segments/);
    expect(() => create({ definition_version: "1", segments: [] })).toThrow(/definition_version/);
    expect(() => create({ definition_version: 1, segments: [{ key: "s", preferences: [{ key: "a" }] }] })).toThrow(/segments\[0\]\.preferences\[0\]/);
    expect(() => create({ definition_version: 1, segments: [] })).not.toThrow();
  });
});

describe("deprecation and the definition version", () => {
  it("logs one warning per deprecated key, with the sunset date and the replacement", async () => {
    const clock = useClock();
    const server = await world.server();
    const { logger, lines } = collectLogger();
    const pref = server.segments[0]?.preferences.find((p) => p.key === "theme");
    if (pref === undefined) throw new Error("no theme");
    pref.state = "deprecated";
    pref.deprecated = { since: Date.parse("2026-11-01T00:00:00Z"), sunset: Date.parse("2027-01-31T00:00:00Z"), replacedBy: "settings/appearance" };

    const segment = world.client(server, { logger, ttlMs: 1000 }).user("u1").segment("settings");
    const first = await segment.get();
    expect(first.meta.theme?.deprecated).toMatchObject({ replacedBy: "settings/appearance" });
    clock.advance(1001);
    await segment.get();
    await world.client(server, { logger }).user("u2").segment("settings").get();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("prefbase: settings.theme is deprecated (sunset 2027-01-31, use settings/appearance)");
  });

  it("warns once per key, and says nothing for a preference that is not deprecated", async () => {
    const server = await world.server();
    const { logger, lines } = collectLogger();
    for (const key of ["theme", "fontSize"]) {
      const pref = server.segments[0]?.preferences.find((p) => p.key === key);
      if (pref === undefined) throw new Error(`no ${key}`);
      pref.state = "deprecated";
    }
    await world.client(server, { logger }).user("u1").segment("settings").get();
    expect(lines.map((l) => l.split(" ")[1]).sort()).toEqual(["settings.fontSize", "settings.theme"]);
  });

  it("logs once that prefbase.json is behind when the server's definition version is higher", async () => {
    const server = await world.server();
    const { logger, lines } = collectLogger();
    const definition = shippedFrom(server);
    server.definitionVersion = 4;
    const client = world.client(server, { definition, logger });
    await client.definitions();
    await client.definitions();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("definition version 4");
    expect(lines[0]).toContain("prefbase.json is at 1");
  });

  it("logs nothing when the version is the same, or when the app ships no prefbase.json", async () => {
    const server = await world.server();
    const { logger, lines } = collectLogger();
    await world.client(server, { definition: shippedFrom(server), logger }).definitions();
    await world.client(server, { logger }).definitions();
    expect(lines).toEqual([]);
  });
});
