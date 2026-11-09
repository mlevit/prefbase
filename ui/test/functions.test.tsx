import { render, screen, waitFor, within, type BoundFunctions, type queries } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { s } from "../src/strings.js";
import { error, fakeApi, ME, type Handler } from "./fake-api.js";

// The answers follow the server's shapes (GET /openapi.json): the admin definitions with `options`, the preference
// detail with `functions`, a test run, a refresh, and the values with `meta.not_offered`.

const P = "/api/admin/projects/media";
const PROJECT = { id: "p1", key: "media", name: "Media", description: null, state: "active", definitionVersion: 4, createdAt: 0, updatedAt: 0 };
const SOURCE = 'async function run(ctx) {\n  const r = await ctx.fetch("http://api.test/genres");\n  return r.json();\n}';
const GENRES_DEF = {
  type: "list",
  element: { type: "int" },
  default: [],
  functions: { options: { source: SOURCE, ttlSeconds: 3600, fallback: [{ value: 28, label: "Action" }, { value: 35, label: "Comedy" }] } },
};
const SIZE_DEF = { type: "string", default: "small", functions: { options: { source: SOURCE, ttlSeconds: 600, fallback: [{ value: "small" }, { value: "large", label: "Large" }] } } };
const OFFERED = { items: [{ value: 28, label: "Action" }, { value: 18, label: "Drama" }], source: "function", fetchedAt: Date.now() - 60_000, stale: false };
const DEFS = {
  project: { key: "media", name: "Media", description: null, definitionVersion: 4 },
  segments: [{ key: "catalog", scope: "project", position: 0, description: null, state: "active" }],
  preferences: [
    { segment: "catalog", scope: "project", key: "genres", state: "public", version: 1, definition: GENRES_DEF, options: OFFERED },
    { segment: "catalog", scope: "project", key: "size", state: "public", version: 1, definition: SIZE_DEF, options: { items: SIZE_DEF.functions.options.fallback, source: "fallback", fetchedAt: null, stale: false } },
    { segment: "catalog", scope: "project", key: "draft_genres", state: "draft", version: 1, definition: GENRES_DEF, options: { items: GENRES_DEF.functions.options.fallback, source: "fallback", fetchedAt: null, stale: false } },
  ],
};
const VALUES = `${P}/segments/catalog/values`;
const GENRES = `${P}/segments/catalog/preferences/genres`;
const STATUS = { source: "function", fetchedAt: Date.now() - 60_000, stale: false, error: null, sourceHash: "ab".repeat(32), ttlSeconds: 3600, lastRunAt: Date.now() - 60_000, durationMs: 42, errorCount: 0, nextRunAt: Date.now() + 3_540_000 };

function detail(over: Record<string, unknown> = {}) {
  return {
    segment: "catalog",
    scope: "project",
    key: "genres",
    state: "public",
    version: 1,
    definition: GENRES_DEF,
    deprecated: null,
    retiredAt: null,
    pending: null,
    versions: [{ version: 1, definition: GENRES_DEF, note: null, createdBy: "admin:admin", createdAt: 0, publishedBy: "admin:admin", publishedAt: 0 }],
    aliases: [],
    usage: { lastReadAt: null, readers: [] },
    functions: { options: STATUS },
    ...over,
  };
}

/** The values of the segment: genres holds 35 (Comedy), which the function no longer offers. */
function values(revision = 2) {
  return {
    values: { genres: [28, 35], size: "small" },
    sources: { genres: "project", size: "default" },
    meta: { genres: { not_offered: true } },
    revision,
  };
}

function routes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /api/admin/me": () => [200, ME],
    [`GET ${P}`]: () => [200, PROJECT],
    [`GET ${P}/definitions`]: () => [200, DEFS],
    [`GET ${P}/usage?quietDays=30`]: () => [200, { quietDays: 30, readyToRetire: [] }],
    [`GET ${VALUES}`]: () => [200, values()],
    [`GET ${GENRES}`]: () => [200, detail()],
    [`GET ${GENRES}/migrations`]: () => [200, { migrations: [] }],
    [`GET ${P}/segments/catalog/preferences/draft_genres/migrations`]: () => [200, { migrations: [] }],
    ...extra,
  };
}

function at(path: string) {
  history.replaceState(null, "", path);
  return render(<App />);
}

async function row(key: string) {
  const link = await screen.findByRole("link", { name: key });
  const li = link.closest("li");
  if (li === null) throw new Error(`no row for ${key}`);
  return within(li);
}

const passed = {
  kind: "options",
  ok: true,
  result: [
    { value: 28, label: "Action" },
    { value: 99, label: "Documentary" },
  ],
  error: null,
  logs: ["fetched 2 genres", "key [env:API_KEY]"],
  fetches: [{ method: "GET", host: "api.test", path: "/genres", status: 200, ms: 12, bytes: 64 }],
  durationMs: 31,
  cpuMs: 2,
  sourceHash: "cd".repeat(32),
};

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(() => vi.unstubAllGlobals());

