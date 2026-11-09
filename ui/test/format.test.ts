import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../src/api.js";
import { actorLabel, auditContext, auditText, defaultSummary, functionSummary, relativeTime, typeLabel } from "../src/format.js";
import { preferencePath, routeOf, userPath } from "../src/router.js";

const entry = (action: string, after: unknown, before: unknown = null): AuditEntry => ({
  id: "1",
  project: null,
  actor: "admin:root",
  action,
  targetKind: null,
  targetId: null,
  before,
  after,
  createdAt: 0,
});

describe("auditContext", () => {
  it("names the project, then the segment and the key a row stores", () => {
    const at = (targetKind: string | null, after: unknown, before: unknown = null, project: string | null = "web") => ({ ...entry("x", after, before), targetKind, project });
    expect(auditContext(at("preference", { segment: "display", key: "theme", version: 2 }))).toBe("web / display/theme");
    expect(auditContext(at("preference", { segment: "display", key: "theme" }), false)).toBe("display/theme");
    expect(auditContext(at("preference", null, { segment: "display", key: "theme" }))).toBe("web / display/theme");
    expect(auditContext(at("preference", { from: { segment: "a", key: "old" }, to: { segment: "a", key: "new" } }))).toBe("web / a/old");
    expect(auditContext(at("segment", { segment: "site", scope: "project", set: ["motd"], unset: [] }))).toBe("web / site");
    expect(auditContext(at("segment", { key: "display", scope: "user" }))).toBe("web / display");
    expect(auditContext(at("project", { key: "web" }))).toBe("web");
    // A sign-in has no project and no place.
    expect(auditContext(at("admin_user", null, null, null))).toBe("");
  });
});

