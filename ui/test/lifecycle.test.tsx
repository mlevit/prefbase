import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { endOfDay } from "../src/definition.js";
import { error, fakeApi, ME, type Handler } from "./fake-api.js";

// The answers follow the server's shapes (GET /openapi.json): ProjectInfo, the admin definitions, the export file,
// the preference detail, the pending revision, the plan and the purge plan.

const DAY = 86_400_000;
const PROJECT = { id: "p1", key: "web", name: "Web app", description: null, state: "active", definitionVersion: 3, createdAt: 0, updatedAt: 0 };
const THEME_DEF = { type: "string", default: "light", constraints: { enum: ["light", "dark"] } };
const DEFS = {
  project: { key: "web", name: "Web app", description: null, definitionVersion: 3 },
  segments: [{ key: "display", scope: "user", position: 0, description: null, state: "active" }],
  preferences: [
    { segment: "display", scope: "user", key: "theme", state: "public", version: 1, definition: THEME_DEF },
    { segment: "display", scope: "user", key: "font_size", state: "public", version: 1, definition: { type: "int", default: 14 } },
  ],
};
const EXPORT = { project: "web", definition_version: 3, segments: [{ key: "display", scope: "user", preferences: [] }] };
const P = "/api/admin/projects/web";
const THEME = `${P}/segments/display/preferences/theme`;

function detail(over: Record<string, unknown> = {}) {
  return {
    segment: "display",
    scope: "user",
    key: "theme",
    state: "public",
    version: 1,
    definition: THEME_DEF,
    deprecated: null,
    retiredAt: null,
    pending: null,
    versions: [{ version: 1, definition: THEME_DEF, note: null, createdBy: "admin:admin", createdAt: 0, publishedBy: "admin:admin", publishedAt: 0 }],
    aliases: [],
    usage: { lastReadAt: null, readers: [] },
    ...over,
  };
}

function pending(cls: "safe" | "widening" | "migrating") {
  return {
    key: "theme",
    version: 2,
    definition: { ...THEME_DEF, constraints: { enum: ["light"] } },
    note: "Dark is gone",
    createdBy: "admin:admin",
    createdAt: 0,
    changes: [{ field: "constraints.enum", before: ["light", "dark"], after: ["light"] }],
    class: cls,
    reasons: [`${cls}: enum narrowed: dark removed`],
    impact: {
      key: "theme",
      class: cls,
      reasons: [],
      stored: { users: 3, project: 0 },
      failing: 1,
      followingDefault: 5,
      samples: [{ before: '"dark"', after: '"light"', fits: false }],
      readers: ["web-app"],
    },
    converters: cls === "migrating" ? ["map", "default"] : [],
    converter: null,
  };
}

/** The routes every project screen reads. `extra` adds or replaces routes. */
function routes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /api/admin/me": () => [200, ME],
    [`GET ${P}`]: () => [200, PROJECT],
    [`GET ${P}/definitions`]: () => [200, DEFS],
    [`GET ${P}/definition`]: () => [200, EXPORT],
    [`GET ${P}/usage?quietDays=30`]: () => [200, { quietDays: 30, readyToRetire: [] }],
    [`GET ${THEME}/migrations`]: () => [200, { migrations: [] }],
    ...extra,
  };
}

function at(path: string) {
  history.replaceState(null, "", path);
  return render(<App />);
}

async function confirm(name: string) {
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.setup().click(within(dialog).getByRole("button", { name }));
}

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(() => vi.unstubAllGlobals());

