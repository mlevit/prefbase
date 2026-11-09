import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { FILTER_DELAY_MS } from "../src/screens/AuditTab.js";
import { error, fakeApi, ME, type Handler } from "./fake-api.js";

// The rows follow GET /api/admin/audit (openapi.json): newest first, each with its project key, and a token actor's
// name while the token exists.

const row = (id: string, project: string | null, actor: string, action: string, after: unknown, extra: Record<string, unknown> = {}) => ({
  id,
  project,
  actor,
  action,
  targetKind: null,
  targetId: null,
  before: null,
  after,
  createdAt: Date.now() - 9 * 60_000,
  ...extra,
});
const FIRST = [
  row("5", "web", "token:0199aabb-cccc", "preference.publish", { segment: "display", key: "theme", version: 2 }, { actorName: "cli", targetKind: "preference" }),
  row("4", "web", "admin:root", "values.update", { segment: "site", scope: "project", set: ["motd"], unset: [], values: { motd: "Back at five" } }, {
    targetKind: "segment",
    before: { segment: "site", values: { motd: null } },
  }),
  row("3", null, "admin:root", "project.delete", { key: "old-app", name: "Old app", removed: { preferences: 4, users: 2 } }),
  row("2", null, "anonymous", "admin.login_failed", null),
];
const SECOND = [row("1", null, "admin:root", "admin.setup", null)];
const PROJECT = { id: "p1", key: "web", name: "Web app", description: null, state: "active", definitionVersion: 1, createdAt: 0, updatedAt: 0 };
const AUDIT = "GET /api/admin/audit?limit=50&offset=0";
const page = (entries: unknown[], next: number | null = null): Handler => () => [200, { entries, next }];

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const auditCalls = (api: { calls: { key: string }[] }) => api.calls.map((c) => c.key).filter((k) => k.includes("/audit"));