describe("auditText", () => {
  it("writes each known action as a sentence", () => {
    expect(auditText(entry("project.create", { key: "web" }))).toBe("Created the project web");
    expect(auditText(entry("segment.create", { key: "display", scope: "user" }))).toBe("Created the segment display (user scope)");
    expect(auditText(entry("preference.create", { segment: "display", key: "theme" }))).toBe("Created the draft display/theme");
    expect(auditText(entry("preference.publish", { segment: "display", key: "theme", version: 1 }))).toBe("Published version 1 of display/theme");
    expect(auditText(entry("token.create", { name: "ci", scope: "ro" }))).toBe("Created the token ci (read only)");
    expect(auditText(entry("token.revoke", { name: "ci" }))).toBe("Revoked the token ci");
  });

  // The actions the server writes into a project's log, with the shapes of their before and after (server/src/domain).
  const P = { segment: "display", key: "theme" };
  const lifecycle = { deprecatedAt: 1, sunsetAt: null, replacedBy: null, retiredAt: null };
  const recorded: [string, unknown, unknown, string][] = [
    ["project.update", { name: "Web", description: null }, { name: "Web app", description: null }, 'Renamed the project from "Web app" to "Web"'],
    ["project.update", { name: "Web", description: "New" }, { name: "Web", description: null }, "Changed the project's description"],
    ["project.retire", { state: "retired", retiredAt: 5 }, { state: "active" }, "Retired the project"],
    ["project.purge_retired", { olderThanDays: 90, preferences: [], total: 1200, planHash: "h" }, null, "Purged 1,200 stored values of retired preferences"],
    [
      "project.delete",
      { key: "web", name: "Web", removed: { segments: 2, preferences: 45, users: 1, values: 3, tokens: 2 }, keptAudit: 9 },
      { key: "web", name: "Web", state: "active" },
      "Deleted the project web, with 45 preferences and 1 user",
    ],
    ["segment.update", { key: "display", description: null, position: 2, definitionVersion: 3 }, { key: "display", description: null, position: 0 }, "Moved the segment display to place 3"],
    ["segment.rename", { key: "screen", alias: { key: "display", endsAt: null } }, { key: "display" }, "Renamed the segment display to screen"],
    ["segment.retire", { key: "display", state: "retired" }, { key: "display", state: "active" }, "Retired the segment display"],
    ["segment.restore", { key: "display", state: "active" }, { key: "display", state: "retired" }, "Restored the segment display"],
    ["preference.deprecate", { ...P, ...lifecycle, state: "deprecated", replacedBy: { segment: "display", key: "mode" } }, { ...P, state: "public" }, "Deprecated display/theme, replaced by display/mode"],
    ["preference.retire", { ...P, ...lifecycle, state: "retired" }, { ...P, state: "deprecated" }, "Retired display/theme"],
    ["preference.restore", { ...P, ...lifecycle, state: "deprecated" }, { ...P, state: "retired" }, "Restored display/theme as deprecated"],
    ["preference.rename", { segment: "display", key: "mode", alias: { key: "theme", endsAt: null } }, P, "Renamed display/theme to mode"],
    ["preference.revision.create", { ...P, version: 2, class: "widening", note: null }, null, "Saved version 2 of display/theme as a pending revision (widening)"],
    ["preference.revision.discard", null, { ...P, version: 2 }, "Discarded the pending version 2 of display/theme"],
    // A draft's change in place and its discard (server/src/domain/drafts.ts).
    ["preference.draft_update", { ...P, version: 1, definition: { type: "string", default: "dark" }, note: null }, { ...P, version: 1, definition: { type: "string", default: "light" } }, "Changed the draft display/theme"],
    ["preference.discard", null, { ...P, state: "draft", type: "string" }, "Discarded the draft display/theme"],
    ["preference.revision.publish", { ...P, version: 2, class: "safe" }, { ...P, version: 1 }, "Published version 2 of display/theme (safe)"],
    // The rows with no project (the audit history): store.ts writes them with no before, and an admin token's name in after.
    ["admin.setup", null, null, "Set up Prefbase and created the first admin account"],
    ["admin.login", null, null, "Signed in"],
    ["admin.login_failed", null, null, "A sign-in failed"],
    ["admin_token.create", { name: "cli", scope: "rw", prefix: "pba_abcdefgh" }, null, "Created the admin token cli"],
    ["admin_token.create", { name: "cli", scope: "rw", prefix: "pba_abcdefgh", functions: false }, null, "Created the admin token cli"],
    ["admin_token.create", { name: "deploy", scope: "rw", prefix: "pba_ijklmnop", functions: true }, null, "Created the admin token deploy, allowed to publish functions"],
    ["admin_token.revoke", { name: "cli", prefix: "pba_abcdefgh" }, null, "Revoked the admin token cli"],
    ["alias.remove", null, { segment: "display", alias: "colour" }, "Removed the old key display/colour"],
    ["alias.remove", null, { alias: "screen" }, "Removed the old key screen"],
    ["definition.apply", { summary: { changes: 3 }, prune: false, force: true, createProject: false }, null, "Applied a definition file: 3 changes, planned with force"],
    // A change of stored values (server/src/domain/migrations.ts): counts, converter and versions, never a value.
    [
      "preference.migrate",
      { ...P, runId: "r1", fromVersion: 1, toVersion: 2, converter: { kind: "map", onFail: "default" }, counts: { total: 4, converted: 2, unchanged: 1, defaulted: 1, dropped: 0, failed: 0 }, migrationHash: "h", definitionVersion: 5 },
      null,
      "Migrated the stored values of display/theme with map and published version 2: 2 converted, 1 unchanged, 1 reset to default",
    ],
    [
      "preference.migration.undo",
      { ...P, version: 3, definition: {}, runId: "r1", counts: { restored: 3, kept: 1 }, definitionVersion: 6 },
      { ...P, version: 2, definition: {} },
      "Undid the migration of display/theme and published version 3 with the old definition: 3 restored, 1 kept",
    ],
    [
      "preference.replace",
      { from: P, to: { segment: "display", key: "mode" }, runId: "r2", converter: { kind: "default", onFail: "drop" }, sunsetAt: 1, counts: { total: 0, converted: 0, unchanged: 0, defaulted: 0, dropped: 0, failed: 0, skipped: 0 }, migrationHash: "h" },
      null,
      "Replaced display/theme with display/mode: no stored values",
    ],
    // A run of function code (server/src/functions/engine.ts and http/functions.ts): the hash, never the code or a result.
    [
      "preference.function.test",
      { ...P, kind: "options", version: 2, sourceHash: "ab", ok: true, code: null, durationMs: 31 },
      null,
      "Tested code for the options function of display/theme: passed",
    ],
    [
      "preference.function.test",
      { ...P, kind: "default", version: 1, sourceHash: "ab", ok: false, code: "syntax_error", durationMs: 3 },
      null,
      "Tested code for the default function of display/theme: failed with syntax_error",
    ],
    ["preference.function.refresh", { ...P, kind: "options", version: 1, sourceHash: "ab", ok: true, code: null, durationMs: 40 }, null, "Ran the options function of display/theme now: passed"],
    ["preference.function.refresh", { ...P, kind: "options", version: 1, sourceHash: "ab", ok: false, code: "timeout", durationMs: 10_000 }, null, "Ran the options function of display/theme now: failed with timeout"],
    [
      "preference.function.refresh_failed",
      { ...P, kind: "default", version: 1, sourceHash: "ab", ok: false, code: "threw", durationMs: 12 },
      null,
      "A background run of the default function of display/theme failed with threw",
    ],
  ];
  it.each(recorded)("writes %s as a sentence, not as its code", (action, after, before, sentence) => {
    expect(auditText(entry(action, after, before))).toBe(sentence);
  });

  it("writes an admin's value change: each value before and after for a project segment, the keys only for a user", () => {
    const project = {
      ...entry("values.update", { segment: "site", scope: "project", set: ["maintenance"], unset: ["motd"], values: { maintenance: true, motd: null } }),
      before: { segment: "site", values: { maintenance: false, motd: "Back at five" } },
    };
    expect(auditText(project)).toBe('Changed site: maintenance false › true, motd "Back at five" › null');
    expect(auditText(entry("values.update", { segment: "prefs", scope: "user", set: ["theme"], unset: ["tags"] }))).toBe("Changed theme, tags in prefs for one user");
  });

  it("shows the code of an action it does not know", () => {
    expect(auditText(entry("preference.something_new", null))).toBe("preference.something_new");
  });
});