describe("the preference page", () => {
  const header = async () => {
    await screen.findByRole("heading", { name: "Versions" });
    const names = ["Publish", "Edit", "Rename", "Deprecate", "Replace", "Restore", "Retire"];
    return names.filter((name) => screen.queryByRole("button", { name }) !== null);
  };

  it.each([
    ["draft", {}, ["Publish", "Edit", "Rename"]],
    ["public", {}, ["Edit", "Rename", "Deprecate", "Replace"]],
    ["deprecated", { deprecated: { since: 0, sunset: null, replacedBy: null } }, ["Edit", "Rename", "Restore", "Retire"]],
    ["retired", { retiredAt: Date.now() - DAY }, ["Restore"]],
    ["retired", { retiredAt: Date.now() - 100 * DAY }, []],
  ])("offers only the moves a %s preference allows", async (state, over, expected) => {
    fakeApi(routes({ [`GET ${THEME}`]: () => [200, detail({ state, ...over })] }));
    at("/projects/web/preferences/display/theme");
    expect(await header()).toEqual(expected);
  });

  it("changes a draft in place, and discards it only after its key is typed", async () => {
    const draft = detail({ state: "draft", versions: [] });
    const api = fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, draft],
        [`PATCH ${THEME}`]: () => [200, { key: "theme", state: "draft", version: 1, definition: { ...THEME_DEF, default: "dark" }, changes: [] }],
        [`DELETE ${THEME}`]: () => [200, { segment: "display", key: "theme", type: "string", versions: 1 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = await screen.findByRole("dialog", { name: "Edit theme" });
    expect(within(sheet).getByText("Saving changes the draft. Nothing reads a draft yet.")).toBeInTheDocument();
    await user.selectOptions(within(sheet).getByLabelText(/^Default value/), "dark");
    await user.click(within(sheet).getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Draft theme saved")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `PATCH ${THEME}`).map((c) => c.body)).toEqual([{ patch: { default: "dark" } }]);
    expect(api.calls.some((c) => c.key === `POST ${THEME}/revision`)).toBe(false);

    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Discard the draft theme?" });
    expect(within(dialog).getByText("This deletes the draft. Nothing is using it. You cannot undo this.")).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Type theme to confirm"), "them{Enter}");
    expect(api.calls.some((c) => c.key === `DELETE ${THEME}`)).toBe(false);
    await user.type(within(dialog).getByLabelText("Type theme to confirm"), "e{Enter}");
    expect(await screen.findByText("Draft theme discarded")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `DELETE ${THEME}`).map((c) => c.body)).toEqual([{ confirm: "theme" }]);
    // The Preferences tab is the project's first tab.
    expect(window.location.pathname).toBe("/projects/web");
  });

  it("offers nothing in a retired project, and says why", async () => {
    fakeApi(routes({ [`GET ${P}`]: () => [200, { ...PROJECT, state: "retired" }], [`GET ${THEME}`]: () => [200, detail()] }));
    at("/projects/web/preferences/display/theme");
    expect(await header()).toEqual([]);
    expect(screen.getByText("The project or the segment is retired, so this preference is read-only.")).toBeInTheDocument();
  });

  it("saves only the changed fields as a revision, then shows its class and impact before Publish", async () => {
    let current = detail();
    const api = fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, current],
        [`POST ${THEME}/revision`]: () => {
          current = detail({ pending: pending("widening") });
          return [201, pending("widening")];
        },
        [`POST ${THEME}/revision/publish`]: () => [200, { key: "theme", version: 2, class: "widening", reasons: [], definitionVersion: 4 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = await screen.findByRole("dialog", { name: "Edit theme" });
    expect(within(sheet).getByLabelText(/^Allowed values/)).toHaveValue("light\ndark");
    await user.type(within(sheet).getByLabelText(/^Description/), "The colour scheme");
    await user.type(within(sheet).getByLabelText(/^Note/), "Say what it does");
    await user.click(within(sheet).getByRole("button", { name: "Save revision" }));

    expect(await screen.findByText("Pending revision: version 2")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `POST ${THEME}/revision`)?.body).toEqual({ patch: { description: "The colour scheme" }, note: "Say what it does" });
    expect(screen.getByText("Widening")).toBeInTheDocument();
    expect(screen.getByText("1 would fail and fall back to the default")).toBeInTheDocument();
    expect(screen.getByText('"dark"')).toBeInTheDocument();
    expect(screen.getByText("web-app")).toBeInTheDocument();

    current = detail({ version: 2 });
    await user.click(screen.getByRole("button", { name: "Publish" }));
    await confirm("Publish");
    expect(await screen.findByText("theme version 2 is published")).toBeInTheDocument();
  });

  it("tells the admin when nothing changed, and sends nothing", async () => {
    const api = fakeApi(routes({ [`GET ${THEME}`]: () => [200, detail()] }));
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = await screen.findByRole("dialog", { name: "Edit theme" });
    await user.click(within(sheet).getByRole("button", { name: "Save revision" }));
    expect(await within(sheet).findByText("Nothing changed. Change a field, then save.")).toBeInTheDocument();
    expect(api.calls.some((c) => c.key.startsWith("POST"))).toBe(false);
  });

  it("offers Migrate values instead of Publish for a migrating revision, and discards it", async () => {
    let current = detail({ pending: pending("migrating") });
    const api = fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, current],
        [`DELETE ${THEME}/revision`]: () => {
          current = detail();
          return [204];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    expect(await screen.findByRole("button", { name: "Migrate values" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    expect(screen.getByText("migrating: enum narrowed: dark removed")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Discard" }));
    await confirm("Discard");
    expect(await screen.findByText("Revision discarded")).toBeInTheDocument();
    expect(api.calls.map((c) => c.key)).toContain(`DELETE ${THEME}/revision`);
    await waitFor(() => expect(screen.queryByText("Pending revision: version 2")).not.toBeInTheDocument());
  });

  it("migrates after a dry run: a change clears the dry run, and the confirm sends its converter and plan hash", async () => {
    let current = detail({ pending: pending("migrating") });
    const converter = { kind: "map", onFail: "default", table: { dark: "light" } };
    const plan = {
      dryRun: true,
      key: "theme",
      fromVersion: 1,
      toVersion: 2,
      converter,
      counts: { total: 3, converted: 1, unchanged: 2, defaulted: 0, dropped: 0, failed: 0 },
      samples: [{ before: '"dark"', after: '"light"', outcome: "converted" }],
      planHash: "hash-1",
    };
    const api = fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, current],
        [`POST ${THEME}/revision/migrate`]: (body) => {
          if ((body as { confirm?: string }).confirm === undefined) return [200, plan];
          current = detail({ version: 2 });
          return [200, { ...plan, dryRun: false, runId: "r1", definitionVersion: 4 }];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Migrate values" }));
    const sheet = await screen.findByRole("dialog", { name: "Migrate the values of theme" });
    // Map fits a narrowed enum, and its table starts with the value the new version removes.
    expect(within(sheet).getByLabelText(/^Converter/)).toHaveValue("map");
    expect(within(sheet).getByLabelText("Old value 1")).toHaveValue("dark");
    await user.selectOptions(within(sheet).getByLabelText("New value 1"), "light");
    await user.click(within(sheet).getByRole("button", { name: "Dry run" }));
    expect(await within(sheet).findByText("hash-1")).toBeInTheDocument();

    await user.selectOptions(within(sheet).getByLabelText(/^If a value does not fit/), "drop");
    expect(within(sheet).queryByText("hash-1")).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Migrate" })).not.toBeInTheDocument();
    await user.selectOptions(within(sheet).getByLabelText(/^If a value does not fit/), "default");
    await user.click(within(sheet).getByRole("button", { name: "Dry run" }));
    await user.click(await within(sheet).findByRole("button", { name: "Migrate" }));
    await confirm("Migrate");
    expect(await within(sheet).findByRole("heading", { name: "Migration done" })).toBeInTheDocument();
    const sent = api.calls.filter((c) => c.key === `POST ${THEME}/revision/migrate`).map((c) => c.body);
    expect(sent).toEqual([{ converter }, { converter }, { converter, confirm: "hash-1" }]);
    // The page reads the preference again once the sheet closes.
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Pending revision: version 2")).not.toBeInTheDocument());
  });

  it("replaces with another preference after a dry run, and sends the same request with its plan hash", async () => {
    const plan = {
      dryRun: true,
      from: { segment: "display", key: "theme" },
      to: { segment: "display", key: "font_size" },
      converter: { kind: "default", onFail: "drop" },
      sunsetAt: endOfDay("2027-03-01"),
      counts: { total: 2, converted: 0, unchanged: 0, defaulted: 2, dropped: 0, failed: 0, skipped: 0 },
      samples: [],
      planHash: "hash-r",
    };
    const api = fakeApi(routes({ [`GET ${THEME}`]: () => [200, detail()], [`POST ${THEME}/replace`]: () => [200, plan] }));
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    const sheet = await screen.findByRole("dialog", { name: "Replace theme" });
    await user.click(within(sheet).getByRole("button", { name: "Dry run" }));
    expect(await within(sheet).findByText("Choose the preference that takes over.")).toBeInTheDocument();
    expect(api.calls.some((c) => c.key.startsWith("POST"))).toBe(false);

    await user.selectOptions(within(sheet).getByLabelText(/^Replace with/), "display/font_size");
    fireEvent.change(within(sheet).getByLabelText(/^Sunset date/), { target: { value: "2027-03-01" } });
    await user.click(within(sheet).getByRole("button", { name: "Dry run" }));
    await user.click(await within(sheet).findByRole("button", { name: "Replace" }));
    await confirm("Replace");
    expect(await within(sheet).findByRole("heading", { name: "Replaced" })).toBeInTheDocument();
    const request = { by: { segment: "display", key: "font_size" }, converter: { kind: "default", onFail: "drop" }, sunsetAt: endOfDay("2027-03-01") };
    expect(api.calls.filter((c) => c.key === `POST ${THEME}/replace`).map((c) => c.body)).toEqual([request, { ...request, confirm: "hash-r" }]);
  });

  it("deprecates with a sunset date and a replacement", async () => {
    const api = fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, detail()],
        [`POST ${THEME}/move`]: () => [200, { key: "theme", state: "deprecated", deprecatedAt: 1, sunsetAt: 2, replacedBy: null, retiredAt: null, definitionVersion: 4 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Deprecate" }));
    const sheet = await screen.findByRole("dialog", { name: "Deprecate theme" });
    fireEvent.change(within(sheet).getByLabelText(/^Sunset date/), { target: { value: "2027-03-01" } });
    // The replacement lists the project's other preferences, not this one.
    const replaced = within(sheet).getByLabelText(/^Replaced by/);
    expect(within(replaced).queryByRole("option", { name: "display/theme" })).not.toBeInTheDocument();
    await user.selectOptions(replaced, "display/font_size");
    await user.click(within(sheet).getByRole("button", { name: "Deprecate" }));

    expect(await screen.findByText("theme is deprecated")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `POST ${THEME}/move`)?.body).toEqual({
      to: "deprecated",
      sunsetAt: endOfDay("2027-03-01"),
      replacedBy: { segment: "display", key: "font_size" },
    });
  });

  it("shows a refused rename at the new key with its code, then renames and moves to the new address", async () => {
    let attempts = 0;
    const api = fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, detail()],
        [`GET ${P}/segments/display/preferences/colour`]: () => [200, detail({ key: "colour", aliases: [{ key: "theme", endsAt: null }] })],
        [`GET ${P}/segments/display/preferences/colour/migrations`]: () => [200, { migrations: [] }],
        [`POST ${THEME}/rename`]: () =>
          ++attempts === 1
            ? [409, error("key_in_use", "font_size: a preference with the new key already exists", "choose another key", { key: "font_size" })]
            : [200, { key: "colour", alias: { key: "theme", endsAt: null }, definitionVersion: 4 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Rename" }));
    const sheet = await screen.findByRole("dialog", { name: "Rename theme" });
    const newKey = within(sheet).getByLabelText(/^New key/);
    await user.type(newKey, "font_size");
    await user.click(within(sheet).getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(newKey).toHaveAttribute("aria-invalid", "true"));
    expect(newKey).toHaveAccessibleDescription(/A preference with the new key already exists\. Choose another key\. Code: key_in_use\./);

    await user.clear(newKey);
    await user.type(newKey, "colour");
    await user.click(within(sheet).getByRole("button", { name: "Rename" }));
    expect(await screen.findByText("theme is now colour")).toBeInTheDocument();
    await waitFor(() => expect(location.pathname).toBe("/projects/web/preferences/display/colour"));
    expect(await screen.findByText("Until you remove it")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `POST ${THEME}/rename`).at(-1)?.body).toEqual({ newKey: "colour" });
  });
});

describe("old keys and errors on the preference page", () => {
  it("removes an old key after a confirm", async () => {
    let current = detail({ aliases: [{ key: "colour", endsAt: null }] });
    const api = fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, current],
        [`DELETE ${THEME}/aliases/colour`]: () => {
          current = detail();
          return [204];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Remove the old key colour" }));
    await confirm("Remove");
    expect(await screen.findByText("Old key colour removed")).toBeInTheDocument();
    expect(await screen.findByText("No old keys.")).toBeInTheDocument();
    expect(api.calls.map((c) => c.key)).toContain(`DELETE ${THEME}/aliases/colour`);
  });

  it("shows a failed read with the server's code and a retry", async () => {
    let fail = true;
    fakeApi(
      routes({
        [`GET ${THEME}`]: () => [200, detail()],
        [`GET ${P}/definitions`]: () => (fail ? [409, error("project_retired", "the project is retired", "nothing to list")] : [200, DEFS]),
      }),
    );
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    expect(await screen.findByText("project_retired")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Versions" })).toBeInTheDocument();
  });
});

describe("selects", () => {
  // jsdom has no layout, so this checks the contract: no native arrow, room on the right, and the drawn chevron.
  // The browser run measures the insets (13 px each side from the outer edge).
  it("draw their own chevron instead of the browser's arrow", async () => {
    fakeApi(routes({ [`GET ${THEME}`]: () => [200, detail()] }));
    const user = userEvent.setup();
    at("/projects/web/preferences/display/theme");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = await screen.findByRole("dialog", { name: "Edit theme" });
    await user.selectOptions(within(sheet).getByLabelText(/^Type/), "list");
    await user.selectOptions(within(sheet).getByLabelText(/^Each item is/), "object");
    const selects = within(sheet).getAllByRole("combobox");
    // Type, Each item is, and the type of field 1.
    expect(selects).toHaveLength(3);
    for (const select of selects) {
      expect(select).toHaveClass("appearance-none", "pr-9");
      expect(select.parentElement?.querySelector('[aria-hidden="true"] > svg')).not.toBeNull();
    }
  });
});

describe("the segment sheet", () => {
  const TWO = { ...DEFS, segments: [...DEFS.segments, { key: "site", scope: "project", position: 1, description: "Shared" }] };
  const EXPORT_TWO = { ...EXPORT, segments: [...EXPORT.segments, { key: "site", scope: "project", preferences: [] }] };

  it("sends only the changed place, and renames with an end date", async () => {
    const api = fakeApi(
      routes({
        [`GET ${P}/definitions`]: () => [200, TWO],
        [`GET ${P}/definition`]: () => [200, EXPORT_TWO],
        [`PATCH ${P}/segments/site`]: () => [200, { id: "s2", project: "web", key: "site", scope: "project", position: 0, description: "Shared", state: "active", retiredAt: null }],
        [`POST ${P}/segments/site/rename`]: () => [200, { key: "shared", alias: { key: "site", endsAt: null }, definitionVersion: 5 }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/web");
    await user.click(await screen.findByRole("button", { name: "Edit segment site" }));
    let sheet = await screen.findByRole("dialog", { name: "Segment site" });
    // Every preference of site is retired (it has none), so Retire shows. display has public ones, so it would not.
    expect(within(sheet).getByRole("button", { name: "Retire segment" })).toBeInTheDocument();
    await user.selectOptions(within(sheet).getByLabelText(/^Place in the list/), "0");
    await user.click(within(sheet).getByRole("button", { name: "Save details" }));
    expect(await screen.findByText("Segment site saved")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PATCH ${P}/segments/site`)?.body).toEqual({ position: 0 });

    await user.click(screen.getByRole("button", { name: "Edit segment site" }));
    sheet = await screen.findByRole("dialog", { name: "Segment site" });
    await user.type(within(sheet).getByLabelText(/^New key/), "shared");
    fireEvent.change(within(sheet).getByLabelText(/^Old key works until/), { target: { value: "2027-06-30" } });
    await user.click(within(sheet).getByRole("button", { name: "Rename segment" }));
    expect(await screen.findByText("Segment site is now shared")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `POST ${P}/segments/site/rename`)?.body).toEqual({ newKey: "shared", endsAt: endOfDay("2027-06-30") });
  });

  it("hides Retire while a preference of the segment is not retired", async () => {
    fakeApi(routes());
    const user = userEvent.setup();
    at("/projects/web");
    await user.click(await screen.findByRole("button", { name: "Edit segment display" }));
    const sheet = await screen.findByRole("dialog", { name: "Segment display" });
    expect(within(sheet).queryByRole("button", { name: "Retire segment" })).not.toBeInTheDocument();
    expect(within(sheet).getByText("Retire every preference in the segment first. Then you can retire the segment.")).toBeInTheDocument();
  });
});

describe("the definition import", () => {
  const FILE = { project: "web", definition_version: 3, segments: [] };
  const plan = (over: Record<string, unknown> = {}) => ({
    project: "web",
    definition_version: 3,
    expected_definition_version: 3,
    prune: false,
    force: false,
    createProject: false,
    items: [
      { target: "preference", action: "create", segment: "display", key: "density", state: "public" },
      { target: "preference", action: "revise", segment: "display", key: "theme", class: "widening", reasons: ["widening: enum widened: system added"], impact: { stored: { users: 3, project: 0 }, failing: 0 } },
      { target: "preference", action: "unchanged", segment: "display", key: "font_size", state: "public" },
    ],
    summary: { create: 1, unchanged: 1, revise: 1, move: 0, rename: 0, retire: 0, refused: 0, changes: 2, applicable: true },
    blocked: [],
    plan_hash: "hash-1",
    ...over,
  });

  async function openAndPaste() {
    const user = userEvent.setup();
    at("/projects/web/definition");
    await user.click(await screen.findByRole("button", { name: "Import file" }));
    const sheet = await screen.findByRole("dialog", { name: "Import a definition file" });
    await user.click(within(sheet).getByLabelText(/^Definition file/));
    await user.paste(JSON.stringify(FILE));
    return { user, sheet };
  }

  it("plans, groups the items, then applies with the plan hash and says how many changes", async () => {
    const api = fakeApi(
      routes({
        [`POST ${P}/definition/plan`]: () => [200, plan()],
        [`PUT ${P}/definition`]: () => [200, { project: "web", plan_hash: "hash-1", definition_version: 5, summary: plan().summary }],
      }),
    );
    const { user, sheet } = await openAndPaste();
    expect(within(sheet).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
    await user.click(within(sheet).getByRole("checkbox", { name: "Retire what the file leaves out" }));
    await user.click(within(sheet).getByRole("button", { name: "Plan" }));

    expect(await within(sheet).findByText("display/density")).toBeInTheDocument();
    expect(within(sheet).getByText("Widening")).toBeInTheDocument();
    expect(within(sheet).getByText("3 stored values, 0 would fail")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `POST ${P}/definition/plan`)?.body).toEqual({ definition: FILE, prune: true });

    await user.click(within(sheet).getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Apply 2 changes to web?");
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("Applied 2 changes")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PUT ${P}/definition`)?.body).toEqual({ definition: FILE, prune: true, plan_hash: "hash-1" });
  });

  it("shows a stale file in a banner, and Plan anyway sends force", async () => {
    const api = fakeApi(
      routes({
        [`POST ${P}/definition/plan`]: (body) =>
          (body as { force?: boolean }).force === true
            ? [200, plan({ force: true })]
            : [409, error("stale_definition", "the server is at definition_version 9, past the file's 3", "export the definition again, or plan with force")],
      }),
    );
    const { user, sheet } = await openAndPaste();
    await user.click(within(sheet).getByRole("button", { name: "Plan" }));
    expect(await within(sheet).findByText("The file is older than the server")).toBeInTheDocument();
    expect(within(sheet).getByText("Export the definition again, or plan with force.")).toBeInTheDocument();
    expect(within(sheet).getByText("stale_definition")).toBeInTheDocument();

    await user.click(within(sheet).getByRole("button", { name: "Plan anyway" }));
    expect(await within(sheet).findByText(/Planned with force/)).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `POST ${P}/definition/plan`).at(-1)?.body).toEqual({ definition: FILE, prune: false, force: true });
  });

  it("shows no Apply for a refused plan, and shows each refusal's code and hint", async () => {
    fakeApi(
      routes({
        [`POST ${P}/definition/plan`]: () => [
          200,
          plan({
            items: [{ target: "preference", action: "refused", segment: "display", key: "theme", code: "alias_live", status: 409, error: "theme: this key is a live alias", hint: "choose another key" }],
            summary: { create: 0, unchanged: 0, revise: 0, move: 0, rename: 0, retire: 0, refused: 1, changes: 1, applicable: false },
          }),
        ],
      }),
    );
    const { user, sheet } = await openAndPaste();
    await user.click(within(sheet).getByRole("button", { name: "Plan" }));
    expect(await within(sheet).findByText("alias_live")).toBeInTheDocument();
    expect(within(sheet).getByText("This key is a live alias.")).toBeInTheDocument();
    expect(within(sheet).getByText("Choose another key.")).toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
  });

  it("refuses text that is not JSON before it asks the server", async () => {
    const api = fakeApi(routes());
    const user = userEvent.setup();
    at("/projects/web/definition");
    await user.click(await screen.findByRole("button", { name: "Import file" }));
    const sheet = await screen.findByRole("dialog", { name: "Import a definition file" });
    await user.click(within(sheet).getByLabelText(/^Definition file/));
    await user.paste("not json");
    await user.click(within(sheet).getByRole("button", { name: "Plan" }));
    expect(await within(sheet).findByText("This is not valid JSON.")).toBeInTheDocument();
    expect(api.calls.some((c) => c.key.includes("/plan"))).toBe(false);
  });
});

describe("the project page", () => {
  it("lists what is ready to retire, and purges retired values after a preview", async () => {
    const api = fakeApi(
      routes({
        [`GET ${P}/usage?quietDays=30`]: () => [200, { quietDays: 30, readyToRetire: [{ segment: "display", key: "legacy", deprecatedAt: 0, lastReadAt: null }] }],
        [`POST ${P}/purge-retired`]: (body) => [
          200,
          { dryRun: (body as { confirm?: string }).confirm === undefined, olderThanDays: 90, preferences: [{ segment: "display", key: "old", values: 4 }], total: 4, planHash: "purge-1" },
        ],
      }),
    );
    const user = userEvent.setup();
    at("/projects/web");
    expect(await screen.findByRole("link", { name: "display/legacy" })).toHaveAttribute("href", "/projects/web/preferences/display/legacy");
    await user.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("display/old")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Purge 4 values" }));
    await confirm("Purge 4 values");
    expect(await screen.findByText("4 values purged")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `POST ${P}/purge-retired`).map((c) => c.body)).toEqual([{}, { confirm: "purge-1" }]);
  });

  it("shows a retired project as read-only", async () => {
    fakeApi(routes({ [`GET ${P}`]: () => [200, { ...PROJECT, state: "retired" }] }));
    at("/projects/web");
    expect(await screen.findByText("This project is retired")).toBeInTheDocument();
    await screen.findByRole("link", { name: "theme" });
    for (const name of ["Edit project", "New segment", "New preference", "Edit segment display"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
  });

  it("edits the project, and offers Retire only once every preference is retired", async () => {
    const api = fakeApi(routes({ [`PATCH ${P}`]: () => [200, { ...PROJECT, name: "Web" }] }));
    const user = userEvent.setup();
    at("/projects/web");
    await user.click(await screen.findByRole("button", { name: "Edit project" }));
    const sheet = await screen.findByRole("dialog", { name: "Edit project" });
    expect(within(sheet).queryByRole("button", { name: "Retire project" })).not.toBeInTheDocument();
    expect(within(sheet).getByText("Retire every preference first. Then you can retire the project.")).toBeInTheDocument();
    const name = within(sheet).getByLabelText(/^Name/);
    await user.clear(name);
    await user.type(name, "Web");
    await user.click(within(sheet).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Project Web saved")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PATCH ${P}`)?.body).toEqual({ name: "Web" });
  });

  it("shows a retired segment with Restore only", async () => {
    const api = fakeApi(
      routes({
        [`GET ${P}/definitions`]: () => [
          200,
          { ...DEFS, segments: DEFS.segments.map((s) => ({ ...s, state: "retired" })), preferences: DEFS.preferences.map((p) => ({ ...p, state: "retired" })) },
        ],
        [`POST ${P}/segments/display/restore`]: () => [200, { id: "s1", project: "web", key: "display", scope: "user", position: 0, description: null, state: "active", retiredAt: null }],
      }),
    );
    const user = userEvent.setup();
    at("/projects/web");
    const heading = await screen.findByRole("heading", { name: "display" });
    expect(heading.parentElement).toHaveTextContent("Retired");
    expect(screen.queryByRole("button", { name: "New preference" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit segment display" }));
    const sheet = await screen.findByRole("dialog", { name: "Segment display" });
    expect(within(sheet).queryByRole("button", { name: "Rename segment" })).not.toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Restore segment" }));
    await confirm("Restore segment");
    expect(await screen.findByText("Segment display is restored")).toBeInTheDocument();
    expect(api.calls.map((c) => c.key)).toContain(`POST ${P}/segments/display/restore`);
  });
});
