import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { definitionsPath } from "../src/disk.js";
import { PrefbaseError, PrefbaseUnavailableError, type ShippedDefinition } from "../src/index.js";
import type { FakeOptions, FakeSegment, FakeServer } from "./fake-server.js";
import { collectLogger, useClock, useWorld } from "./helpers.js";

const world = useWorld();

const FETCHED_AT = 1_762_400_000_000;
/** What the genre function returned: the options on offer. */
const GENRES: FakeOptions = {
  items: [
    { value: "drama", label: "Drama" },
    { value: "western", label: "Western" },
  ],
  source: "function",
  fetchedAt: FETCHED_AT,
  stale: false,
};

interface Media {
  genres: string[];
  rows: number;
}

/** A segment with one preference that has an options function, and one without. */
function media(): FakeSegment[] {
  return [
    {
      key: "media",
      scope: "user",
      preferences: [
        { key: "genres", def: { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 5 } }, options: structuredClone(GENRES) },
        { key: "rows", def: { type: "int", default: 3, constraints: { min: 1, max: 10 } } },
      ],
    },
  ];
}

/** The prefbase.json of the app, as `prefbase export` writes it: the fallback list is in `functions.options`. */
function shipped(fallback: unknown[] = ["drama", { value: "comedy", label: "Comedy" }]): ShippedDefinition {
  return {
    project: "demo",
    definition_version: 1,
    segments: [
      {
        key: "media",
        scope: "user",
        preferences: [
          {
            key: "genres",
            type: "list",
            element: { type: "string" },
            nullable: false,
            default: [],
            constraints: { maxItems: 5 },
            functions: { options: { fallback: fallback as (string | { value: string; label?: string })[] } },
          },
          { key: "rows", type: "int", nullable: false, default: 3, constraints: { min: 1, max: 10 } },
        ],
      },
    ],
  };
}

const definitionRequests = (server: FakeServer) => server.requests.filter((r) => r.path.endsWith("/definitions")).length;

describe("options(key)", () => {
  it("gives the options on offer with their labels, from one definitions request, and asks again after the TTL", async () => {
    const clock = useClock();
    const server = await world.server({ segments: media() });
    const genres = world.client(server, { ttlMs: 1000 }).user("u1").segment<Media>("media");

    expect(await genres.options("genres")).toEqual({ items: GENRES.items, source: "function", fetchedAt: FETCHED_AT, fallback: false, stale: false });
    await genres.options("genres");
    expect(definitionRequests(server)).toBe(1);

    // The function's result is past its TTL on the server: the list says so.
    server.setOptions("media", "genres", { ...GENRES, stale: true });
    clock.advance(1001);
    expect(await genres.options("genres")).toMatchObject({ source: "function", fallback: false, stale: true });
    expect(definitionRequests(server)).toBe(2);
  });

  it("shares one request between calls at the same time", async () => {
    const server = await world.server({ segments: media() });
    const genres = world.client(server).user("u1").segment<Media>("media");
    await Promise.all([genres.options("genres"), genres.options("genres"), genres.options("rows")]);
    expect(definitionRequests(server)).toBe(1);
  });

  it("is null for a preference without an options function, and for a key the server does not list", async () => {
    const server = await world.server({ segments: media() });
    const segment = world.client(server).user("u1").segment<Media>("media");
    expect(await segment.options("rows")).toBeNull();
    expect(await world.client(server).segment("nothing").options("genres")).toBeNull();
  });

  it("marks the server's fallback list as the fallback: before the first run, and after a failed run with no good result", async () => {
    const server = await world.server({ segments: media() });
    const client = world.client(server, { ttlMs: 0 });
    const fallback = [{ value: "drama", label: "Drama" }, { value: "comedy" }];
    server.setOptions("media", "genres", { items: fallback, source: "fallback", fetchedAt: null, stale: false });
    expect(await client.segment("media").options("genres")).toEqual({ items: fallback, source: "fallback", fetchedAt: null, fallback: true, stale: false });
    server.setOptions("media", "genres", { items: fallback, source: "function_error", fetchedAt: null, stale: false });
    expect(await client.segment("media").options("genres")).toEqual({ items: fallback, source: "function_error", fetchedAt: null, fallback: true, stale: false });
    // A failed run after a good one: the server serves the last good result, marked stale.
    server.setOptions("media", "genres", { ...GENRES, source: "function_error", stale: true });
    expect(await client.segment("media").options("genres")).toEqual({ items: GENRES.items, source: "function_error", fetchedAt: FETCHED_AT, fallback: false, stale: true });
  });

  it("uses the definitions that definitions() read, with no request of its own within the TTL", async () => {
    const server = await world.server({ segments: media() });
    const client = world.client(server);
    await client.definitions();
    expect((await client.user("u1").segment("media").options("genres"))?.items).toEqual(GENRES.items);
    expect(definitionRequests(server)).toBe(1);
  });
});

