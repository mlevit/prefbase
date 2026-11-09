import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { error, fakeApi, ME } from "./fake-api.js";

const UNAUTHORIZED = error("unauthorized", "the admin API needs a credential", "sign in");
const PROJECT = { id: "p1", key: "web", name: "Web app", description: null, state: "active", definitionVersion: 0, createdAt: 0, updatedAt: 0 };
const TOKEN = { id: "t1", name: "web-server", scope: "rw", prefix: "pbp_abcdefgh", createdBy: "admin:admin", createdAt: 0, lastUsedAt: null, revokedAt: null };

function at(path: string) {
  history.replaceState(null, "", path);
  return render(<App />);
}

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(() => vi.unstubAllGlobals());

describe("sign-in", () => {
  it("shows the setup form while the first-admin setup is open", async () => {
    fakeApi({ "GET /api/admin/me": () => [401, UNAUTHORIZED], "GET /api/admin/setup": () => [200, { open: true }] });
    at("/projects/web");
    expect(await screen.findByRole("heading", { name: "Set up Prefbase" })).toBeInTheDocument();
  });

  it("shows the server's error and hint, then signs in", async () => {
    let attempts = 0;
    fakeApi({
      "GET /api/admin/me": () => [401, UNAUTHORIZED],
      "GET /api/admin/setup": () => [404, error("not_found", "not found", "check the path")],
      "POST /api/admin/login": () => (++attempts === 1 ? [401, error("login_failed", "the user name or the password is wrong", "check both and try again")] : [200, ME]),
      "GET /api/admin/projects": () => [200, []],
    });
    const user = userEvent.setup();
    at("/sign-in");
    await user.type(await screen.findByLabelText("User name"), "admin");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The user name or the password is wrong.");
    expect(alert).toHaveTextContent("Check both and try again.");

    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeInTheDocument();
    expect(location.pathname).toBe("/");
  });

  it("sends any 401 to the sign-in screen", async () => {
    fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects": () => [401, error("unauthorized", "the session is unknown or has expired", "sign in again")],
    });
    at("/");
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByText("Your session has ended. Sign in again.")).toBeInTheDocument();
  });

  it("tells a proxy user who opens the sign-in page that they are signed in", async () => {
    fakeApi({ "GET /api/admin/me": () => [200, { method: "proxy", name: "alice", actor: "proxy:alice" }] });
    at("/sign-in");
    expect(await screen.findByText(/Your proxy signed you in as alice/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to projects" })).toHaveAttribute("href", "/");
  });
});