describe("the Audit page", () => {
  it("opens from the projects home, shows each row's columns and sentence, and pages through the address", async () => {
    const api = fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects": () => [200, [PROJECT]],
      [AUDIT]: page(FIRST, 50),
      "GET /api/admin/audit?limit=50&offset=50": page(SECOND),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("link", { name: "Audit" }));

    expect(await screen.findByRole("heading", { name: "Audit" })).toBeInTheDocument();
    expect(screen.getByText("Every change made on this server, newest first.")).toBeInTheDocument();
    expect(location.pathname).toBe("/audit");
    const table = await screen.findByRole("list", { name: "Audit" });
    const first = within(table).getAllByRole("listitem")[0] as HTMLElement;
    expect(within(first).getByText("9 minutes ago")).toBeInTheDocument();
    expect(within(first).getByText("preference.publish")).toHaveAttribute("title", "preference.publish");
    // A token actor shows its name, with the id in the title.
    expect(within(first).getByText("cli (admin token)").parentElement).toHaveAttribute("title", "token:0199aabb-cccc");
    expect(within(first).getByText("web / display/theme")).toBeInTheDocument();
    expect(within(first).getByText("Published version 2 of display/theme")).toBeInTheDocument();
    // A row with no project has no context, and still its sentence.
    expect(within(table).getByText("Deleted the project old-app, with 4 preferences and 2 users")).toBeInTheDocument();
    expect(within(table).getByText("Someone not signed in")).toBeInTheDocument();

    // The stored before and after of a project-scope write.
    const values = within(table).getAllByRole("listitem")[1] as HTMLElement;
    await user.click(within(values).getByRole("button", { name: "Show the stored change" }));
    expect(within(values).getByRole("button", { name: "Hide the stored change" })).toHaveAttribute("aria-expanded", "true");
    expect(within(values).getByText("Before").nextSibling?.textContent).toContain('"motd": null');
    expect(within(values).getByText("After").nextSibling?.textContent).toContain('"motd": "Back at five"');
    // A row that stores nothing has nothing to show.
    expect(within(within(table).getAllByRole("listitem")[3] as HTMLElement).queryByRole("button")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Set up Prefbase and created the first admin account")).toBeInTheDocument();
    expect(location.search).toBe("?offset=50");
    expect(auditCalls(api)).toEqual([AUDIT, "GET /api/admin/audit?limit=50&offset=50"]);
  });

  it("reads its filters from the address, applies a select at once and Back returns to the last filters", async () => {
    const api = fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects": () => [200, [PROJECT]],
      "GET /api/admin/audit?limit=50&offset=0&project=web&action=preference.": page(FIRST.slice(0, 1)),
      "GET /api/admin/audit?limit=50&offset=0&project=none&action=preference.": page([]),
    });
    history.replaceState(null, "", "/audit?project=web&action=preference.");
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText("Published version 2 of display/theme")).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Action" })).toHaveValue("preference.");
    const select = screen.getByRole("combobox", { name: "Project" });
    expect(select).toHaveValue("web");

    await user.selectOptions(select, "No project");
    expect(location.search).toBe("?project=none&action=preference.");
    expect(await screen.findByText("No rows match these filters")).toBeInTheDocument();

    act(() => history.back());
    await waitFor(() => expect(location.search).toBe("?project=web&action=preference."));
    expect(await screen.findByText("Published version 2 of display/theme")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("web");
    expect(auditCalls(api)).toEqual([
      "GET /api/admin/audit?limit=50&offset=0&project=web&action=preference.",
      "GET /api/admin/audit?limit=50&offset=0&project=none&action=preference.",
      "GET /api/admin/audit?limit=50&offset=0&project=web&action=preference.",
    ]);
  });

  it("applies a text filter after a pause in typing, not on each key, and at once on Enter", async () => {
    const api = fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects": () => [200, [PROJECT]],
      [AUDIT]: page(FIRST),
      "GET /api/admin/audit?limit=50&offset=0&action=token.": page([]),
      "GET /api/admin/audit?limit=50&offset=0&action=token.&actor=root": page([]),
    });
    history.replaceState(null, "", "/audit");
    render(<App />);
    expect(await screen.findByText("Published version 2 of display/theme")).toBeInTheDocument();

    // Fake timers, so a slow machine cannot put a pause between two keys. fireEvent, not user-event: user-event waits
    // on a real setTimeout after each action, which a fake one never runs.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const box = screen.getByRole("searchbox", { name: "Action" });
      const wait = (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      for (const text of ["t", "to", "tok"]) fireEvent.change(box, { target: { value: text } });
      // A pause shorter than the delay applies nothing, and the next key starts the wait again.
      wait(FILTER_DELAY_MS - 100);
      for (const text of ["toke", "token", "token."]) fireEvent.change(box, { target: { value: text } });
      wait(FILTER_DELAY_MS - 1);
      expect(location.search).toBe("");
      wait(1);
      expect(location.search).toBe("?action=token.");
    } finally {
      vi.useRealTimers();
    }
    expect(await screen.findByText("No rows match these filters")).toBeInTheDocument();

    // Enter applies the actor without the pause: the address changes in the same step.
    const user = userEvent.setup();
    await user.type(screen.getByRole("searchbox", { name: "Actor" }), "root{Enter}");
    expect(location.search).toBe("?action=token.&actor=root");
    // Only whole values reached the server, never "t", "to" and so on.
    await waitFor(() => expect(auditCalls(api)).toHaveLength(3));
    expect(auditCalls(api)).toEqual([AUDIT, "GET /api/admin/audit?limit=50&offset=0&action=token.", "GET /api/admin/audit?limit=50&offset=0&action=token.&actor=root"]);

    // Clear filters empties the boxes and the address.
    await user.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(location.search).toBe("");
    expect(screen.getByRole("searchbox", { name: "Action" })).toHaveValue("");
    expect(screen.getByRole("searchbox", { name: "Action" })).toHaveFocus();
    expect(screen.getByRole("searchbox", { name: "Actor" })).toHaveValue("");
    expect(await screen.findByText("Published version 2 of display/theme")).toBeInTheDocument();
  });

  it("names the next step when the log is empty, and offers Clear filters on an error", async () => {
    fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects": () => [200, []],
      [AUDIT]: page([]),
      "GET /api/admin/audit?limit=50&offset=0&actor=x": () => [400, error("invalid_request", "actor: too long", "send at most 256 characters")],
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("link", { name: "Audit" }));
    expect(await screen.findByText("Nothing yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Admin tokens" })).toHaveAttribute("href", "/admin-tokens");

    await user.type(screen.getByRole("searchbox", { name: "Actor" }), "x{Enter}");
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByText("Send at most 256 characters.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("Nothing yet")).toBeInTheDocument();
    expect(location.search).toBe("");
  });

  it("filters a project's Audit tab by action and actor through the project's route, with no Project filter", async () => {
    const api = fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects/web": () => [200, PROJECT],
      "GET /api/admin/projects/web/audit?limit=50&offset=0&actor=root": page(FIRST.slice(1, 2)),
    });
    history.replaceState(null, "", "/projects/web/audit?actor=root");
    render(<App />);
    expect(await screen.findByText(/^Changed site: motd/)).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Actor" })).toHaveValue("root");
    expect(screen.queryByRole("combobox", { name: "Project" })).toBeNull();
    // The tab names no project in the context: it is the page's project.
    expect(screen.getByText("site")).toBeInTheDocument();
    expect(auditCalls(api)).toEqual(["GET /api/admin/projects/web/audit?limit=50&offset=0&actor=root"]);
  });
});