describe("options(key) never fails while a copy or a fallback exists", () => {
  it("answers from memory, marked stale, when the server is gone, and warns once", async () => {
    const clock = useClock();
    const server = await world.server({ segments: media() });
    const { logger, lines } = collectLogger();
    const genres = world.client(server, { ttlMs: 1000, logger }).user("u1").segment<Media>("media");
    await genres.options("genres");
    await server.stop();
    clock.advance(1001);

    expect(await genres.options("genres")).toEqual({ items: GENRES.items, source: "function", fetchedAt: FETCHED_AT, fallback: false, stale: true });
    await genres.options("genres");
    expect(lines.filter((l) => l.includes("cannot read the definitions"))).toHaveLength(1);
  });

  it("offers the list from the copy on disk after a restart with the server down", async () => {
    const server = await world.server({ segments: media() });
    const cacheDir = await world.dir();
    await world.client(server, { cacheDir }).user("u1").segment<Media>("media").options("genres");
    await server.stop();

    // A new client: nothing in memory, as after a restart.
    const genres = world.client(server, { cacheDir, definition: shipped() }).user("u1").segment<Media>("media");
    expect(await genres.options("genres")).toEqual({ items: GENRES.items, source: "function", fetchedAt: FETCHED_AT, fallback: false, stale: true });
    expect(await genres.options("rows")).toBeNull();
  });

  it("offers the fallback of prefbase.json when the server and the copy on disk are both gone", async () => {
    const server = await world.server({ segments: media() });
    await server.stop();
    const cacheDir = await world.dir();
    const client = world.client(server, { cacheDir, definition: shipped() });
    expect(await client.user("u1").segment<Media>("media").options("genres")).toEqual({
      items: [{ value: "drama" }, { value: "comedy", label: "Comedy" }],
      source: "shipped",
      fetchedAt: null,
      fallback: true,
      stale: true,
    });
    // The file lists rows without options.
    expect(await client.user("u1").segment<Media>("media").options("rows")).toBeNull();
    // The file does not list it: there is nothing to give.
    await expect(client.segment("other").options("genres")).rejects.toBeInstanceOf(PrefbaseUnavailableError);
  });

  it("skips a damaged copy on disk and offers the fallback of prefbase.json", async () => {
    const server = await world.server({ segments: media() });
    await server.stop();
    const cacheDir = await world.dir();
    const record = { format: 1, kind: "definitions", project: "demo", savedAt: 0, definitions: { definition_version: 1, segments: [{ key: "media", preferences: "damaged" }] } };
    await writeFile(definitionsPath(cacheDir, "demo"), JSON.stringify(record));
    const options = await world.client(server, { cacheDir, definition: shipped() }).user("u1").segment<Media>("media").options("genres");
    expect(options).toMatchObject({ source: "shipped", fallback: true, stale: true });
  });

  it("also reads the fallback from a saved GET /definitions (options.items)", async () => {
    const server = await world.server({ segments: media() });
    await server.stop();
    const definition = shipped();
    const genres = definition.segments[0]?.preferences[0];
    if (genres === undefined) throw new Error("no genres in the shipped definition");
    delete genres.functions;
    genres.options = { items: [{ value: "drama", label: "Drama" }] };
    const options = await world.client(server, { definition }).user("u1").segment<Media>("media").options("genres");
    expect(options).toEqual({ items: [{ value: "drama", label: "Drama" }], source: "shipped", fetchedAt: null, fallback: true, stale: true });
  });
});

