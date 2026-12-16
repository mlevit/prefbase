import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, expectFailure, GENRES_SOURCE, json, printed, publishAsPerson, recordingFetch, scopedToken, scratch, type Scratch } from "./harness.js";

describe("admin commands against a real server", () => {
  let s: Scratch;
  beforeAll(async () => {
    s = await scratch();
    // One project for most tests: a user segment and a project segment.
    for (const args of [
      ["projects", "create", "shop", "--name", "Shop"],
      ["segments", "create", "shop", "prefs", "--scope", "user"],
      ["segments", "create", "shop", "site", "--scope", "project", "--description", "Shop-wide settings"],
      ["prefs", "create", "shop", "prefs", "theme", "--type", "string", "--default", '"light"', "--constraints", '{"enum":["light","dark"]}'],
      ["prefs", "create", "shop", "prefs", "font_size", "--type", "int", "--default", "14", "--constraints", '{"min":8,"max":40}'],
      ["prefs", "create", "shop", "site", "motd", "--definition", '{"type":"string","nullable":true,"default":null}'],
      ["publish", "shop", "prefs", "theme"],
      ["publish", "shop", "prefs", "font_size"],
      ["publish", "shop", "site", "motd"],
    ]) {
      const r = await cli(s, args);
      expect(r.code, `${args.join(" ")}: ${r.stderr}`).toBe(0);
    }
  });
  afterAll(async () => {
    await s.stop();
    for (const text of printed) expect(text).not.toContain(s.token);
  });

  it("--json prints the server's own answer", async () => {
    const r = await cli(s, ["projects", "list", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(await (await s.raw("GET", "/api/admin/projects")).json());
    const detail = await cli(s, ["prefs", "show", "shop", "prefs", "theme", "--json"]);
    expect(json(detail)).toEqual(await (await s.raw("GET", "/api/admin/projects/shop/segments/prefs/preferences/theme")).json());
    const segments = json<{ key: string; scope: string }[]>(await cli(s, ["segments", "list", "shop", "--json"]));
    expect(segments.map((x) => `${x.key}:${x.scope}`)).toEqual(["prefs:user", "site:project"]);
    // Without --json, a table.
    expect((await cli(s, ["projects", "list"])).stdout).toMatch(/^KEY\s+STATE\s+VERSION\s+NAME\nshop\s+active\s+3\s+Shop\n$/);
  });

  it("each error class has its exit code, and every error has its code and hint", async () => {
    expectFailure(await cli(s, ["prefs", "show", "nope", "prefs", "theme", "--json"]), 4, "project_not_found");
    expectFailure(await cli(s, ["projects", "create", "shop", "--json"]), 5, "already_exists");
    expectFailure(await cli(s, ["projects", "create", "Bad Key", "--json"]), 3, "invalid_key");
    expectFailure(await cli(s, ["publish", "shop", "prefs", "theme", "--json"]), 3, "not_draft");
    expectFailure(await cli(s, ["projects", "list", "--bogus", "--json"]), 2, "usage");
    expectFailure(await cli(s, ["prefs", "show", "shop", "--json"]), 2, "usage");
    expectFailure(await cli(s, ["nonsense", "--json"]), 2, "usage");
    expectFailure(await cli(s, ["projects", "list", "--json"], { env: { PREFBASE_URL: undefined } }), 2, "usage");
    expectFailure(await cli(s, ["projects", "list", "--json"], { env: { PREFBASE_ADMIN_TOKEN: "" } }), 2, "usage");
    expectFailure(await cli(s, ["projects", "list", "--json"], { env: { PREFBASE_ADMIN_TOKEN: "pba_wrong" } }), 3, "unauthorized");
    // Nothing listens on port 9.
    expectFailure(await cli({ url: "http://127.0.0.1:9", token: s.token }, ["projects", "list", "--json"]), 1, "network");

    // Without --json, the error goes to stderr with its code and hint.
    const human = await cli(s, ["projects", "create", "shop"]);
    expect(human.code).toBe(5);
    expect(human.stdout).toBe("");
    expect(human.stderr).toMatch(/^prefbase: .+\n {2}code: already_exists \(HTTP 409\)\n(.|\n)* {2}hint: .+\n$/);
  });

  it("refuses a token on the command line without echoing it, and reads one from a file or stdin", async () => {
    const r = await cli(s, ["projects", "list", "--token", s.token, "--json"]);
    expectFailure(r, 2, "usage");
    expectFailure(await cli(s, ["projects", "list", `--token=${s.token}`, "--json"]), 2, "usage");
    expectFailure(await cli(s, ["projects", "create", s.token, "--json"]), 2, "usage");

    const piped = await cli(s, ["projects", "list", "--token-file", "-", "--json"], { env: { PREFBASE_ADMIN_TOKEN: undefined }, stdin: `${s.token}\n` });
    expect(piped.code).toBe(0);
    // stdin feeds one input only.
    expectFailure(await cli(s, ["apply", "-", "--token-file", "-", "--json"], { stdin: s.token }), 2, "usage");
  });

  it("--dry-run sends nothing and prints the request", async () => {
    const r = await cli(s, ["projects", "create", "ghost", "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ dryRun: true, request: { method: "POST", path: "/api/admin/projects", body: { key: "ghost", name: "ghost" } } });
    expectFailure(await cli(s, ["prefs", "list", "ghost", "--json"]), 4, "project_not_found");
    const human = await cli(s, ["values", "set", "shop", "site", 'motd="hello"', "--dry-run"]);
    expect(human.stdout).toBe('Dry run: nothing was sent. The request would be:\n  PATCH /api/admin/projects/shop/segments/site/values\n  {"set":{"motd":"hello"}}\n');
    expect(json<{ values: { motd: unknown } }>(await cli(s, ["values", "get", "shop", "site", "--json"])).values.motd).toBeNull();
  });

  it("moves a preference through its lifecycle and refuses every other move", async () => {
    expect((await cli(s, ["prefs", "create", "shop", "prefs", "legacy", "--type", "bool", "--default", "false"])).code).toBe(0);
    expectFailure(await cli(s, ["deprecate", "shop", "prefs", "legacy", "--json"]), 3, "invalid_transition");
    expectFailure(await cli(s, ["restore", "shop", "prefs", "legacy", "--json"]), 3, "invalid_transition");
    const published = await cli(s, ["publish", "shop", "prefs", "legacy", "--json"]);
    expect(json(published)).toMatchObject({ key: "legacy", state: "public" });
    expectFailure(await cli(s, ["retire", "shop", "prefs", "legacy", "--json"]), 3, "invalid_transition");

    const sunset = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const dep = await cli(s, ["deprecate", "shop", "prefs", "legacy", "--sunset", sunset, "--replaced-by", "prefs/theme", "--json"]);
    expect(json(dep)).toMatchObject({ state: "deprecated", replacedBy: { segment: "prefs", key: "theme" }, sunsetAt: Date.parse(sunset) });
    expect(json(await cli(s, ["restore", "shop", "prefs", "legacy", "--json"]))).toMatchObject({ state: "public", sunsetAt: null });
    expect((await cli(s, ["deprecate", "shop", "prefs", "legacy"])).stdout).toMatch(/^Deprecated prefs\/legacy: now deprecated\. definition_version is now \d+\.\n$/);
    expect(json(await cli(s, ["retire", "shop", "prefs", "legacy", "--json"]))).toMatchObject({ state: "retired" });
    expect(json(await cli(s, ["restore", "shop", "prefs", "legacy", "--json"]))).toMatchObject({ state: "deprecated" });
    expect(json(await cli(s, ["retire", "shop", "prefs", "legacy", "--json"]))).toMatchObject({ state: "retired" });

    const usage = await cli(s, ["usage", "shop", "--quiet-days", "1", "--json"]);
    expect(json(usage)).toEqual({ quietDays: 1, readyToRetire: [] });
    expect(json(await cli(s, ["usage", "shop", "prefs", "theme", "--json"]))).toEqual({ lastReadAt: null, readers: [] });

    // The purge: a dry run, then a hash that does not match. A real purge needs a preference retired 90 days ago.
    const dry = await cli(s, ["purge-retired", "shop", "--json"]);
    expect(json(dry)).toMatchObject({ dryRun: true, total: 0 });
    expect(json(dry).planHash).toMatch(/^[0-9a-f]{64}$/);
    expectFailure(await cli(s, ["purge-retired", "shop", "--confirm", "0".repeat(64), "--json"]), 3, "purge_needs_preview");
    expectFailure(await cli(s, ["purge-retired", "shop", "--older-than-days", "30", "--json"]), 2, "usage");
  });

  it("renames a preference, lists its alias and removes it", async () => {
    expect((await cli(s, ["prefs", "create", "shop", "prefs", "old_name", "--type", "int", "--default", "1"])).code).toBe(0);
    expect((await cli(s, ["publish", "shop", "prefs", "old_name"])).code).toBe(0);
    const r = await cli(s, ["rename", "shop", "prefs", "old_name", "new_name", "--json"]);
    expect(json(r)).toMatchObject({ key: "new_name", alias: { key: "old_name", endsAt: null } });
    expect(json(await cli(s, ["aliases", "list", "shop", "prefs", "new_name", "--json"]))).toEqual([{ key: "old_name", endsAt: null }]);
    expectFailure(await cli(s, ["rename", "shop", "prefs", "new_name", "theme", "--json"]), 5, "key_in_use");
    expect(json(await cli(s, ["aliases", "remove", "shop", "prefs", "new_name", "old_name", "--json"]))).toEqual({ ok: true });
    expect(json(await cli(s, ["aliases", "list", "shop", "prefs", "new_name", "--json"]))).toEqual([]);
    expectFailure(await cli(s, ["aliases", "remove", "shop", "prefs", "new_name", "old_name", "--json"]), 4, "alias_not_found");
  });

  it("edits a preference through a pending revision, and refuses a migrating publish", async () => {
    const edit = await cli(s, ["prefs", "edit", "shop", "prefs", "font_size", "--constraints", '{"min":8,"max":60}', "--note", "bigger screens"]);
    expect(edit.code).toBe(0);
    expect(edit.stdout).toContain("class widening");
    expect(edit.stdout).toContain("constraints.max: 40 -> 60");
    expect(edit.stdout).toContain("Publish it: prefbase revision publish shop prefs font_size");
    expect(json(await cli(s, ["revision", "show", "shop", "prefs", "font_size", "--json"]))).toMatchObject({ version: 2, class: "widening" });
    expect(json(await cli(s, ["revision", "publish", "shop", "prefs", "font_size", "--json"]))).toMatchObject({ version: 2, class: "widening" });

    const migrating = await cli(s, ["prefs", "edit", "shop", "prefs", "font_size", "--type", "string", "--default", '"14"', "--constraints", "null"]);
    expect(migrating.code).toBe(0);
    expect(migrating.stdout).toContain("class migrating");
    expect(migrating.stdout).toContain("Discard it: prefbase revision discard shop prefs font_size");
    const refused = expectFailure(await cli(s, ["revision", "publish", "shop", "prefs", "font_size", "--json"]), 3, "needs_migration");
    expect(refused.hint).toMatch(/converter/);
    // The pending revision blocks another edit until it is discarded.
    expectFailure(await cli(s, ["prefs", "edit", "shop", "prefs", "font_size", "--default", "16", "--json"]), 3, "revision_pending");
    expect(json(await cli(s, ["revision", "discard", "shop", "prefs", "font_size", "--json"]))).toEqual({ ok: true });
    expectFailure(await cli(s, ["revision", "show", "shop", "prefs", "font_size", "--json"]), 4, "no_pending_revision");

    expectFailure(await cli(s, ["prefs", "edit", "shop", "prefs", "font_size", "--type", "function", "--json"]), 3, "function_needs_session");
    expectFailure(await cli(s, ["prefs", "create", "shop", "prefs", "fn", "--type", "function", "--default", "1", "--json"]), 3, "function_needs_session");
    expectFailure(await cli(s, ["prefs", "create", "shop", "prefs", "x", "--type", "string", "--default", "light", "--json"]), 2, "usage");
  });

  it("gets, sets and unsets values, for a project segment and for one user", async () => {
    const set = await cli(s, ["values", "set", "shop", "site", 'motd="Closed on Sunday"', "--json"]);
    expect(json(set)).toMatchObject({ values: { motd: "Closed on Sunday" }, sources: { motd: "project" }, revision: 1 });
    expect((await cli(s, ["values", "get", "shop", "site"])).stdout).toContain('motd  "Closed on Sunday"  project');
    expectFailure(await cli(s, ["values", "set", "shop", "site", "motd=1", "--json"]), 3, "invalid_type");
    expectFailure(await cli(s, ["values", "set", "shop", "site", 'motd="x"', "--if-revision", "0", "--json"]), 3, "revision_mismatch");
    expect(json(await cli(s, ["values", "unset", "shop", "site", "motd", "--if-revision", "1", "--json"]))).toMatchObject({ values: { motd: null }, sources: { motd: "default" } });

    // An admin write never creates a user: an unknown user is not found.
    expectFailure(await cli(s, ["values", "set", "shop", "prefs", "--user", "u1", 'theme="dark"', "--json"]), 4, "user_not_found");
    const unknown = json(await cli(s, ["values", "get", "shop", "prefs", "--user", "u1", "--json"]));
    expect(unknown).toMatchObject({ registered: false, values: { theme: "light" } });

    // An app's read registers the user.
    const made = await cli(s, ["tokens", "create", "shop", "--name", "web", "--scope", "ro", "--json"]);
    const appToken = json<{ token: string }>(made).token;
    const read = await fetch(`${s.url}/api/v1/projects/shop/users/u1/segments/prefs`, { headers: { authorization: `Bearer ${appToken}` } });
    expect(read.status).toBe(200);
    expect(json(await cli(s, ["values", "set", "shop", "prefs", "--user", "u1", 'theme="dark"', "font_size=18", "--json"]))).toMatchObject({
      registered: true,
      values: { theme: "dark", font_size: 18 },
      sources: { theme: "user", font_size: "user" },
    });
    expect(json(await cli(s, ["values", "unset", "shop", "prefs", "font_size", "--user", "u1", "--json"]))).toMatchObject({ values: { font_size: 14 }, sources: { font_size: "default" } });
    expect(json(await cli(s, ["users", "list", "shop", "--json"]))).toMatchObject({ users: [{ userId: "u1" }], next: null });
    expectFailure(await cli(s, ["values", "set", "shop", "site", "motd", "--json"]), 2, "usage");
  });

  it("creates a token once, lists and revokes it, and cannot make an admin token", async () => {
    const human = await cli(s, ["tokens", "create", "shop", "--name", "worker", "--scope", "rw"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toMatch(/^pbp_[A-Za-z0-9_-]{43}\n$/);
    expect(human.stderr).toContain("This is the only time the server shows it");
    const list = json<{ id: string; name: string; prefix: string }[]>(await cli(s, ["tokens", "list", "shop", "--json"]));
    const worker = list.find((t) => t.name === "worker");
    expect(worker?.prefix).toBe(human.stdout.slice(0, 12));
    expect(JSON.stringify(list)).not.toContain(human.stdout.trim());
    expect(json(await cli(s, ["tokens", "revoke", "shop", worker?.id ?? "", "--json"]))).toEqual({ ok: true, revoked: worker?.id });
    expectFailure(await cli(s, ["tokens", "revoke", "shop", "no-such-id", "--json"]), 4, "token_not_found");

    expectFailure(await cli(s, ["tokens", "create", "--admin", "--name", "more", "--json"]), 3, "admin_token_not_allowed");
    expect(json<{ name: string }[]>(await cli(s, ["tokens", "list", "--admin", "--json"])).map((t) => t.name)).toEqual(["cli-test"]);
    expectFailure(await cli(s, ["tokens", "list", "--json"]), 2, "usage");
    expectFailure(await cli(s, ["tokens", "create", "shop", "--name", "x", "--json"]), 2, "usage");
  });

  it("updates, retires and restores segments and projects, and shows the audit log", async () => {
    expect((await cli(s, ["projects", "create", "tmp"])).code).toBe(0);
    expect(json(await cli(s, ["projects", "update", "tmp", "--name", "Temporary", "--description", "for a test", "--json"]))).toMatchObject({ name: "Temporary", description: "for a test" });
    expect(json(await cli(s, ["projects", "update", "tmp", "--no-description", "--json"]))).toMatchObject({ description: null });
    expect((await cli(s, ["segments", "create", "tmp", "a", "--scope", "user"])).code).toBe(0);
    expect((await cli(s, ["segments", "create", "tmp", "b", "--scope", "user"])).code).toBe(0);
    expect(json(await cli(s, ["segments", "update", "tmp", "b", "--position", "0", "--json"]))).toMatchObject({ key: "b", position: 0 });
    expect(json(await cli(s, ["segments", "rename", "tmp", "a", "c", "--json"]))).toMatchObject({ key: "c", alias: { key: "a" } });
    expect(json(await cli(s, ["segments", "retire", "tmp", "c", "--json"]))).toMatchObject({ state: "retired" });
    expect(json(await cli(s, ["segments", "restore", "tmp", "c", "--json"]))).toMatchObject({ state: "active" });
    expect(json(await cli(s, ["projects", "retire", "tmp", "--json"]))).toMatchObject({ state: "retired" });

    const audit = json<{ entries: { action: string; actor: string }[]; next: number | null }>(await cli(s, ["audit", "tmp", "--limit", "3", "--json"]));
    // Two rows in the same millisecond sort by id, so compare with the server's own page, not a fixed order.
    expect(audit).toEqual(await (await s.raw("GET", "/api/admin/projects/tmp/audit?limit=3")).json());
    expect(audit.entries.map((e) => e.action)).toContain("project.retire");
    expect(audit.entries.every((e) => e.actor.startsWith("token:"))).toBe(true);
    expect(audit.next).toBe(3);
    expect((await cli(s, ["audit", "tmp", "--limit", "1"])).stdout).toContain("More: --offset 1");
  });

  it("previews a project delete, refuses a wrong confirm, and deletes with the project key", async () => {
    for (const args of [
      ["projects", "create", "doomed"],
      ["segments", "create", "doomed", "prefs", "--scope", "user"],
      ["prefs", "create", "doomed", "prefs", "theme", "--type", "string", "--default", '"light"'],
      ["publish", "doomed", "prefs", "theme"],
    ]) {
      const r = await cli(s, args);
      expect(r.code, `${args.join(" ")}: ${r.stderr}`).toBe(0);
    }
    // An app reads with a project token: that registers a user and marks the token as used.
    const appToken = json<{ token: string }>(await cli(s, ["tokens", "create", "doomed", "--name", "web", "--scope", "rw", "--json"])).token;
    const v1 = (path: string) => fetch(`${s.url}/api/v1/projects/doomed${path}`, { headers: { authorization: `Bearer ${appToken}` } });
    expect((await v1("/users/u1/segments/prefs")).status).toBe(200);

    // Without --confirm it is a preview, and it deletes nothing. --dry-run changes nothing about a preview.
    const preview = await cli(s, ["projects", "delete", "doomed", "--json"]);
    expect(preview.code).toBe(0);
    expect(json(preview)).toEqual(await (await s.raw("GET", "/api/admin/projects/doomed/delete-preview")).json());
    expect(json(preview)).toMatchObject({ key: "doomed", state: "active", removes: { segments: 1, preferences: 1, users: 1, tokens: 1 }, tokensUsedRecently: 1 });
    expect(json(await cli(s, ["projects", "delete", "doomed", "--dry-run", "--json"]))).toEqual(json(preview));
    const human = await cli(s, ["projects", "delete", "doomed"]);
    expect(human.stdout).toMatch(/^Project doomed \(doomed\) is active\.\nA delete would remove:\n {2}ROWS +COUNT\n {2}segments +1\n/);
    expect(human.stdout).toContain("Warning: 1 token of this project was used in the last 24 hours. An app still uses it.\n");
    expect(human.stdout).toContain("To delete the project, run again with: --confirm doomed\n");
    expect((await cli(s, ["prefs", "list", "doomed", "--json"])).code).toBe(0);

    // A wrong confirm is the server's refusal. A dry run with the right one prints the request and sends nothing.
    expectFailure(await cli(s, ["projects", "delete", "doomed", "--confirm", "other", "--json"]), 3, "confirm_mismatch");
    expectFailure(await cli(s, ["projects", "delete", "doomed", "--confirm", "", "--json"]), 3, "confirm_mismatch");
    expect(json(await cli(s, ["projects", "delete", "doomed", "--confirm", "doomed", "--dry-run", "--json"]))).toEqual({
      dryRun: true,
      request: { method: "DELETE", path: "/api/admin/projects/doomed", body: { confirm: "doomed" } },
    });
    expect((await cli(s, ["prefs", "list", "doomed", "--json"])).code).toBe(0);

    // The real delete: the server's counts, its tokens stop, and the audit rows stay with no project.
    const deleted = await cli(s, ["projects", "delete", "doomed", "--confirm", "doomed", "--json"]);
    expect(deleted.code, deleted.stderr).toBe(0);
    expect(json(deleted)).toMatchObject({ key: "doomed", name: "doomed", removed: { segments: 1, preferences: 1, users: 1, tokens: 1 } });
    expectFailure(await cli(s, ["prefs", "list", "doomed", "--json"]), 4, "project_not_found");
    expectFailure(await cli(s, ["projects", "delete", "doomed", "--json"]), 4, "project_not_found");
    expectFailure(await cli(s, ["projects", "delete", "doomed", "--confirm", "doomed", "--json"]), 4, "project_not_found");
    expect((await v1("/users/u1/segments/prefs")).status).toBe(401);
    const audit = (await (await s.raw("GET", "/api/admin/audit")).json()) as { entries: { action: string }[] };
    expect(audit.entries.map((e) => e.action)).toContain("project.delete");

    // Without --json: the counts of what went, and what stayed.
    expect((await cli(s, ["projects", "create", "gone"])).code).toBe(0);
    const text = await cli(s, ["projects", "delete", "gone", "--confirm", "gone"]);
    expect(text.stdout).toMatch(/^Deleted project gone \(gone\)\.\nRemoved:\n {2}ROWS +COUNT\n(.|\n)*Audit rows kept, now with no project: \d+\.\n$/);
    expectFailure(await cli(s, ["projects", "delete", "--json"]), 2, "usage");
  });

  it("changes a draft in place, and discards a draft only with its typed key", async () => {
    const version = async () => (await (await s.raw("GET", "/api/admin/projects/shop")).json() as { definitionVersion: number }).definitionVersion;
    expect((await cli(s, ["prefs", "create", "shop", "prefs", "scratch", "--type", "int", "--default", "1"])).code).toBe(0);
    const before = await version();

    // An edit of a draft is a PATCH: no revision, no new version, and definition_version stays.
    const edit = await cli(s, ["prefs", "edit", "shop", "prefs", "scratch", "--default", "2", "--description", "a scratch draft"]);
    expect(edit.code, edit.stderr).toBe(0);
    expect(edit.stdout).toContain("Changed the draft prefs/scratch in place");
    expect(edit.stdout).toContain("default: 1 -> 2");
    expect(edit.stdout).toContain("Publish it: prefbase publish shop prefs scratch");
    expect(await version()).toBe(before);
    const shown = json<{ state: string; version: number; versions: unknown[]; definition: { default: number }; pending: unknown }>(await cli(s, ["prefs", "show", "shop", "prefs", "scratch", "--json"]));
    // The draft's version 1 is not published, so the list of published versions stays empty.
    expect([shown.state, shown.version, shown.versions.length, shown.definition.default, shown.pending]).toEqual(["draft", 1, 0, 2, null]);
    // A dry run reads the state and sends nothing.
    const dry = await cli(s, ["prefs", "edit", "shop", "prefs", "scratch", "--default", "3", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("PATCH");
    expect(json<{ definition: { default: number } }>(await cli(s, ["prefs", "show", "shop", "prefs", "scratch", "--json"])).definition.default).toBe(2);

    // Without --confirm, discard is a preview that deletes nothing.
    const preview = await cli(s, ["prefs", "discard", "shop", "prefs", "scratch"]);
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain("would be discarded");
    expect(preview.stdout).toContain("--confirm scratch");
    expect((await cli(s, ["prefs", "show", "shop", "prefs", "scratch"])).code).toBe(0);
    // The server refuses a confirm that is not the key.
    expectFailure(await cli(s, ["prefs", "discard", "shop", "prefs", "scratch", "--confirm", "other", "--json"]), 3, "confirm_mismatch");
    // A dry run with --confirm prints the request and sends nothing.
    const dryDiscard = await cli(s, ["prefs", "discard", "shop", "prefs", "scratch", "--confirm", "scratch", "--dry-run"]);
    expect(dryDiscard.stdout).toContain("DELETE");
    expect((await cli(s, ["prefs", "show", "shop", "prefs", "scratch"])).code).toBe(0);

    const gone = await cli(s, ["prefs", "discard", "shop", "prefs", "scratch", "--confirm", "scratch"]);
    expect(gone.code, gone.stderr).toBe(0);
    expect(gone.stdout).toContain("Discarded the draft prefs/scratch (int, 1 version row)");
    expectFailure(await cli(s, ["prefs", "show", "shop", "prefs", "scratch", "--json"]), 4, "preference_not_found");
    expect(await version()).toBe(before);
    // The key can be created again.
    expect((await cli(s, ["prefs", "create", "shop", "prefs", "scratch", "--type", "int", "--default", "1"])).code).toBe(0);

    // Only a draft can be discarded: the preview and the real call refuse a public preference.
    expectFailure(await cli(s, ["prefs", "discard", "shop", "prefs", "theme", "--json"]), 3, "not_draft");
    expectFailure(await cli(s, ["prefs", "discard", "shop", "prefs", "theme", "--confirm", "theme", "--json"]), 3, "not_draft");
    // A public preference still gets a revision from edit.
    const rev = await cli(s, ["prefs", "edit", "shop", "prefs", "theme", "--description", "the colour scheme"]);
    expect(rev.stdout).toContain("Pending revision of prefs/theme");
    expect((await cli(s, ["revision", "discard", "shop", "prefs", "theme"])).code).toBe(0);
  });

  it("shows a function's status, refreshes it, and refuses function source in create and edit before any write", async () => {
    expect((await cli(s, ["projects", "create", "tv"])).code).toBe(0);
    expect((await cli(s, ["segments", "create", "tv", "media", "--scope", "user"])).code).toBe(0);
    // Only a signed-in admin can put function source in service.
    await publishAsPerson(s, "tv", "media", "genres", {
      type: "list",
      element: { type: "string" },
      default: [],
      functions: { options: { source: GENRES_SOURCE, fallback: ["drama"] } },
    });
    await publishAsPerson(s, "tv", "media", "moods", {
      type: "string",
      default: "calm",
      functions: { options: { source: "async function run() { throw new Error('the mood API is down') }", fallback: ["calm"] } },
    });

    const hash = createHash("sha256").update(GENRES_SOURCE, "utf8").digest("hex").slice(0, 12);
    const before = await cli(s, ["prefs", "show", "tv", "media", "genres"]);
    expect(before.code).toBe(0);
    expect(before.stdout).toContain(`  functions:\n    options: source sha256 ${hash}, ttl 3600 s, fallback ["drama"]\n      serving: the fallback (no run has finished yet), stale: no\n`);
    // The human output shows the hash, never the code.
    expect(before.stdout).not.toContain("async function");

    const refreshed = await cli(s, ["prefs", "refresh", "tv", "media", "genres", "--kind", "options", "--json"]);
    expect(refreshed.code, refreshed.stdout).toBe(0);
    expect(json(refreshed)).toMatchObject({ kind: "options", ok: true, error: null, status: { source: "function", stale: false, error: null, errorCount: 0 } });
    const human = await cli(s, ["prefs", "refresh", "tv", "media", "genres", "--kind", "options"]);
    expect(human.stdout).toMatch(/^Ran the options function of media\/genres in \d+ ms\.\n {2}serving: the result made \d{4}-.+Z, stale: no\n {2}last run: /);
    const detail = json<{ functions: { options: { source: string } } }>(await cli(s, ["prefs", "show", "tv", "media", "genres", "--json"]));
    expect(detail).toEqual(await (await s.raw("GET", "/api/admin/projects/tv/segments/media/preferences/genres")).json());
    expect(detail.functions.options.source).toBe("function");

    // A failed run: exit 1, and the server's answer in the error body.
    const failed = expectFailure(await cli(s, ["prefs", "refresh", "tv", "media", "moods", "--kind", "options", "--json"]), 1, "function_failed");
    expect(failed).toMatchObject({ key: "moods", refresh: { ok: false, error: { code: "threw" }, status: { source: "function_error", error: "threw" } } });
    expect((await cli(s, ["prefs", "show", "tv", "media", "moods"])).stdout).toContain("serving: the fallback (the last run failed), stale: no");
    expectFailure(await cli(s, ["prefs", "refresh", "tv", "media", "genres", "--kind", "default", "--json"]), 4, "function_not_found");
    expectFailure(await cli(s, ["prefs", "refresh", "tv", "media", "genres", "--json"]), 2, "usage");
    expectFailure(await cli(s, ["prefs", "refresh", "tv", "media", "genres", "--kind", "both", "--json"]), 2, "usage");
    expect(json(await cli(s, ["prefs", "refresh", "tv", "media", "genres", "--kind", "options", "--dry-run", "--json"]))).toEqual({
      dryRun: true,
      request: { method: "POST", path: "/api/admin/projects/tv/segments/media/preferences/genres/functions/options/refresh" },
    });
    expect((await cli(s, ["prefs", "refresh", "--help"])).stdout).toContain("use prefbase prefs test");

    // The CLI sends function source as it is. The scratch token has no functions scope, so the server refuses an edit
    // of a preference with functions, and the CLI prints the server's message and hint.
    const { fetch: recorded, sent } = recordingFetch();
    const edit = expectFailure(await cli(s, ["prefs", "edit", "tv", "media", "genres", "--description", "Genres", "--json"], { fetch: recorded }), 3, "function_needs_session");
    expect(edit.hint).toContain("functions scope");
    // The edit reads the state first (a draft changes in place), then sends the revision.
    expect(sent).toEqual(["GET /api/admin/projects/tv/segments/media/preferences/genres", "POST /api/admin/projects/tv/segments/media/preferences/genres/revision"]);
    expectFailure(await cli(s, ["revision", "show", "tv", "media", "genres", "--json"]), 4, "no_pending_revision");
    const refusedEdit = await cli(s, ["prefs", "edit", "tv", "media", "genres", "--description", "Genres"]);
    expect(refusedEdit.code).toBe(3);
    expect(refusedEdit.stderr).toContain("code: function_needs_session (HTTP 403)");
    expect(refusedEdit.stderr).toContain("hint: sign in to the admin UI, or make an admin token with the functions scope");
    const definition = JSON.stringify({ type: "string", default: "hi", functions: { default: { source: "async function run() { return 'hello' }" } } });
    expectFailure(await cli(s, ["prefs", "create", "tv", "media", "greeting", "--definition", definition, "--json"]), 3, "function_needs_session");
    // A test run needs the scope too.
    const code = join(s.dir, "greeting.js");
    await writeFile(code, "async function run() { return 'hello' }");
    expectFailure(await cli(s, ["prefs", "test", "tv", "media", "genres", "--kind", "default", "--source-file", code, "--json"]), 3, "function_needs_session");

    // With the functions scope, the same token commands stage, test and publish function source.
    const scoped = { url: s.url, token: await scopedToken(s) };
    expect((await cli(scoped, ["prefs", "create", "tv", "media", "greeting", "--definition", definition])).code).toBe(0);
    const tested = await cli(scoped, ["prefs", "test", "tv", "media", "greeting", "--kind", "default", "--source-file", code]);
    expect(tested.code, tested.stderr).toBe(0);
    expect(tested.stdout).toMatch(/^Tested the default function code for media\/greeting: passed in \d+ ms \(\d+ ms of CPU time\)\. Nothing was saved\.\n {2}result: "hello"\n/);
    expect(tested.stdout).not.toContain("async function");
    await writeFile(code, "async function run() { console.log('about to fail'); throw new Error('no greeting today') }");
    const failedTest = expectFailure(await cli(scoped, ["prefs", "test", "tv", "media", "greeting", "--kind", "default", "--source-file", code, "--json"]), 1, "function_failed");
    expect(failedTest).toMatchObject({ key: "greeting", test: { ok: false, error: { code: "threw" }, logs: ["about to fail"] } });
    expect(json(await cli(scoped, ["publish", "tv", "media", "greeting", "--json"]))).toMatchObject({ key: "greeting", state: "public" });
    expectFailure(await cli(scoped, ["prefs", "test", "tv", "media", "greeting", "--kind", "both", "--json"]), 2, "usage");
  });

  it("shows and refreshes the functions of a map, a list of objects and a list, with each fallback by its slot", async () => {
    expect((await cli(s, ["projects", "create", "home"])).code).toBe(0);
    expect((await cli(s, ["segments", "create", "home", "prefs", "--scope", "user"])).code).toBe(0);
    const places = 'async function run(ctx) { return [{ value: "work", label: "Work" }, "home"]; }';
    const people = 'async function run(ctx) { return [{ value: { name: "Ann" }, label: "Ann" }, { value: { name: "Bob" } }]; }';
    const channels = 'async function run(ctx) { return ["news", "sport"]; }';
    // A map's options are its keys. A list of objects offers whole objects. A default function works on a list.
    await publishAsPerson(s, "home", "prefs", "labels", { type: "map", element: { type: "string" }, default: {}, functions: { options: { source: places, fallback: [{ value: "work", label: "Work" }, "school"] } } });
    await publishAsPerson(s, "home", "prefs", "contacts", {
      type: "list",
      element: { type: "object", fields: { name: { type: "string", required: true } } },
      default: [],
      functions: { options: { source: people, fallback: [{ value: { name: "Ann" }, label: "Ann" }] } },
    });
    await publishAsPerson(s, "home", "prefs", "channels", { type: "list", element: { type: "string" }, default: [], functions: { default: { source: channels } } });
    const hash = (source: string) => createHash("sha256").update(source, "utf8").digest("hex").slice(0, 12);
    const show = async (key: string) => (await cli(s, ["prefs", "show", "home", "prefs", key])).stdout;

    const waiting = "\n      serving: the fallback (no run has finished yet), stale: no\n";
    expect(await show("labels")).toContain(`    options: source sha256 ${hash(places)}, ttl 3600 s, fallback keys ["work","school"]${waiting}`);
    expect(await show("contacts")).toContain(`    options: source sha256 ${hash(people)}, ttl 3600 s, fallback objects [{"name":"Ann"}]${waiting}`);
    expect(await show("channels")).toContain(`    default: source sha256 ${hash(channels)}, ttl 3600 s${waiting}`);

    for (const [key, kind] of [["labels", "options"], ["contacts", "options"], ["channels", "default"]] as const) {
      const refreshed = await cli(s, ["prefs", "refresh", "home", "prefs", key, "--kind", kind, "--json"]);
      expect(refreshed.code, refreshed.stdout).toBe(0);
      expect(json(refreshed)).toMatchObject({ kind, ok: true, error: null, status: { source: "function", stale: false, error: null } });
      const after = await show(key);
      expect(after).toMatch(/\n {6}serving: the result made \d{4}-.+Z, stale: no\n/);
      // The human output shows the hash, never the code.
      expect(after).not.toContain("async function");
    }
  });
});
