import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { error, fakeApi, ME, type Handler } from "./fake-api.js";

// The answers follow the server's shapes (GET /openapi.json): ProjectInfo, the admin definitions, the export file,
// the delete preview and the delete answer.

const PROJECT = { id: "p1", key: "web", name: "Web app", description: null, state: "active", definitionVersion: 3, createdAt: 0, updatedAt: 0 };
const OTHER = { ...PROJECT, id: "p2", key: "other", name: "Other app" };
const DEFS = {
  project: { key: "web", name: "Web app", description: null, definitionVersion: 3 },
  segments: [{ key: "display", scope: "user", position: 0, description: null }],
  preferences: [{ segment: "display", scope: "user", key: "theme", state: "public", version: 1, definition: { type: "string", default: "light" } }],
};
const EXPORT = { project: "web", definition_version: 3, segments: [{ key: "display", scope: "user", preferences: [] }] };
const COUNTS = { segments: 3, preferences: 45, versions: 50, aliases: 1, users: 12, values: 40, revisions: 12, tokens: 2, reads: 90, migrationRuns: 0, undoCopies: 0 };
const P = "/api/admin/projects/web";

function preview(over: Record<string, unknown> = {}) {
  return { key: "web", name: "Web app", state: "active", removes: COUNTS, keeps: { audit: 30 }, tokensUsedRecently: 0, ...over };
}

/** The routes of the project screen and the home screen. `extra` adds or replaces routes. */
function routes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /api/admin/me": () => [200, ME],
    "GET /api/admin/projects": () => [200, [OTHER]],
    [`GET ${P}`]: () => [200, PROJECT],
    [`GET ${P}/definitions`]: () => [200, DEFS],
    [`GET ${P}/definition`]: () => [200, EXPORT],
    [`GET ${P}/usage?quietDays=30`]: () => [200, { quietDays: 30, readyToRetire: [] }],
    [`GET ${P}/delete-preview`]: () => [200, preview()],
    [`DELETE ${P}`]: () => [200, { key: "web", name: "Web app", removed: COUNTS, kept: { audit: 30 } }],
    ...extra,
  };
}

/** Opens the project's Edit sheet and clicks its Delete project button. */
async function clickDelete() {
  const user = userEvent.setup();
  history.replaceState(null, "", "/projects/web");
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "Edit project" }));
  const sheet = await screen.findByRole("dialog", { name: "Edit project" });
  await user.click(within(sheet).getByRole("button", { name: "Delete project" }));
  return user;
}

async function openFromSheet() {
  const user = await clickDelete();
  return { user, dialog: await screen.findByRole("alertdialog", { name: "Delete Web app?" }) };
}

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(() => vi.unstubAllGlobals());