describe("options(key) of a map and of a list of objects", () => {
  /** A map whose options are its keys, and a list of objects whose options are whole objects. */
  const PLACES: FakeOptions = { items: [{ value: "work", label: "Work" }, { value: "home" }], source: "function", fetchedAt: FETCHED_AT, stale: false };
  const PEOPLE: FakeOptions = { items: [{ value: { id: 1, name: "Ann" }, label: "Ann" }, { value: { id: 2, name: "Bob" } }], source: "function", fetchedAt: FETCHED_AT, stale: false };
  const people = { type: "object", fields: { id: { type: "int", required: true }, name: { type: "string", required: true } } } as const;
  const segments = (): FakeSegment[] => [
    {
      key: "media",
      scope: "user",
      preferences: [
        { key: "labels", def: { type: "map", element: { type: "string" }, default: {} }, options: structuredClone(PLACES) },
        { key: "contacts", def: { type: "list", element: people, default: [] }, options: structuredClone(PEOPLE) },
      ],
    },
  ];

  it("gives map keys and whole objects as the server sends them, and each call its own copy", async () => {
    const server = await world.server({ segments: segments() });
    const media = world.client(server).user("u1").segment("media");
    expect((await media.options("labels"))?.items).toEqual(PLACES.items);
    const first = await media.options("contacts");
    expect(first?.items).toEqual(PEOPLE.items);
    // Changing an object that options(key) gave changes nothing in the cache.
    (first?.items[0]?.value as { name: string }).name = "changed";
    expect((await media.options("contacts"))?.items).toEqual(PEOPLE.items);
    expect(definitionRequests(server)).toBe(1);
  });

  it("reads object fallbacks from prefbase.json, and leaves out a bare object and a list", async () => {
    const server = await world.server({ segments: segments() });
    await server.stop();
    const definition: ShippedDefinition = {
      project: "demo",
      definition_version: 1,
      segments: [
        {
          key: "media",
          scope: "user",
          preferences: [
            { key: "labels", type: "map", element: { type: "string" }, nullable: false, default: {}, functions: { options: { fallback: ["work", { value: "home", label: "Home" }] } } },
            {
              key: "contacts",
              type: "list",
              element: people,
              nullable: false,
              default: [],
              // A bare object and a list are not options: the server refuses both, and the SDK leaves them out.
              functions: { options: { fallback: [{ value: { id: 1, name: "Ann" }, label: "Ann" }, { id: 2, name: "Bob" } as never, { value: ["x"] } as never] } },
            },
          ],
        },
      ],
    };
    const media = world.client(server, { definition, logger: collectLogger().logger }).user("u1").segment("media");
    expect(await media.options("labels")).toEqual({ items: [{ value: "work" }, { value: "home", label: "Home" }], source: "shipped", fetchedAt: null, fallback: true, stale: true });
    expect((await media.options("contacts"))?.items).toEqual([{ value: { id: 1, name: "Ann" }, label: "Ann" }]);
  });
});

describe("values of a preference with an options function", () => {
  it("carries not_offered from the server, and checks only the type and the constraints against prefbase.json", async () => {
    const server = await world.server({ segments: media() });
    // The user chose comedy when the options offered it. They no longer do.
    server.setStored("media", "u1", "genres", ["comedy"]);
    const { logger, lines } = collectLogger();
    const state = await world.client(server, { definition: shipped(["drama"]), logger }).user("u1").segment<Media>("media").get();
    expect(state.values.genres).toEqual(["comedy"]);
    expect(state.sources.genres).toBe("user");
    expect(state.meta.genres).toEqual({ not_offered: true });
    // The SDK did not treat the fallback list as an enum.
    expect(lines).toEqual([]);
  });

  it("still replaces a value that breaks the type of prefbase.json", async () => {
    const server = await world.server({ segments: media() });
    server.setStored("media", "u1", "genres", ["drama", "western", "noir"]);
    const definition = shipped();
    const genres = definition.segments[0]?.preferences[0];
    if (genres === undefined) throw new Error("no genres in the shipped definition");
    genres.constraints = { maxItems: 2 };
    const state = await world.client(server, { definition, logger: collectLogger().logger }).user("u1").segment<Media>("media").get();
    expect(state.values.genres).toEqual([]);
    expect(state.sources.genres).toBe("incompatible");
  });

  it("rejects a write of a value that is not on offer with PrefbaseError not_offered", async () => {
    const server = await world.server({ segments: media() });
    const genres = world.client(server).user("u1").segment<Media>("media");
    const error = await genres.set({ genres: ["comedy"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrefbaseError);
    expect(error).toMatchObject({ status: 422, code: "not_offered", key: "genres", expected: "one of the options in the definitions" });
    expect((await genres.set({ genres: ["western"] })).values.genres).toEqual(["western"]);
  });
});
