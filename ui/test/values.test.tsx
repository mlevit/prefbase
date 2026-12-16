import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { error, fakeApi, ME, type Handler } from "./fake-api.js";

// The answers follow the server's shapes (GET /openapi.json): the admin definitions and the values
// of a segment (the /api/v1 body, plus registered, firstSeenAt and lastSeenAt for a user).

const P = "/api/admin/projects/helm";
const PROJECT = { id: "p1", key: "helm", name: "Helm", description: null, state: "active", definitionVersion: 7, createdAt: 0, updatedAt: 0 };
const DEFS = {
  project: { key: "helm", name: "Helm", description: null, definitionVersion: 7 },
  segments: [
    { key: "supervisors", scope: "project", position: 0, description: null, state: "active" },
    { key: "ui", scope: "user", position: 1, description: null, state: "active" },
  ],
  preferences: [
    { segment: "supervisors", scope: "project", key: "pr_every", state: "public", version: 1, definition: { type: "int", default: 1, constraints: { enum: [1, 2, 5, 10] } } },
    { segment: "supervisors", scope: "project", key: "paused", state: "public", version: 1, definition: { type: "bool", default: false } },
    {
      segment: "supervisors",
      scope: "project",
      key: "issues_priority",
      state: "public",
      version: 1,
      definition: { type: "list", element: { type: "string" }, default: ["p0", "p1"], constraints: { enum: ["p0", "p1", "p2"], maxItems: 3 } },
    },
    { segment: "supervisors", scope: "project", key: "beta", state: "draft", version: 1, definition: { type: "bool", default: false } },
    { segment: "ui", scope: "user", key: "theme", state: "public", version: 1, definition: { type: "string", default: "system", constraints: { enum: ["system", "light", "dark"] } } },
    { segment: "ui", scope: "user", key: "motd", state: "public", version: 1, definition: { type: "string", nullable: true, default: null } },
  ],
};
const SUPERVISORS = `${P}/segments/supervisors/values`;
const ALICE = `${P}/users/alice/segments/ui/values`;

function supervisors(revision: number, over: Record<string, unknown> = {}) {
  return {
    values: { pr_every: 5, paused: false, issues_priority: ["p0", "p1", "p2"], ...over },
    sources: { pr_every: "project", paused: "default", issues_priority: "project" },
    meta: {},
    revision,
  };
}

function alice(over: Record<string, unknown> = {}) {
  return {
    values: { theme: "dark", motd: null },
    sources: { theme: "user", motd: "default" },
    meta: {},
    revision: 2,
    registered: true,
    firstSeenAt: Date.now() - 3 * 86_400_000,
    lastSeenAt: Date.now() - 60_000,
    ...over,
  };
}

function routes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /api/admin/me": () => [200, ME],
    [`GET ${P}`]: () => [200, PROJECT],
    [`GET ${P}/definitions`]: () => [200, DEFS],
    [`GET ${P}/usage?quietDays=30`]: () => [200, { quietDays: 30, readyToRetire: [] }],
    [`GET ${SUPERVISORS}`]: () => [200, supervisors(3)],
    [`GET ${P}/segments/supervisors/preferences/pr_every/migrations`]: () => [200, { migrations: [] }],
    ...extra,
  };
}

function at(path: string) {
  history.replaceState(null, "", path);
  return render(<App />);
}

/** The row of one preference in a list. */
async function row(key: string) {
  const link = await screen.findByRole("link", { name: key });
  const li = link.closest("li");
  if (li === null) throw new Error(`no row for ${key}`);
  return within(li);
}

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(() => vi.unstubAllGlobals());