describe("the project delete", () => {
  it("says what goes and what stays, shows Delete only for the exact key, then goes home", async () => {
    const api = fakeApi(routes());
    const { user, dialog } = await openFromSheet();
    expect(await within(dialog).findByText("It removes 3 segments, 45 preferences, 12 users, 40 stored values and 2 tokens, with their versions, old keys and usage records.")).toBeInTheDocument();
    expect(within(dialog).getByText("The audit history stays, without a project.")).toBeInTheDocument();
    expect(within(dialog).queryByText("An app used this project within the last day")).not.toBeInTheDocument();

    const field = within(dialog).getByLabelText("Type web to confirm");
    expect(field).toHaveAttribute("autocapitalize", "none");
    const deleteButton = () => within(dialog).queryByRole("button", { name: "Delete project" });
    expect(deleteButton()).not.toBeInTheDocument();
    expect(within(dialog).getByText("The Delete button appears when the text matches the project key.")).toBeInTheDocument();
    // Enter with the wrong text sends nothing. The comparison is exact, so "Web" and "web " do not match.
    await user.type(field, "Web{Enter}");
    await user.clear(field);
    await user.type(field, "web {Enter}");
    expect(deleteButton()).not.toBeInTheDocument();
    expect(api.calls.some((c) => c.key === `DELETE ${P}`)).toBe(false);

    await user.clear(field);
    await user.type(field, "web");
    expect(deleteButton()).toBeInTheDocument();
    await user.type(field, "{Enter}");
    expect(await screen.findByText("Project Web app deleted")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === `DELETE ${P}`).map((c) => c.body)).toEqual([{ confirm: "web" }]);
    expect(window.location.pathname).toBe("/");
    expect(await screen.findByText("Other app")).toBeInTheDocument();
    expect(screen.queryByText("Web app")).not.toBeInTheDocument();
  });

  it("keeps Enter in the dialog away from the Edit sheet's form under it", async () => {
    const api = fakeApi(routes({ [`PATCH ${P}`]: () => [200, { ...PROJECT, name: "Renamed" }] }));
    const user = userEvent.setup();
    history.replaceState(null, "", "/projects/web");
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Edit project" }));
    const sheet = await screen.findByRole("dialog", { name: "Edit project" });
    // An edit in the sheet, not saved: a submit of the sheet's form would send it.
    await user.type(within(sheet).getByLabelText(/^Name/), " 2");
    await user.click(within(sheet).getByRole("button", { name: "Delete project" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete Web app?" });
    await user.type(within(dialog).getByLabelText("Type web to confirm"), "nope{Enter}");
    expect(screen.queryByText("Nothing changed. Change a field, then save.")).not.toBeInTheDocument();
    await user.clear(within(dialog).getByLabelText("Type web to confirm"));
    await user.type(within(dialog).getByLabelText("Type web to confirm"), "web{Enter}");
    expect(await screen.findByText("Project Web app deleted")).toBeInTheDocument();
    expect(api.calls.map((c) => c.key)).not.toContain(`PATCH ${P}`);
  });

  it("warns when an app used the project within the last day", async () => {
    fakeApi(routes({ [`GET ${P}/delete-preview`]: () => [200, preview({ tokensUsedRecently: 2, removes: { ...COUNTS, segments: 1, users: 0, values: 0 } })] }));
    const { dialog } = await openFromSheet();
    expect(await within(dialog).findByText("An app used this project within the last day")).toBeInTheDocument();
    expect(within(dialog).getByText("2 tokens of this project read or wrote values within the last 24 hours. After the delete, the app gets no settings from Prefbase.")).toBeInTheDocument();
    expect(within(dialog).getByText("It removes 1 segment, 45 preferences and 2 tokens, with their versions, old keys and usage records.")).toBeInTheDocument();
  });

  it("offers the delete on a retired project, from the page header", async () => {
    const api = fakeApi(routes({ [`GET ${P}`]: () => [200, { ...PROJECT, state: "retired" }], [`GET ${P}/delete-preview`]: () => [200, preview({ state: "retired" })] }));
    const user = userEvent.setup();
    history.replaceState(null, "", "/projects/web");
    render(<App />);
    expect(await screen.findByText("This project is retired")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit project" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete project" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete Web app?" });
    await user.type(within(dialog).getByLabelText("Type web to confirm"), "web");
    await user.click(within(dialog).getByRole("button", { name: "Delete project" }));
    expect(await screen.findByText("Project Web app deleted")).toBeInTheDocument();
    expect(api.calls.map((c) => c.key)).toContain(`DELETE ${P}`);
    expect(window.location.pathname).toBe("/");
  });

  it("goes home with a notice when the project was deleted elsewhere", async () => {
    fakeApi(routes({ [`DELETE ${P}`]: () => [404, error("project_not_found", "no project has this key", "check the project key")] }));
    const { user, dialog } = await openFromSheet();
    await user.type(within(dialog).getByLabelText("Type web to confirm"), "web{Enter}");
    expect(await screen.findByText("Project web was already deleted")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
  });

  it("goes home with a notice when the preview finds no project", async () => {
    fakeApi(routes({ [`GET ${P}/delete-preview`]: () => [404, error("project_not_found", "no project has this key", "check the project key")] }));
    await clickDelete();
    expect(await screen.findByText("Project web was already deleted")).toBeInTheDocument();
    await waitFor(() => expect(window.location.pathname).toBe("/"));
  });

  it("shows any other refusal in the dialog and stays open", async () => {
    fakeApi(routes({ [`DELETE ${P}`]: () => [409, error("confirm_mismatch", "confirm is not the project key", "send the project key")] }));
    const { user, dialog } = await openFromSheet();
    await user.type(within(dialog).getByLabelText("Type web to confirm"), "web{Enter}");
    expect(await within(dialog).findByText("confirm_mismatch")).toBeInTheDocument();
    expect(within(dialog).getByText("Confirm is not the project key.")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/projects/web");
  });
});