describe("tokens", () => {
  it("shows a new token once, with a warning, and never again", async () => {
    let tokens: unknown[] = [];
    const api = fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects/web": () => [200, PROJECT],
      "GET /api/admin/projects/web/tokens": () => [200, tokens],
      "POST /api/admin/projects/web/tokens": () => {
        tokens = [TOKEN];
        return [201, { ...TOKEN, token: "pbp_the-secret-value" }];
      },
    });
    const user = userEvent.setup();
    at("/projects/web/tokens");
    expect(await screen.findByText("No tokens yet")).toBeInTheDocument();

    const trigger = screen.getByRole("button", { name: "New token" });
    await user.click(trigger);
    // A toast is a dialog too, so each sheet is found by its name.
    const sheet = await screen.findByRole("dialog", { name: "New project token" });
    await user.type(within(sheet).getByLabelText("Name"), "web-server");
    await user.click(within(sheet).getByLabelText(/Read only/));
    await user.click(within(sheet).getByRole("button", { name: "Create token" }));

    expect(await screen.findByRole("heading", { name: "Copy the token now" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("pbp_the-secret-value")).toBeInTheDocument();
    expect(screen.getByText(/Prefbase shows it only once/)).toBeInTheDocument();
    expect(api.calls.find((c) => c.key.startsWith("POST"))?.body).toEqual({ name: "web-server", scope: "ro" });

    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Copy the token now" })).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue("pbp_the-secret-value")).not.toBeInTheDocument();
    expect(screen.queryByText(/pbp_the-secret-value/)).not.toBeInTheDocument();
    expect(await screen.findByText("web-server")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("makes an admin token without the functions scope unless the box is ticked, and marks a token that has it", async () => {
    const admin = { ...TOKEN, id: "a1", name: "ci", prefix: "pba_abcdefgh", functions: false };
    let tokens: unknown[] = [admin];
    const api = fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/admin-tokens": () => [200, tokens],
      "POST /api/admin/admin-tokens": (body) => {
        const made = { ...admin, id: "a2", name: "deploy", functions: (body as { functions: boolean }).functions };
        tokens = [admin, made];
        return [201, { ...made, token: "pba_the-secret-value" }];
      },
    });
    const user = userEvent.setup();
    at("/admin-tokens");
    expect(await screen.findByText("ci")).toBeInTheDocument();
    expect(screen.queryByText("Functions")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New admin token" }));
    const sheet = await screen.findByRole("dialog", { name: "New admin token" });
    const box = within(sheet).getByRole("checkbox", { name: /Allow this token to publish functions/ });
    expect(box).not.toBeChecked();
    expect(within(sheet).getByText(/A function is code that runs on the server, with its network and env settings\./)).toBeInTheDocument();
    await user.type(within(sheet).getByLabelText("Name"), "deploy");
    await user.click(box);
    await user.click(within(sheet).getByRole("button", { name: "Create token" }));
    expect(await screen.findByRole("heading", { name: "Copy the token now" })).toBeInTheDocument();
    expect(api.calls.find((c) => c.key.startsWith("POST"))?.body).toEqual({ name: "deploy", functions: true });

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByTitle("deploy may publish functions")).toHaveTextContent("Functions");
  });
});

describe("preferences", () => {
  const definitions = {
    project: { key: "web", name: "Web app", description: null, definitionVersion: 0 },
    segments: [{ key: "display", scope: "user", position: 0, description: null, state: "active" }],
    preferences: [{ segment: "display", scope: "user", key: "theme", state: "draft", version: 1, definition: { type: "string", default: "light" } }],
  };
  // The Preferences tab also reads the cleanup's usage.
  const tabRoutes = {
    "GET /api/admin/projects/web/usage?quietDays=30": () => [200, { quietDays: 30, readyToRetire: [] }] as [number, unknown],
  };

  it("shows a server error next to the field it is about", async () => {
    fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects/web": () => [200, PROJECT],
      "GET /api/admin/projects/web/definitions": () => [200, definitions],
      ...tabRoutes,
      "POST /api/admin/projects/web/segments/display/preferences": () => [
        422,
        error("invalid_pattern", "name: pattern repeats a group that itself repeats", "rewrite the pattern", { key: "name" }),
      ],
    });
    const user = userEvent.setup();
    at("/projects/web");
    await user.click(await screen.findByRole("button", { name: "New preference" }));
    const sheet = await screen.findByRole("dialog", { name: "New preference" });
    await user.type(within(sheet).getByLabelText("Key"), "name");
    await user.type(within(sheet).getByLabelText(/^Pattern/), "(a+)+");
    await user.click(within(sheet).getByRole("button", { name: "Create draft" }));

    const pattern = within(sheet).getByLabelText(/^Pattern/);
    await waitFor(() => expect(pattern).toHaveAttribute("aria-invalid", "true"));
    expect(pattern).toHaveAccessibleDescription(/Pattern repeats a group that itself repeats\. Rewrite the pattern\./);
    expect(document.activeElement).toBe(pattern);
  });

  it("publishes a draft after a confirm", async () => {
    const api = fakeApi({
      "GET /api/admin/me": () => [200, ME],
      "GET /api/admin/projects/web": () => [200, PROJECT],
      "GET /api/admin/projects/web/definitions": () => [200, definitions],
      ...tabRoutes,
      "POST /api/admin/projects/web/segments/display/preferences/theme/publish": () => [200, { key: "theme", state: "public", version: 1, definitionVersion: 1 }],
    });
    const user = userEvent.setup();
    at("/projects/web");
    await user.click(await screen.findByRole("button", { name: "Publish theme" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Publish theme?");
    await user.click(within(dialog).getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("theme is published")).toBeInTheDocument();
    expect(api.calls.map((c) => c.key)).toContain("POST /api/admin/projects/web/segments/display/preferences/theme/publish");
  });
});