describe("project-scope values on the Preferences tab", () => {
  it("shows each value beside its default, with Set or Default, and a list as chips", async () => {
    fakeApi(routes());
    at("/projects/helm");
    const prEvery = await row("pr_every");
    expect(await prEvery.findByText("Set")).toBeInTheDocument();
    expect(prEvery.getByText("5")).toBeInTheDocument();
    expect(prEvery.getByText("1")).toBeInTheDocument();
    const paused = await row("paused");
    expect(paused.getByText("Default")).toBeInTheDocument();
    const priority = await row("issues_priority");
    expect(priority.getAllByText(/^p[0-2]$/).map((el) => el.textContent)).toEqual(["p0", "p1", "p2"]);
    // A draft is not served: it shows its default and no Edit.
    const beta = await row("beta");
    expect(beta.queryByRole("button", { name: "Edit value of beta" })).not.toBeInTheDocument();
    // A user-scope segment says where its values are.
    expect(screen.getByRole("link", { name: "Users tab" })).toHaveAttribute("href", "/projects/helm/users");
  });

  it("saves an allowed value from a select with the revision it read, then shows the new value", async () => {
    let current = supervisors(3);
    const api = fakeApi(
      routes({
        [`GET ${SUPERVISORS}`]: () => [200, current],
        [`PATCH ${SUPERVISORS}`]: () => {
          current = supervisors(4, { pr_every: 10 });
          return [200, current];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/helm");
    const prEvery = await row("pr_every");
    await user.click(await prEvery.findByRole("button", { name: "Edit value of pr_every" }));
    const select = prEvery.getByLabelText("Value of pr_every");
    expect(document.activeElement).toBe(select);
    expect(prEvery.getByText("Apps pick up a change within their cache time.")).toBeInTheDocument();
    await user.selectOptions(select, "10");
    await user.click(prEvery.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("pr_every saved")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PATCH ${SUPERVISORS}`)?.body).toEqual({ set: { pr_every: 10 }, ifRevision: 3 });
    expect(await prEvery.findByText("10")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(prEvery.getByRole("button", { name: "Edit value of pr_every" })));
  });

  it("saves a bool from its switch and a list as JSON", async () => {
    const api = fakeApi(routes({ [`PATCH ${SUPERVISORS}`]: () => [200, supervisors(4)] }));
    const user = userEvent.setup();
    at("/projects/helm");
    const paused = await row("paused");
    await user.click(await paused.findByRole("button", { name: "Edit value of paused" }));
    await user.click(paused.getByRole("switch", { name: "Value of paused" }));
    await user.click(paused.getByRole("button", { name: "Save" }));
    await screen.findByText("paused saved");

    const priority = await row("issues_priority");
    await user.click(priority.getByRole("button", { name: "Edit value of issues_priority" }));
    const box = priority.getByLabelText("Value of issues_priority");
    expect(box).toHaveValue(JSON.stringify(["p0", "p1", "p2"], null, 2));
    // paste: type() would read [ and { as key names.
    await user.clear(box);
    await user.paste('["p2"]');
    await user.click(priority.getByRole("button", { name: "Save" }));
    await screen.findByText("issues_priority saved");

    expect(api.calls.filter((c) => c.key === `PATCH ${SUPERVISORS}`).map((c) => c.body)).toEqual([
      { set: { paused: true }, ifRevision: 3 },
      { set: { issues_priority: ["p2"] }, ifRevision: 3 },
    ]);
  });

  it("resets a stored value to its default after a confirm", async () => {
    const api = fakeApi(routes({ [`PATCH ${SUPERVISORS}`]: () => [200, supervisors(4, { pr_every: 1 })] }));
    const user = userEvent.setup();
    at("/projects/helm");
    const prEvery = await row("pr_every");
    await user.click(await prEvery.findByRole("button", { name: "Edit value of pr_every" }));
    await user.click(prEvery.getByRole("button", { name: "Reset to default" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Reset pr_every to its default?");
    expect(dialog).toHaveTextContent("Apps read the default, 1, within their cache time.");
    await user.click(within(dialog).getByRole("button", { name: "Reset to default" }));
    expect(await screen.findByText("pr_every is back to its default")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PATCH ${SUPERVISORS}`)?.body).toEqual({ unset: ["pr_every"], ifRevision: 3 });
  });

  it("says when the values changed elsewhere, reloads them, and saves with the new revision", async () => {
    let current = supervisors(3);
    let patches = 0;
    const api = fakeApi(
      routes({
        [`GET ${SUPERVISORS}`]: () => [200, current],
        [`PATCH ${SUPERVISORS}`]: () => {
          patches += 1;
          if (patches === 1) {
            // An app wrote between the read and this save.
            current = supervisors(4, { pr_every: 2 });
            return [412, error("revision_mismatch", "the segment changed since the revision the caller read", "read the segment again", { expected: "revision 4" })];
          }
          return [200, supervisors(5, { pr_every: 10 })];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/helm");
    const prEvery = await row("pr_every");
    await user.click(await prEvery.findByRole("button", { name: "Edit value of pr_every" }));
    await user.selectOptions(prEvery.getByLabelText("Value of pr_every"), "10");
    await user.click(prEvery.getByRole("button", { name: "Save" }));

    const banner = await prEvery.findByRole("alert");
    expect(banner).toHaveTextContent("Changed elsewhere");
    await user.click(within(banner).getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(prEvery.queryByText("Changed elsewhere")).not.toBeInTheDocument());
    // The editor stays open with the admin's choice.
    expect(prEvery.getByLabelText("Value of pr_every")).toHaveValue("10");
    await user.click(prEvery.getByRole("button", { name: "Save" }));
    await screen.findByText("pr_every saved");
    expect(api.calls.filter((c) => c.key === `PATCH ${SUPERVISORS}`).map((c) => c.body)).toEqual([
      { set: { pr_every: 10 }, ifRevision: 3 },
      { set: { pr_every: 10 }, ifRevision: 4 },
    ]);
  });

  it("shows a value the rules refuse at the field, and a failed read inside its segment only", async () => {
    fakeApi(
      routes({
        [`PATCH ${SUPERVISORS}`]: () => [422, error("too_many_items", "issues_priority: the list has too many items", "remove items", { key: "issues_priority", expected: "at most 3 items" })],
      }),
    );
    const user = userEvent.setup();
    at("/projects/helm");
    const priority = await row("issues_priority");
    await user.click(await priority.findByRole("button", { name: "Edit value of issues_priority" }));
    const box = priority.getByLabelText("Value of issues_priority");
    await user.clear(box);
    await user.paste('["p0","p1","p2","p0"]');
    await user.click(priority.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(box).toHaveAttribute("aria-invalid", "true"));
    expect(box).toHaveAccessibleDescription(/The list has too many items\. Expected: at most 3 items\. Remove items\. Code: too_many_items\./);

    // Text that is not JSON never reaches the server.
    await user.clear(box);
    await user.paste("[nope");
    await user.click(priority.getByRole("button", { name: "Save" }));
    expect(await priority.findByText("This is not valid JSON.")).toBeInTheDocument();
  });

  it("keeps the rows when the values do not load, with a retry", async () => {
    fakeApi(routes({ [`GET ${SUPERVISORS}`]: () => [404, error("segment_not_found", "the project has no segment with this key", "check the key")] }));
    at("/projects/helm");
    expect(await screen.findByText("The values did not load.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "pr_every" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("a user's values", () => {
  it("opens a user from the Users tab", async () => {
    fakeApi(routes({ [`GET ${P}/users?limit=50&offset=0`]: () => [200, { users: [{ userId: "alice", firstSeenAt: 0, lastSeenAt: 0 }], next: null }] }));
    at("/projects/helm/users");
    expect(await screen.findByRole("link", { name: "Open alice" })).toHaveAttribute("href", "/projects/helm/users/alice");
  });

  it("shows each value with its source and when an app saw the user, and edits one", async () => {
    let current = alice();
    const api = fakeApi(
      routes({
        [`GET ${ALICE}`]: () => [200, current],
        [`PATCH ${ALICE}`]: () => {
          current = alice({ values: { theme: "dark", motd: "hi" }, sources: { theme: "user", motd: "user" }, revision: 3 });
          return [200, current];
        },
      }),
    );
    const user = userEvent.setup();
    at("/projects/helm/users/alice");
    expect(await screen.findByRole("heading", { level: 1, name: "alice" })).toBeInTheDocument();
    expect(await screen.findByText("3 days ago")).toBeInTheDocument();
    const theme = await row("theme");
    expect(theme.getByText("Set")).toBeInTheDocument();
    const motd = await row("motd");
    expect(motd.getByText("Default")).toBeInTheDocument();

    await user.click(motd.getByRole("button", { name: "Edit value of motd" }));
    // A nullable value starts as empty (null): the text box shows once the switch is off.
    const empty = motd.getByRole("switch", { name: "Empty (null)" });
    expect(empty).toBeChecked();
    await user.click(empty);
    await user.type(motd.getByLabelText("Value of motd"), "hi");
    await user.click(motd.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("motd saved")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PATCH ${ALICE}`)?.body).toEqual({ set: { motd: "hi" }, ifRevision: 2 });
  });

  it("shows the defaults of a user no app has read, and offers no edit", async () => {
    fakeApi(
      routes({
        [`GET ${ALICE}`]: () => [200, alice({ values: { theme: "system", motd: null }, sources: { theme: "default", motd: "default" }, revision: 0, registered: false, firstSeenAt: null, lastSeenAt: null })],
      }),
    );
    at("/projects/helm/users/alice");
    expect(await screen.findByText("No app has read this user yet")).toBeInTheDocument();
    expect(screen.getByText("Not registered")).toBeInTheDocument();
    await row("theme");
    expect(screen.queryByRole("button", { name: /^Edit value of/ })).not.toBeInTheDocument();
  });

  it("shows the server's refusal when the user is gone", async () => {
    fakeApi(routes({ [`GET ${ALICE}`]: () => [200, alice()], [`PATCH ${ALICE}`]: () => [404, error("user_not_found", "the project has no user with this id", "check the user id")] }));
    const user = userEvent.setup();
    at("/projects/helm/users/alice");
    const theme = await row("theme");
    await user.click(await theme.findByRole("button", { name: "Edit value of theme" }));
    await user.selectOptions(theme.getByLabelText("Value of theme"), "light");
    await user.click(theme.getByRole("button", { name: "Save" }));
    const alert = await theme.findByRole("alert");
    expect(alert).toHaveTextContent("The project has no user with this id.");
    expect(alert).toHaveTextContent("user_not_found");
  });
});

describe("the preference page", () => {
  it("shows the value of a project-scope preference and edits it there", async () => {
    const detail = {
      segment: "supervisors",
      scope: "project",
      key: "pr_every",
      state: "public",
      version: 1,
      definition: DEFS.preferences[0]?.definition,
      deprecated: null,
      retiredAt: null,
      pending: null,
      versions: [],
      aliases: [],
      usage: { lastReadAt: null, readers: [] },
    };
    const api = fakeApi(routes({ [`GET ${P}/segments/supervisors/preferences/pr_every`]: () => [200, detail], [`PATCH ${SUPERVISORS}`]: () => [200, supervisors(4)] }));
    const user = userEvent.setup();
    at("/projects/helm/preferences/supervisors/pr_every");
    const card = within((await screen.findByRole("heading", { name: "Value" })).closest("section") as HTMLElement);
    expect(await card.findByText("Set")).toBeInTheDocument();
    await user.click(card.getByRole("button", { name: "Edit value of pr_every" }));
    await user.selectOptions(card.getByLabelText("Value of pr_every"), "2");
    await user.click(card.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("pr_every saved")).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `PATCH ${SUPERVISORS}`)?.body).toEqual({ set: { pr_every: 2 }, ifRevision: 3 });
  });
});