describe("the options picker", () => {
  it("shows the options of a list as labelled checkboxes, keeps a stored item that is not on offer, and marks it", async () => {
    const api = fakeApi(routes({ [`PATCH ${VALUES}`]: () => [200, { ...values(3), values: { genres: [28, 18], size: "small" }, meta: {} }] }));
    const user = userEvent.setup();
    at("/projects/media");
    const genres = await row("genres");
    // The summary marks the stored value.
    expect(await genres.findByText("Not on offer")).toBeInTheDocument();
    expect(genres.getByText("The stored value is not one of the options on offer now. Apps still read it, but a new save of it is refused.")).toBeInTheDocument();

    await user.click(genres.getByRole("button", { name: "Edit value of genres" }));
    const group = genres.getByRole("group", { name: "Value of genres" });
    const boxes = within(group).getAllByRole("checkbox");
    expect(boxes.map((b) => b.closest("label")?.textContent)).toEqual(["35not on offer", "Action (28)", "Drama (18)"]);
    expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([true, true, false]);
    expect(group).toHaveAccessibleDescription(/The options on offer now, from the options function\./);

    // Untick the item that is not on offer, tick Drama, and save.
    await user.click(boxes[0] as HTMLElement);
    await user.click(within(group).getByRole("checkbox", { name: "Drama (18)" }));
    await user.click(genres.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("genres saved")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PATCH ${VALUES}`)?.body).toEqual({ set: { genres: [28, 18] }, ifRevision: 2 });
  });

  it("shows the server's not_offered refusal at the field when a stored item that is not on offer is saved again", async () => {
    fakeApi(
      routes({
        [`PATCH ${VALUES}`]: () => [
          422,
          error("not_offered", "genres: the value is not one of the options on offer", "read the project's definitions for the options of this preference, and send one of them", {
            key: "genres",
            expected: "one of the options in the definitions",
          }),
        ],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media");
    const genres = await row("genres");
    await user.click(await genres.findByRole("button", { name: "Edit value of genres" }));
    await user.click(genres.getByRole("button", { name: "Save" }));
    expect(await genres.findByText(/The value is not one of the options on offer\. Expected: one of the options in the definitions\./)).toBeInTheDocument();
  });

  it("shows the options of a scalar as a select with their labels, and says they are the fallback", async () => {
    const api = fakeApi(routes({ [`PATCH ${VALUES}`]: () => [200, { ...values(3), values: { genres: [28, 35], size: "large" } }] }));
    const user = userEvent.setup();
    at("/projects/media");
    const size = await row("size");
    await user.click(await size.findByRole("button", { name: "Edit value of size" }));
    const select = size.getByRole("combobox", { name: "Value of size" });
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["small", "Large (large)"]);
    expect(select).toHaveAccessibleDescription(/The fallback options: the options function has not run yet\./);
    await user.selectOptions(select, "large");
    await user.click(size.getByRole("button", { name: "Save" }));
    await screen.findByText("size saved");
    expect(api.calls.find((c) => c.key === `PATCH ${VALUES}`)?.body).toEqual({ set: { size: "large" }, ifRevision: 2 });
  });
});

describe("the pickers of a map, a list of objects and a bool", () => {
  const PEOPLE_DEF = {
    type: "list",
    element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } },
    default: [],
    functions: { options: { source: SOURCE, ttlSeconds: 3600, fallback: [{ value: { name: "Ann", age: 4 }, label: "Ann" }] } },
  };
  const CHANNELS_DEF = { type: "map", element: { type: "int" }, default: {}, functions: { options: { source: SOURCE, ttlSeconds: 3600, fallback: [{ value: "news" }] } } };
  const AUTOPLAY_DEF = { type: "bool", default: true, functions: { options: { source: SOURCE, ttlSeconds: 3600, fallback: [{ value: true }] } } };
  const offered = (items: unknown[]) => ({ items, source: "function", fetchedAt: Date.now() - 60_000, stale: false });
  const pref = (key: string, definition: unknown, items: unknown[]) => ({ segment: "catalog", scope: "project", key, state: "public", version: 1, definition, options: offered(items) });
  const DEFS2 = {
    ...DEFS,
    preferences: [
      ...DEFS.preferences,
      pref("people", PEOPLE_DEF, [{ value: { name: "Ann", age: 4 }, label: "Ann" }, { value: { name: "Bo", age: 2 } }]),
      pref("channels", CHANNELS_DEF, [{ value: "news", label: "News" }, { value: "sport", label: "Sport" }, { value: "films" }]),
      pref("autoplay", AUTOPLAY_DEF, [{ value: true }]),
    ],
  };
  // Ann is stored with her fields in another order (still on offer), Zed and the key "old" are no longer on offer.
  const stored = (over: Record<string, unknown> = {}) => ({
    values: { genres: [28], size: "small", people: [{ age: 4, name: "Ann" }, { name: "Zed" }], channels: { news: 3, old: 1 }, autoplay: true, ...over },
    sources: { genres: "project", size: "default", people: "project", channels: "project", autoplay: "project" },
    meta: { people: { not_offered: true }, channels: { not_offered: true } },
    revision: 2,
  });
  const routes2 = (values: Record<string, unknown> = stored()) => routes({ [`GET ${P}/definitions`]: () => [200, DEFS2], [`GET ${VALUES}`]: () => [200, values], [`PATCH ${VALUES}`]: () => [200, { ...values, revision: 3 }] });
  const patched = (api: ReturnType<typeof fakeApi>) => api.calls.filter((c) => c.key === `PATCH ${VALUES}`).map((c) => c.body);

  it("shows the objects on offer as checkboxes by label or preview, compares them by canonical JSON, and marks one no longer offered", async () => {
    const api = fakeApi(routes2());
    const user = userEvent.setup();
    at("/projects/media");
    const people = await row("people");
    await user.click(await people.findByRole("button", { name: "Edit value of people" }));
    const group = people.getByRole("group", { name: "Value of people" });
    const boxes = within(group).getAllByRole("checkbox");
    expect(boxes.map((b) => b.closest("label")?.textContent)).toEqual(["name: Zednot on offer", "Ann (name: Ann, age: 4)", "name: Bo, age: 2"]);
    expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([true, true, false]);
    await user.click(boxes[0] as HTMLElement);
    await user.click(within(group).getByRole("checkbox", { name: "name: Bo, age: 2" }));
    await user.click(people.getByRole("button", { name: "Save" }));
    await screen.findByText("people saved");
    expect(patched(api)).toEqual([{ set: { people: [{ name: "Ann", age: 4 }, { name: "Bo", age: 2 }] }, ifRevision: 2 }]);
  });

  it("edits a map's entries: keys from the options, a value of the element type per row, and the whole map on save", async () => {
    const api = fakeApi(routes2());
    const user = userEvent.setup();
    at("/projects/media");
    const channels = await row("channels");
    await user.click(await channels.findByRole("button", { name: "Edit value of channels" }));
    const group = within(channels.getByRole("group", { name: "Value of channels" }));
    const keyOptions = (n: number) => within(group.getByRole("combobox", { name: `Key of entry ${n}` })).getAllByRole("option").map((o) => o.textContent);
    // A key's select offers its own key and the keys no other row uses. The stored key "old" is marked.
    expect(keyOptions(1)).toEqual(["News (news)", "Sport (sport)", "films"]);
    expect(keyOptions(2)).toEqual(["old (not on offer)", "Sport (sport)", "films"]);
    expect(group.getByText("not on offer", { selector: "span" })).toBeInTheDocument();
    expect(group.getByRole("textbox", { name: "Value for news" })).toHaveValue("3");

    await user.click(group.getByRole("button", { name: "Remove entry old" }));
    await user.click(group.getByRole("button", { name: "Add entry" }));
    await user.click(group.getByRole("button", { name: "Add entry" }));
    // Every key on offer is used, so Add entry goes. A removed row gives its key back.
    expect(group.queryByRole("button", { name: "Add entry" })).not.toBeInTheDocument();
    await user.click(group.getByRole("button", { name: "Remove entry films" }));
    expect(group.getByRole("button", { name: "Add entry" })).toBeInTheDocument();
    await user.type(group.getByRole("textbox", { name: "Value for sport" }), "x");
    await user.click(channels.getByRole("button", { name: "Save" }));
    expect(await group.findByText("Enter a whole number.")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(group.getByRole("textbox", { name: "Value for sport" })));
    expect(patched(api)).toEqual([]);
    await user.clear(group.getByRole("textbox", { name: "Value for sport" }));
    await user.type(group.getByRole("textbox", { name: "Value for sport" }), "7");
    await user.click(channels.getByRole("button", { name: "Save" }));
    await screen.findByText("channels saved");
    expect(patched(api)).toEqual([{ set: { channels: { news: 3, sport: 7 } }, ifRevision: 2 }]);
  });

  it("shows a bool fixed when one value is on offer, and keeps a stored value that is not", async () => {
    const api = fakeApi(routes2());
    const user = userEvent.setup();
    at("/projects/media");
    const autoplay = await row("autoplay");
    await user.click(await autoplay.findByRole("button", { name: "Edit value of autoplay" }));
    const fixed = autoplay.getByRole("switch", { name: "Value of autoplay" });
    expect(fixed).toBeChecked();
    expect(fixed).toHaveAttribute("data-disabled");
    expect(fixed).toHaveAccessibleDescription(/^Only True is on offer now\./);
    await user.click(autoplay.getByRole("button", { name: "Save" }));
    await screen.findByText("autoplay saved");
    expect(patched(api)).toEqual([{ set: { autoplay: true }, ifRevision: 2 }]);
  });

  it("keeps a stored bool or scalar that is not on offer when the editor opens and saves", async () => {
    const values = stored({ autoplay: false, size: "huge" });
    const api = fakeApi(routes2({ ...values, sources: { ...values.sources, size: "project" }, meta: { ...values.meta, size: { not_offered: true } } }));
    const user = userEvent.setup();
    at("/projects/media");
    const autoplay = await row("autoplay");
    await user.click(await autoplay.findByRole("button", { name: "Edit value of autoplay" }));
    const kept = autoplay.getByRole("switch", { name: "Value of autoplay" });
    expect(kept).not.toBeChecked();
    expect(kept).not.toHaveAttribute("data-disabled");
    expect(kept).toHaveAccessibleDescription(/^The stored False is not on offer now\. Only True is\. Save keeps False, or switch to True\./);
    await user.click(autoplay.getByRole("button", { name: "Save" }));
    await screen.findByText("autoplay saved");
    // A scalar's select keeps the stored value first, marked.
    const size = await row("size");
    await user.click(size.getByRole("button", { name: "Edit value of size" }));
    expect(within(size.getByRole("combobox", { name: "Value of size" })).getAllByRole("option").map((o) => o.textContent)).toEqual(["huge (not on offer)", "small", "Large (large)"]);
    await user.click(size.getByRole("button", { name: "Save" }));
    await screen.findByText("size saved");
    expect(patched(api)).toEqual([
      { set: { autoplay: false }, ifRevision: 2 },
      { set: { size: "huge" }, ifRevision: 2 },
    ]);
  });
});

describe("the Functions card", () => {
  it("shows the status, the options on offer and the code, and refreshes now", async () => {
    let status: Record<string, unknown> = { ...STATUS, error: "timeout", errorCount: 2, stale: true, source: "function_error" };
    const api = fakeApi(
      routes({
        [`GET ${GENRES}`]: () => [200, detail({ functions: { options: status } })],
        [`POST ${GENRES}/functions/options/refresh`]: () => {
          status = STATUS;
          return [200, { kind: "options", ok: true, error: null, durationMs: 40, status }];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    const card = within((await screen.findByRole("heading", { name: "Functions" })).closest("section") as HTMLElement);
    expect(await card.findByText("Last run failed")).toBeInTheDocument();
    expect(card.getByText(/The last run failed with timeout: 2 failed runs since the last success\./)).toBeInTheDocument();
    expect(card.getByText("SHA-256 abababababab")).toBeInTheDocument();
    // A chip shows the value first, so a long label cut with an ellipsis never hides it.
    expect(card.getByText("28 · Action")).toBeInTheDocument();
    expect(card.getByText("18 · Drama")).toBeInTheDocument();
    // The code, with a line number per line.
    const code = card.getByRole("region", { name: "Code of the options function" });
    expect(code).toHaveTextContent('const r = await ctx.fetch("http://api.test/genres");');

    await user.click(card.getByRole("button", { name: "Refresh now: options function" }));
    expect(await screen.findByText("The options function ran")).toBeInTheDocument();
    expect(await card.findByText("Fresh")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `POST ${GENRES}/functions/options/refresh`)).toHaveLength(1);
  });

  it("shows a failed refresh in the card, with its code and hint, and no toast", async () => {
    fakeApi(
      routes({
        [`POST ${GENRES}/functions/options/refresh`]: () => [200, { kind: "options", ok: false, error: { code: "timeout" }, durationMs: 10_000, status: { ...STATUS, error: "timeout", errorCount: 1, stale: true } }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Refresh now: options function" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The run failed with timeout. Reads keep the last good result.");
    expect(alert).toHaveTextContent("The whole run took more than 10 seconds, fetches included.");
    expect(screen.queryByText("The options function ran")).not.toBeInTheDocument();
  });

  it("reads the value again after a refresh that changes the options, so a value no longer on offer shows its marker", async () => {
    let refreshed = false;
    const offered = () => (refreshed ? { ...OFFERED, fetchedAt: Date.now() } : { ...OFFERED, items: [...OFFERED.items, { value: 35, label: "Comedy" }] });
    const api = fakeApi(
      routes({
        [`GET ${P}/definitions`]: () => [200, { ...DEFS, preferences: DEFS.preferences.map((p) => (p.key === "genres" ? { ...p, options: offered() } : p)) }],
        [`GET ${VALUES}`]: () => [200, refreshed ? values() : { ...values(), meta: {} }],
        [`POST ${GENRES}/functions/options/refresh`]: () => {
          refreshed = true;
          return [200, { kind: "options", ok: true, error: null, durationMs: 40, status: STATUS }];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await screen.findByRole("heading", { name: "Functions" });
    await screen.findByRole("button", { name: "Edit value of genres" });
    expect(screen.queryByText("Not on offer")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Refresh now: options function" }));
    expect(await screen.findByText("Not on offer")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `GET ${VALUES}`).length).toBe(2);
  });

  it("tests the saved code: the result with its labels, the console lines and each fetch", async () => {
    const api = fakeApi(routes({ [`POST ${GENRES}/functions/test`]: () => [200, passed] }));
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Test the options function" }));
    expect(await screen.findByText("Passed")).toBeInTheDocument();
    expect(screen.getByText("2 options")).toBeInTheDocument();
    expect(screen.getByText("99 · Documentary")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Console: Options function" })).toHaveTextContent("key [env:API_KEY]");
    expect(screen.getByText("GET api.test/genres")).toBeInTheDocument();
    expect(screen.getByText("status 200, 12 ms, 64 bytes")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `POST ${GENRES}/functions/test`)?.body).toEqual({ kind: "options", source: SOURCE });
  });

  it("shows a failed run with its code and hint, and a refused fetch", async () => {
    fakeApi(
      routes({
        [`POST ${GENRES}/functions/test`]: () => [
          200,
          {
            ...passed,
            ok: false,
            result: undefined,
            error: { code: "fetch_refused", message: "ctx.fetch: the host evil.test is not allowed" },
            logs: [],
            fetches: [{ method: "GET", host: "evil.test", path: "/", status: null, ms: 0, bytes: 0, error: "the host is not allowed", refused: true }],
          },
        ],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Test the options function" }));
    expect(await screen.findByText("Failed")).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Ctx.fetch: the host evil.test is not allowed.");
    expect(alert).toHaveTextContent(/its host is not in the server's allowed hosts/);
    expect(alert).toHaveTextContent("fetch_refused");
    expect(screen.getByText(/Refused, not sent/)).toBeInTheDocument();
  });

  it("shows the server's refusal of a test run, such as a token's", async () => {
    fakeApi(
      routes({
        [`POST ${GENRES}/functions/test`]: () => [
          403,
          error("function_needs_session", "genres: function source can be defined, published or restored only by a signed-in admin, not by a token", "sign in to the admin UI", { key: "genres" }),
        ],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Test the options function" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("function_needs_session");
  });
});

describe("publishing function code", () => {
  const draft = () => detail({ key: "draft_genres", state: "draft", versions: [], functions: { options: { ...STATUS, source: "fallback", fetchedAt: null, lastRunAt: null } } });

  it("offers Publish, Test and no Refresh on a draft to a signed-in admin", async () => {
    fakeApi(routes({ [`GET ${P}/segments/catalog/preferences/draft_genres`]: () => [200, draft()] }));
    at("/projects/media/preferences/catalog/draft_genres");
    expect(await screen.findByRole("button", { name: "Publish" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test the options function" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh now: options function" })).not.toBeInTheDocument();
    expect(screen.getByText("A draft does not run. Test it here, then publish it.")).toBeInTheDocument();
  });

  it("hides Publish, Edit and Test from an admin token, and says why", async () => {
    fakeApi(
      routes({
        "GET /api/admin/me": () => [200, { method: "token", name: "ci", actor: "token:t1" }],
        [`GET ${P}/segments/catalog/preferences/draft_genres`]: () => [200, draft()],
      }),
    );
    at("/projects/media/preferences/catalog/draft_genres");
    expect(await screen.findByText(/This preference holds function code\. This admin token may not publish functions/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Test the options function" })).not.toBeInTheDocument();
    // The Rename and the Functions card stay.
    expect(screen.getByRole("button", { name: "Rename" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Functions" })).toBeInTheDocument();
  });

  it("offers Publish and Test to an admin token with the functions scope", async () => {
    fakeApi(
      routes({
        "GET /api/admin/me": () => [200, { method: "token", name: "deploy", actor: "token:t2", functions: true }],
        [`GET ${P}/segments/catalog/preferences/draft_genres`]: () => [200, draft()],
      }),
    );
    at("/projects/media/preferences/catalog/draft_genres");
    expect(await screen.findByRole("button", { name: "Publish" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test the options function" })).toBeInTheDocument();
    expect(screen.queryByText(/This admin token may not publish functions/)).not.toBeInTheDocument();
  });

  it("hides a draft's Publish on its row from an admin token, with a line that says why", async () => {
    fakeApi(routes({ "GET /api/admin/me": () => [200, { method: "token", name: "ci", actor: "token:t1" }] }));
    at("/projects/media");
    const drafted = await row("draft_genres");
    expect(drafted.getByText("Publish needs an admin who signed in, or an admin token that may publish functions: it holds function code.")).toBeInTheDocument();
    expect(drafted.queryByRole("button", { name: "Publish draft_genres" })).not.toBeInTheDocument();
  });

  it("shows a signed-in admin the Publish of a draft with function code on its row", async () => {
    fakeApi(routes());
    at("/projects/media");
    const drafted = await row("draft_genres");
    expect(drafted.getByRole("button", { name: "Publish draft_genres" })).toBeInTheDocument();
  });
});

describe("the function editor in the preference form", () => {
  it("edits the code with line numbers, tests the edited code and replaces the fallback with its result, then saves only the functions", async () => {
    const api = fakeApi(
      routes({
        [`POST ${GENRES}/functions/test`]: () => [200, passed],
        [`POST ${GENRES}/revision`]: () => [201, { version: 2 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    // The function replaces the fixed list: its code shows, the list does not. A list's options are its items.
    expect(within(sheet.getByRole("group", { name: /^Allowed items/ })).getByRole("radio", { name: "From a function" })).toBeChecked();
    expect(sheet.queryByRole("textbox", { name: /^Allowed items/ })).not.toBeInTheDocument();
    const code = await sheet.findByRole("textbox", { name: "Code of the options function" });
    expect(code).toHaveValue(SOURCE);
    // One number per line beside the code, and the code coloured under the text area.
    const box = code.parentElement?.parentElement as HTMLElement;
    const numbers = () => box.querySelector("[data-gutter]")?.textContent;
    expect(numbers()).toBe("1234");
    expect(box.querySelector("[data-highlight]")?.textContent).toBe(`${SOURCE}\n `);
    expect(box.querySelector("[data-highlight] .text-code-keyword")?.textContent).toBe("async");
    expect(box.querySelector("[data-highlight] .text-code-string")?.textContent).toBe('"http://api.test/genres"');
    await user.click(code);
    // Blank lines typed at the end go when the box loses focus.
    await user.keyboard("{Control>}{End}{/Control}{Enter}// checked{Enter}{Enter}");
    expect(numbers()).toBe("1234567");
    await user.tab();
    expect(code).toHaveValue(`${SOURCE}\n// checked`);
    expect(numbers()).toBe("12345");

    await user.click(sheet.getByRole("button", { name: "Test the options function" }));
    expect(await sheet.findByText("Passed")).toBeInTheDocument();
    // The test carries the form's definition, so the server checks the result against what is on screen.
    expect(api.calls.find((c) => c.key === `POST ${GENRES}/functions/test`)?.body).toEqual({
      kind: "options",
      source: `${SOURCE}\n// checked`,
      definition: { ...GENRES_DEF, functions: { options: { ...GENRES_DEF.functions.options, source: `${SOURCE}\n// checked` } } },
    });
    expect(sheet.getByText(/Checked against the values in this form\./)).toBeInTheDocument();
    // The fallback is closed under "If the function fails", with its count. A result that differs offers Replace.
    const fallback = sheet.getByText("If the function fails").closest("details") as HTMLElement;
    expect(fallback).not.toHaveAttribute("open");
    expect(within(fallback).getByText("2 options")).toBeInTheDocument();
    await user.click(sheet.getByRole("button", { name: "Replace with this result" }));
    expect(sheet.getByText("The fallback list now holds these options. Save to keep them.")).toBeInTheDocument();
    expect(sheet.queryByRole("button", { name: "Replace with this result" })).not.toBeInTheDocument();
    await user.click(sheet.getByText("If the function fails"));
    expect(fallback).toHaveAttribute("open");
    expect(sheet.getByRole("textbox", { name: "Value of option 2" })).toHaveValue("99");
    expect(sheet.getByRole("textbox", { name: "Label of option 2" })).toHaveValue("Documentary");

    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === `POST ${GENRES}/revision`)).toBe(true));
    expect(api.calls.find((c) => c.key === `POST ${GENRES}/revision`)?.body).toEqual({
      patch: {
        functions: {
          options: {
            source: `${SOURCE}\n// checked`,
            ttlSeconds: 3600,
            fallback: [
              { value: 28, label: "Action" },
              { value: 99, label: "Documentary" },
            ],
          },
        },
      },
    });
  });

  it("tests a default function against the form: a null is refused until Can be empty is turned on, saved or not", async () => {
    const NULL_SOURCE = "async function run(ctx) {\n  return null;\n}";
    const FLAG = `${P}/segments/catalog/preferences/auto_rca`;
    const FLAG_DEF = { type: "bool", default: false, functions: { default: { source: NULL_SOURCE, ttlSeconds: 3600 } } };
    const refused = {
      ...passed,
      kind: "default",
      ok: false,
      result: undefined,
      error: {
        code: "invalid_result",
        message: "the function returned null, but this preference does not allow null",
        hint: "turn on Can be empty (null) for this preference and save, or return a value",
      },
      logs: [],
      fetches: [],
    };
    // The fake server decides as the real one does: by the definition in the body.
    const answer: Handler = (body) => [200, (body as { definition?: { nullable?: boolean } }).definition?.nullable === true ? { ...refused, ok: true, result: null, error: null } : refused];
    const api = fakeApi(
      routes({
        [`GET ${FLAG}`]: () => [200, detail({ key: "auto_rca", definition: FLAG_DEF, functions: { default: STATUS } })],
        [`GET ${FLAG}/migrations`]: () => [200, { migrations: [] }],
        [`POST ${FLAG}/functions/test`]: answer,
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/auto_rca");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    const bodies = () => api.calls.filter((c) => c.key === `POST ${FLAG}/functions/test`).map((c) => c.body as { definition: Record<string, unknown> });

    await user.click(await sheet.findByRole("button", { name: "Test the default function" }));
    const alert = await sheet.findByRole("alert");
    expect(alert).toHaveTextContent("The function returned null, but this preference does not allow null.");
    expect(alert).toHaveTextContent("turn on Can be empty (null) for this preference and save, or return a value");
    expect(alert).toHaveTextContent("invalid_result");
    expect(bodies()[0]?.definition).toEqual(FLAG_DEF);

    // Nothing is saved: the switch alone changes what the next test sends, and the same code passes.
    await user.click(sheet.getByRole("switch", { name: "Can be empty (null)" }));
    await user.click(sheet.getByRole("button", { name: "Test the default function" }));
    expect(await sheet.findByText("Passed")).toBeInTheDocument();
    expect(bodies()[1]?.definition).toEqual({ ...FLAG_DEF, nullable: true });
    expect(api.calls.some((c) => c.key === `POST ${FLAG}/revision`)).toBe(false);
  });

  it("sends no test run for a form that does not parse, and shows the error at the field", async () => {
    const api = fakeApi(routes({ [`POST ${GENRES}/functions/test`]: () => [200, passed] }));
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    const ttl = await sheet.findByRole("textbox", { name: /Options stay fresh for/ });
    await user.clear(ttl);
    await user.type(ttl, "soon");
    await user.click(sheet.getByRole("button", { name: "Test the options function" }));
    expect(await sheet.findByText("Enter a whole number.")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(ttl));
    expect(api.calls.some((c) => c.key === `POST ${GENRES}/functions/test`)).toBe(false);
    expect(sheet.queryByText("Passed")).not.toBeInTheDocument();
  });

  it("creates a draft with an options function: the fixed list becomes the fallback, and no enum is sent", async () => {
    const api = fakeApi(routes({ [`POST ${P}/segments/catalog/preferences`]: () => [201, {}] }));
    const user = userEvent.setup();
    at("/projects/media");
    await user.click(await screen.findByRole("button", { name: "New preference" }));
    const sheet = within(await screen.findByRole("dialog"));
    await user.type(sheet.getByRole("textbox", { name: "Key" }), "mood");
    const allowed = within(sheet.getByRole("group", { name: /^Allowed values/ }));
    expect(allowed.getByRole("radio", { name: "Fixed list" })).toBeChecked();
    await user.type(sheet.getByRole("textbox", { name: /^Allowed values/ }), "calm\nbusy");
    await user.click(allowed.getByRole("radio", { name: "From a function" }));
    expect(await sheet.findByRole("textbox", { name: "Code of the options function" })).toHaveValue(
      "async function run(ctx) {\n  // Return the allowed values: a list of values, or of { value, label }.\n  return [];\n}",
    );
    expect(sheet.queryByRole("textbox", { name: /^Allowed values/ })).not.toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Test the options function" })).toBeInTheDocument();
    // A Test can fill the fallback here too, so its section starts closed, as in the Edit sheet, with the fixed values in it.
    expect(sheet.getByText("If the function fails").closest("details")).not.toHaveAttribute("open");
    await user.click(sheet.getByText("If the function fails"));
    expect(sheet.getByRole("textbox", { name: "Value of option 1" })).toHaveValue("calm");
    expect(sheet.getByRole("textbox", { name: "Value of option 2" })).toHaveValue("busy");

    await user.type(sheet.getByRole("textbox", { name: "Default value" }), "calm");
    await user.type(sheet.getByRole("textbox", { name: "Label of option 2" }), "Busy day");
    await user.type(sheet.getByRole("textbox", { name: /Options stay fresh for/ }), "120");
    await user.click(sheet.getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === `POST ${P}/segments/catalog/preferences`)).toBe(true));
    expect(api.calls.find((c) => c.key === `POST ${P}/segments/catalog/preferences`)?.body).toEqual({
      key: "mood",
      definition: {
        type: "string",
        default: "calm",
        functions: {
          options: {
            source: "async function run(ctx) {\n  // Return the allowed values: a list of values, or of { value, label }.\n  return [];\n}",
            ttlSeconds: 120,
            fallback: [{ value: "calm" }, { value: "busy", label: "Busy day" }],
          },
        },
      },
    });
  });

  it("tests the code in the New sheet before the draft exists: no key sends nothing, then the run goes to the segment and fills the fallback", async () => {
    const NEW_TEST = `POST ${P}/segments/catalog/functions/test`;
    const CREATE = `POST ${P}/segments/catalog/preferences`;
    const api = fakeApi(routes({ [NEW_TEST]: () => [200, passed], [CREATE]: () => [201, {}] }));
    const user = userEvent.setup();
    at("/projects/media");
    await user.click(await screen.findByRole("button", { name: "New preference" }));
    const sheet = within(await screen.findByRole("dialog"));
    await user.selectOptions(sheet.getByRole("combobox", { name: "Type" }), "list");
    await user.selectOptions(sheet.getByRole("combobox", { name: "Each item is" }), "int");
    await user.click(within(sheet.getByRole("group", { name: /^Allowed items/ })).getByRole("radio", { name: "From a function" }));
    await sheet.findByRole("textbox", { name: "Code of the options function" });
    const testButton = sheet.getByRole("button", { name: "Test the options function" });
    const key = sheet.getByRole("textbox", { name: "Key" });

    // No key, then a key the server refuses: each shows at the key field, which gets the focus, and nothing is sent.
    await user.click(testButton);
    expect(await sheet.findByText("Enter the key first. A test needs it.")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(key));
    await user.type(key, "Genres");
    await user.click(testButton);
    expect(await sheet.findByText(/^Use 1 to 64 lowercase letters/)).toBeInTheDocument();
    expect(api.calls.some((c) => c.key === NEW_TEST)).toBe(false);

    // The run goes to the segment with the typed key and the form's definition, and fills the empty fallback.
    await user.clear(key);
    await user.type(key, "genres2");
    await user.click(testButton);
    expect(await sheet.findByText("The fallback list now holds these options. Save to keep them.")).toBeInTheDocument();
    expect(sheet.queryByText(/^Use 1 to 64 lowercase letters/)).not.toBeInTheDocument();
    const template = s.functions.template.options("text");
    expect(api.calls.find((c) => c.key === NEW_TEST)?.body).toEqual({ key: "genres2", kind: "options", source: template, definition: { type: "list", element: { type: "int" }, default: [] } });
    await user.click(sheet.getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === CREATE)).toBe(true));
    expect(api.calls.find((c) => c.key === CREATE)?.body).toEqual({
      key: "genres2",
      definition: {
        type: "list",
        element: { type: "int" },
        default: [],
        functions: { options: { source: template, fallback: [{ value: 28, label: "Action" }, { value: 99, label: "Documentary" }] } },
      },
    });
  });

  it("refuses an empty fallback before it sends, then shows a server refusal of the fallback at its rows", async () => {
    const api = fakeApi(
      routes({
        [`POST ${P}/segments/catalog/preferences`]: () => [
          422,
          error("invalid_definition", "mood: functions.options.fallback: option 0: the value is longer than maxLength", "use string values", { key: "mood" }),
        ],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media");
    await user.click(await screen.findByRole("button", { name: "New preference" }));
    const sheet = within(await screen.findByRole("dialog"));
    await user.type(sheet.getByRole("textbox", { name: "Key" }), "mood");
    await user.click(within(sheet.getByRole("group", { name: /^Allowed values/ })).getByRole("radio", { name: "From a function" }));
    await sheet.findByRole("textbox", { name: "Code of the options function" });
    await user.click(sheet.getByRole("button", { name: "Create draft" }));
    const group = sheet.getByRole("group", { name: "Fallback options" });
    expect(await within(group).findByRole("alert")).toHaveTextContent("Run Test first: a passing test fills in this list. Or add the options by hand.");
    await waitFor(() => expect(document.activeElement).toBe(sheet.getByRole("textbox", { name: "Value of option 1" })));
    expect(api.calls.some((c) => c.key === `POST ${P}/segments/catalog/preferences`)).toBe(false);

    await user.type(sheet.getByRole("textbox", { name: "Value of option 1" }), "calm");
    await user.click(sheet.getByRole("button", { name: "Create draft" }));
    expect(await within(group).findByText(/Functions\.options\.fallback: option 0: the value is longer than maxLength\./)).toBeInTheDocument();
  });

  it("shows both fixed-or-function choices on every type, the allowed values named by what an option is", async () => {
    fakeApi(routes());
    const user = userEvent.setup();
    at("/projects/media");
    await user.click(await screen.findByRole("button", { name: "New preference" }));
    const sheet = within(await screen.findByRole("dialog"));
    const type = sheet.getByRole("combobox", { name: "Type" });
    const radios = (group: RegExp) => within(sheet.getByRole("group", { name: group })).getAllByRole("radio").map((r) => r.closest("label")?.textContent);
    const kinds: [string, string | undefined, RegExp, string][] = [
      ["string", undefined, /^Allowed values/, "Fixed list"],
      ["int", undefined, /^Allowed values/, "Fixed list"],
      ["double", undefined, /^Allowed values/, "Fixed list"],
      // A bool, a list of objects and a map's keys have no fixed list, so their fixed choice is no limit.
      ["bool", undefined, /^Allowed values/, "Any value"],
      ["list", "int", /^Allowed items/, "Fixed list"],
      ["list", "object", /^Allowed items/, "Any item"],
      ["map", "string", /^Allowed keys/, "Any key"],
    ];
    for (const [t, element, allowed, fixed] of kinds) {
      await user.selectOptions(type, t);
      if (element !== undefined) await user.selectOptions(sheet.getByRole("combobox", { name: "Each item is" }), element);
      expect(radios(allowed)).toEqual([fixed, "From a function"]);
      expect(radios(/^Default value/)).toEqual(["Fixed value", "From a function"]);
    }
    // A map keeps its allowed entry values beside the keys, under a label of their own, with the function on too.
    expect(sheet.getByText("Allowed entry values", { selector: "label" })).not.toHaveClass("sr-only");
    await user.click(within(sheet.getByRole("group", { name: /^Allowed keys/ })).getByRole("radio", { name: "From a function" }));
    expect(await sheet.findByRole("textbox", { name: "Key of option 1" })).toBeInTheDocument();
    expect(sheet.getByRole("textbox", { name: /^Allowed entry values/ })).toBeInTheDocument();
    // A text: the legend names the part, so the fixed control's own label is for a screen reader.
    await user.selectOptions(type, "string");
    await user.click(within(sheet.getByRole("group", { name: /^Allowed values/ })).getByRole("radio", { name: "Fixed list" }));
    expect(sheet.getByText("Allowed values", { selector: "label" })).toHaveClass("sr-only");
  });

  it("edits the fallback of each kind: a bool's toggles, a map's keys and whole objects as JSON", async () => {
    const api = fakeApi(routes({ [`POST ${P}/segments/catalog/preferences`]: () => [201, {}] }));
    const user = userEvent.setup();
    at("/projects/media");
    await user.click(await screen.findByRole("button", { name: "New preference" }));
    const sheet = within(await screen.findByRole("dialog"));
    await user.type(sheet.getByRole("textbox", { name: "Key" }), "flag");
    const fromFunction = (group: RegExp) => user.click(within(sheet.getByRole("group", { name: group })).getByRole("radio", { name: "From a function" }));
    const created = () => api.calls.filter((c) => c.key === `POST ${P}/segments/catalog/preferences`).map((c) => (c.body as { definition: unknown }).definition);

    // A bool: True and False start on, so the default is on offer. With both off, the save names the fallback.
    await user.selectOptions(sheet.getByRole("combobox", { name: "Type" }), "bool");
    await fromFunction(/^Allowed values/);
    const on = await sheet.findByRole("switch", { name: "True" });
    expect(on).toBeChecked();
    expect(sheet.getByRole("switch", { name: "False" })).toBeChecked();
    await user.click(on);
    await user.click(sheet.getByRole("switch", { name: "False" }));
    await user.click(sheet.getByRole("button", { name: "Create draft" }));
    expect(await within(sheet.getByRole("group", { name: "Fallback options" })).findByRole("alert")).toHaveTextContent("Run Test first");
    await waitFor(() => expect(document.activeElement).toBe(sheet.getByRole("switch", { name: "True" })));
    await user.click(sheet.getByRole("switch", { name: "False" }));
    await user.type(sheet.getByRole("textbox", { name: "Label of False" }), "Never");
    await user.click(sheet.getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toEqual({ type: "bool", default: false, functions: { options: { source: s.functions.template.options("bool"), fallback: [{ value: false, label: "Never" }] } } });
  });

  it("creates a map whose keys come from a function, and a list of whole objects", async () => {
    const api = fakeApi(routes({ [`POST ${P}/segments/catalog/preferences`]: () => [201, {}] }));
    const user = userEvent.setup();
    at("/projects/media");
    const create = async (key: string, fill: (sheet: BoundFunctions<typeof queries>) => Promise<void>) => {
      await user.click(await screen.findByRole("button", { name: "New preference" }));
      const sheet = within(await screen.findByRole("dialog"));
      await user.type(sheet.getByRole("textbox", { name: "Key" }), key);
      await fill(sheet);
      await user.click(sheet.getByRole("button", { name: "Create draft" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    };
    await create("channels", async (sheet) => {
      await user.selectOptions(sheet.getByRole("combobox", { name: "Type" }), "map");
      await user.selectOptions(sheet.getByRole("combobox", { name: "Each item is" }), "bool");
      await user.click(within(sheet.getByRole("group", { name: /^Allowed keys/ })).getByRole("radio", { name: "From a function" }));
      await user.type(await sheet.findByRole("textbox", { name: "Key of option 1" }), "news");
      await user.type(sheet.getByRole("textbox", { name: "Label of option 1" }), "News");
    });
    await create("people", async (sheet) => {
      await user.selectOptions(sheet.getByRole("combobox", { name: "Type" }), "list");
      await user.selectOptions(sheet.getByRole("combobox", { name: "Each item is" }), "object");
      await user.type(sheet.getByRole("textbox", { name: "Field name 1" }), "name");
      await user.click(within(sheet.getByRole("group", { name: /^Allowed items/ })).getByRole("radio", { name: "From a function" }));
      const row = await sheet.findByRole("textbox", { name: "JSON of option 1" });
      // Typed JSON that is not an object names the fallback, and sends nothing.
      await user.type(row, "[[1]");
      await user.click(sheet.getByRole("button", { name: "Create draft" }));
      expect(await within(sheet.getByRole("group", { name: "Fallback options" })).findByRole("alert")).toHaveTextContent('Enter a JSON object, such as {"name": "Ann"}.');
      await user.clear(row);
      await user.type(row, '{{"name": "Ann"}');
    });
    const bodies = api.calls.filter((c) => c.key === `POST ${P}/segments/catalog/preferences`).map((c) => c.body);
    expect(bodies).toEqual([
      { key: "channels", definition: { type: "map", element: { type: "bool" }, default: {}, functions: { options: { source: s.functions.template.options("key"), fallback: [{ value: "news", label: "News" }] } } } },
      {
        key: "people",
        definition: {
          type: "list",
          element: { type: "object", fields: { name: { type: "string", required: true } } },
          default: [],
          functions: { options: { source: s.functions.template.options("object"), fallback: [{ value: { name: "Ann" } }] } },
        },
      },
    ]);
  });

  it("asks a list of objects for a Test, and a passing Test fills its fallback with whole objects", async () => {
    const PEOPLE = `${P}/segments/catalog/preferences/people`;
    const PEOPLE_DEF = { type: "list", element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } }, default: [] };
    const result = [{ value: { name: "Ann", age: 4 }, label: "Ann" }, { value: { name: "Bo", age: 2 } }];
    const api = fakeApi(
      routes({
        [`GET ${PEOPLE}`]: () => [200, detail({ key: "people", definition: PEOPLE_DEF, functions: undefined })],
        [`GET ${PEOPLE}/migrations`]: () => [200, { migrations: [] }],
        [`POST ${PEOPLE}/functions/test`]: () => [200, { ...passed, result }],
        [`POST ${PEOPLE}/revision`]: () => [201, { version: 2 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/people");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    await user.click(within(sheet.getByRole("group", { name: /^Allowed items/ })).getByRole("radio", { name: "From a function" }));
    await sheet.findByRole("textbox", { name: "Code of the options function" });
    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    expect(await within(sheet.getByRole("group", { name: "Fallback options" })).findByRole("alert")).toHaveTextContent("Run Test first");

    await user.click(sheet.getByRole("button", { name: "Test the options function" }));
    expect(await sheet.findByText("The fallback list now holds these options. Save to keep them.")).toBeInTheDocument();
    // The result shows each object by its label, or its fields in the definition's order.
    expect(sheet.getByText("Ann (name: Ann, age: 4)")).toBeInTheDocument();
    expect(sheet.getByText("name: Bo, age: 2")).toBeInTheDocument();
    expect(sheet.getByRole("textbox", { name: "JSON of option 1" })).toHaveValue('{"name":"Ann","age":4}');
    // A row typed with its fields in another order is still the same option: no Replace.
    await user.clear(sheet.getByRole("textbox", { name: "JSON of option 2" }));
    await user.type(sheet.getByRole("textbox", { name: "JSON of option 2" }), '{{ "age": 2, "name": "Bo" }');
    expect(sheet.queryByRole("button", { name: "Replace with this result" })).not.toBeInTheDocument();
    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === `POST ${PEOPLE}/revision`)).toBe(true));
    expect(api.calls.find((c) => c.key === `POST ${PEOPLE}/revision`)?.body).toEqual({
      patch: { functions: { options: { source: s.functions.template.options("object"), fallback: [{ value: { name: "Ann", age: 4 }, label: "Ann" }, { value: { age: 2, name: "Bo" } }] } } },
    });
  });

  it("switches a fixed list to a function: the fixed values become the fallback, and the patch drops the enum", async () => {
    const MOOD = `${P}/segments/catalog/preferences/mood`;
    const MOOD_DEF = { type: "string", default: "calm", constraints: { enum: ["calm", "busy"] } };
    const TEMPLATE = "async function run(ctx) {\n  // Return the allowed values: a list of values, or of { value, label }.\n  return [];\n}";
    const api = fakeApi(
      routes({
        [`GET ${MOOD}`]: () => [200, detail({ key: "mood", definition: MOOD_DEF, functions: undefined })],
        [`GET ${MOOD}/migrations`]: () => [200, { migrations: [] }],
        [`POST ${MOOD}/functions/test`]: () => [200, { ...passed, result: [{ value: "calm" }, { value: "focused", label: "Focused" }] }],
        [`POST ${MOOD}/revision`]: () => [201, { version: 2 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/mood");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByRole("textbox", { name: /^Allowed values/ })).toHaveValue("calm\nbusy");
    await user.click(within(sheet.getByRole("group", { name: /^Allowed values/ })).getByRole("radio", { name: "From a function" }));
    await sheet.findByRole("textbox", { name: "Code of the options function" });
    expect(sheet.queryByRole("textbox", { name: /^Allowed values/ })).not.toBeInTheDocument();
    expect(sheet.getByRole("textbox", { name: "Value of option 1" })).toHaveValue("calm");
    expect(sheet.getByRole("textbox", { name: "Value of option 2" })).toHaveValue("busy");

    // The test sends the form with no enum. Its result differs from the fallback, so nothing fills: Replace is offered.
    await user.click(sheet.getByRole("button", { name: "Test the options function" }));
    expect(await sheet.findByText("Passed")).toBeInTheDocument();
    const body = api.calls.find((c) => c.key === `POST ${MOOD}/functions/test`)?.body as { definition: Record<string, unknown> };
    expect(body.definition).toEqual({ type: "string", default: "calm", functions: { options: { source: TEMPLATE, fallback: [{ value: "calm" }, { value: "busy" }] } } });
    expect(sheet.getByRole("button", { name: "Replace with this result" })).toBeInTheDocument();
    expect(sheet.getByRole("textbox", { name: "Value of option 2" })).toHaveValue("busy");

    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === `POST ${MOOD}/revision`)).toBe(true));
    expect(api.calls.find((c) => c.key === `POST ${MOOD}/revision`)?.body).toEqual({
      patch: { constraints: null, functions: { options: { source: TEMPLATE, fallback: [{ value: "calm" }, { value: "busy" }] } } },
    });
  });

  it("switches a function back to a fixed list: the list starts from the fallback, and the patch removes the function", async () => {
    const api = fakeApi(routes({ [`POST ${GENRES}/revision`]: () => [201, { version: 2 }] }));
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    await sheet.findByRole("textbox", { name: "Code of the options function" });
    await user.click(within(sheet.getByRole("group", { name: /^Allowed items/ })).getByRole("radio", { name: "Fixed list" }));
    expect(sheet.getByRole("textbox", { name: /^Allowed items/ })).toHaveValue("28\n35");
    expect(sheet.queryByRole("textbox", { name: "Code of the options function" })).not.toBeInTheDocument();
    expect(sheet.queryByText("If the function fails")).not.toBeInTheDocument();
    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === `POST ${GENRES}/revision`)).toBe(true));
    // The definition had only the options function, so null removes it.
    expect(api.calls.find((c) => c.key === `POST ${GENRES}/revision`)?.body).toEqual({ patch: { constraints: { enum: [28, 35] }, functions: null } });
  });

  it("asks for a Test when the fallback is empty, and a passing Test fills it", async () => {
    const api = fakeApi(
      routes({
        [`POST ${GENRES}/functions/test`]: () => [200, passed],
        [`POST ${GENRES}/revision`]: () => [201, { version: 2 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/genres");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    await sheet.findByRole("textbox", { name: "Code of the options function" });
    await user.click(sheet.getByText("If the function fails"));
    await user.click(sheet.getByRole("button", { name: "Remove option 2" }));
    await user.clear(sheet.getByRole("textbox", { name: "Value of option 1" }));
    await user.clear(sheet.getByRole("textbox", { name: "Label of option 1" }));
    expect(sheet.getByText("Empty")).toBeInTheDocument();
    // Close it: the error opens it again, so the save can focus its row.
    await user.click(sheet.getByText("If the function fails"));
    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    const group = sheet.getByRole("group", { name: "Fallback options" });
    expect(await within(group).findByRole("alert")).toHaveTextContent("Run Test first: a passing test fills in this list. Or add the options by hand.");
    expect(sheet.getByText("If the function fails").closest("details")).toHaveAttribute("open");
    await waitFor(() => expect(document.activeElement).toBe(sheet.getByRole("textbox", { name: "Value of option 1" })));
    expect(api.calls.some((c) => c.key === `POST ${GENRES}/revision`)).toBe(false);

    // The test is what fills the list, so it runs: the definition leaves out the function that has no fallback yet.
    await user.click(sheet.getByRole("button", { name: "Test the options function" }));
    expect(await sheet.findByText("The fallback list now holds these options. Save to keep them.")).toBeInTheDocument();
    const body = api.calls.find((c) => c.key === `POST ${GENRES}/functions/test`)?.body as { definition: Record<string, unknown> };
    expect(body.definition).toEqual({ type: "list", element: { type: "int" }, default: [] });
    expect(sheet.getByRole("textbox", { name: "Value of option 2" })).toHaveValue("99");
    expect(sheet.queryByRole("button", { name: "Replace with this result" })).not.toBeInTheDocument();
    expect(within(group).queryByRole("alert")).not.toBeInTheDocument();

    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === `POST ${GENRES}/revision`)).toBe(true));
    expect(api.calls.find((c) => c.key === `POST ${GENRES}/revision`)?.body).toEqual({
      patch: { functions: { options: { source: SOURCE, ttlSeconds: 3600, fallback: [{ value: 28, label: "Action" }, { value: 99, label: "Documentary" }] } } },
    });
  });

  it("edits a bool's default to a function: the fixed value stays as what apps get when it fails, and the patch adds only that function", async () => {
    const FLAG = `${P}/segments/catalog/preferences/autoplay`;
    const FLAG_DEF = { type: "bool", default: true };
    const api = fakeApi(
      routes({
        [`GET ${FLAG}`]: () => [200, detail({ key: "autoplay", definition: FLAG_DEF, functions: undefined })],
        [`GET ${FLAG}/migrations`]: () => [200, { migrations: [] }],
        [`POST ${FLAG}/revision`]: () => [201, { version: 2 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/media/preferences/catalog/autoplay");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = within(await screen.findByRole("dialog"));
    // A bool has no fixed list: its allowed values are any value, or a function.
    expect(within(sheet.getByRole("group", { name: /^Allowed values/ })).getByRole("radio", { name: "Any value" })).toBeChecked();
    expect(sheet.getByRole("switch", { name: "On by default" })).toBeChecked();
    await user.click(within(sheet.getByRole("group", { name: "Default value" })).getByRole("radio", { name: "From a function" }));
    expect(await sheet.findByRole("textbox", { name: "Code of the default function" })).toHaveValue(
      "async function run(ctx) {\n  // Return the default value. ctx.options holds the options on offer, or null.\n  return null;\n}",
    );
    expect(sheet.getByRole("switch", { name: "Used if the function fails" })).toBeChecked();
    await user.click(sheet.getByRole("button", { name: "Save revision" }));
    await waitFor(() => expect(api.calls.some((c) => c.key === `POST ${FLAG}/revision`)).toBe(true));
    expect(api.calls.find((c) => c.key === `POST ${FLAG}/revision`)?.body).toEqual({
      patch: { functions: { default: { source: "async function run(ctx) {\n  // Return the default value. ctx.options holds the options on offer, or null.\n  return null;\n}" } } },
    });
  });

  it("tells an admin token that it cannot add function code, and shows the fixed controls alone", async () => {
    fakeApi(routes({ "GET /api/admin/me": () => [200, { method: "token", name: "ci", actor: "token:t1" }] }));
    const user = userEvent.setup();
    at("/projects/media");
    await user.click(await screen.findByRole("button", { name: "New preference" }));
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText(/Only an admin who signed in, or an admin token that may publish functions, can add or change function code\./)).toBeInTheDocument();
    expect(sheet.queryByRole("radio", { name: "From a function" })).not.toBeInTheDocument();
    expect(sheet.getByText("Allowed values", { selector: "label" })).not.toHaveClass("sr-only");
  });
});