describe("labels", () => {
  it("names the actor", () => {
    expect(actorLabel("admin:root")).toBe("root");
    expect(actorLabel("proxy:alice@example.test")).toBe("alice@example.test (proxy)");
    expect(actorLabel("token:0199aabbccdd")).toBe("Admin token 0199aabb");
    // The server names a token that still exists.
    expect(actorLabel("token:0199aabbccdd", "cli")).toBe("cli (admin token)");
    expect(actorLabel("anonymous")).toBe("Someone not signed in");
    // A background refresh that failed.
    expect(actorLabel("system")).toBe("Prefbase, in the background");
  });

  it("writes a function in a diff as its size, not its code", () => {
    expect(functionSummary({ source: "async function run(ctx) {\n  return [];\n}", ttlSeconds: 3600, fallback: [{ value: 1 }, { value: 2 }] })).toBe(
      "3 lines of code (40 characters), fresh for 3,600 s, 2 fallback options",
    );
    expect(functionSummary({ source: "x", ttlSeconds: 60 })).toBe("1 line of code (1 character), fresh for 60 s");
  });

  it("writes a type in one word", () => {
    expect(typeLabel({ type: "int", default: 1 })).toBe("int");
    expect(typeLabel({ type: "list", element: { type: "string" }, default: [], nullable: true })).toBe("list<string>?");
  });

  it("cuts a long default to one row", () => {
    expect(defaultSummary("dark")).toBe('"dark"');
    const long = defaultSummary("x".repeat(200));
    expect(long).toHaveLength(80);
    expect(long.endsWith("…")).toBe(true);
  });

  it("says how long ago", () => {
    const now = 1_800_000_000_000;
    expect(relativeTime(now - 10_000, now)).toBe("just now");
    expect(relativeTime(now - 3 * 60_000, now)).toBe("3 minutes ago");
    expect(relativeTime(now - 2 * 3_600_000, now)).toBe("2 hours ago");
    expect(relativeTime(now - 26 * 3_600_000, now)).toBe("yesterday");
  });
});

describe("routeOf", () => {
  it("maps each address to a screen", () => {
    expect(routeOf("/")).toEqual({ name: "projects" });
    expect(routeOf("/projects/web")).toEqual({ name: "project", key: "web", tab: "preferences" });
    expect(routeOf("/projects/web.app/tokens?x=1")).toEqual({ name: "project", key: "web.app", tab: "tokens" });
    expect(routeOf("/projects/a%2Fb/audit")).toEqual({ name: "project", key: "a/b", tab: "audit" });
    expect(routeOf("/admin-tokens")).toEqual({ name: "adminTokens" });
    expect(routeOf("/audit")).toEqual({ name: "audit" });
    expect(routeOf("/audit?project=none&action=preference.")).toEqual({ name: "audit" });
    expect(routeOf("/sign-in")).toEqual({ name: "signIn" });
    expect(routeOf("/setup")).toEqual({ name: "setup" });
    expect(routeOf("/projects/web/preferences/display/theme")).toEqual({ name: "preference", key: "web", segment: "display", pref: "theme" });
    expect(routeOf(preferencePath("web", "a b", "x.y"))).toEqual({ name: "preference", key: "web", segment: "a b", pref: "x.y" });
    expect(routeOf("/projects/web/users/alice")).toEqual({ name: "user", key: "web", user: "alice" });
    expect(routeOf(userPath("web", "a/b@example.test"))).toEqual({ name: "user", key: "web", user: "a/b@example.test" });
  });

  it("sends anything else to not found", () => {
    for (const path of ["/projects", "/projects/web/nope", "/projects/web/tokens/x", "/other", "/projects/%E0%A4%A", "/projects/web/preferences/display", "/projects/web/users/display/theme", "/audit/x"]) {
      expect(routeOf(path), path).toEqual({ name: "notFound" });
    }
  });
});
