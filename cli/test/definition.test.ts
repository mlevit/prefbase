import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, definitionFile, DIALECTS, expectFailure, GENRES_SOURCE, json, printed, publishAsPerson, recordingFetch, scopedToken, scratch, seedUsers, type Scratch } from "./harness.js";

interface Plan {
  plan_hash: string;
  definition_version: number;
  items: { action: string; segment?: string; key?: string; class?: string; impact?: { stored: unknown }; migration?: { fromVersion: number; toVersion: number; counts: Record<string, number> } }[];
  summary: { changes: number; applicable: boolean; create: number; revise: number };
  blocked: { code: string; hint: string }[];
}

for (const { dialect, available } of DIALECTS) {
  describe.skipIf(!available)(`${dialect}: export, diff and apply`, () => {
    let s: Scratch;
    beforeAll(async () => {
      s = await scratch(dialect);
    });
    afterAll(async () => {
      await s.stop();
      for (const text of printed) expect(text).not.toContain(s.token);
    });

    /** Writes a definition file into the scratch folder and returns its path. */
    async function file(name: string, content: unknown): Promise<string> {
      const path = join(s.dir, name);
      await writeFile(path, `${JSON.stringify(content, null, 2)}\n`);
      return path;
    }

    /** Changes preferences of segment `prefs` in a definition file on disk, found by key. */
    async function edit(path: string, changes: Record<string, Record<string, unknown>>): Promise<void> {
      const doc = JSON.parse(await readFile(path, "utf8")) as { segments: { key: string; preferences: Record<string, unknown>[] }[] };
      for (const p of doc.segments.find((x) => x.key === "prefs")?.preferences ?? []) Object.assign(p, changes[p.key as string]);
      await writeFile(path, JSON.stringify(doc));
    }

    /** Applies a file for real: the dry run, then --confirm with its hash. */
    async function applied(path: string, ...flags: string[]): Promise<Plan> {
      const dry = await cli(s, ["apply", path, ...flags, "--json"]);
      expect(dry.code).toBe(0);
      const plan = json<Plan>(dry);
      const real = await cli(s, ["apply", path, ...flags, "--confirm", plan.plan_hash, "--json"]);
      expect(real.code, real.stdout).toBe(0);
      return plan;
    }

    it("apply without --confirm is a dry run: it prints the plan and changes nothing", async () => {
      const path = await file("dry.json", definitionFile("dry"));
      const r = await cli(s, ["apply", path, "--create-project", "--json"]);
      expect(r.code).toBe(0);
      const plan = json<Plan>(r);
      expect(plan.summary).toMatchObject({ applicable: true, create: 8 });
      expect(plan.plan_hash).toMatch(/^[0-9a-f]{64}$/);
      // The CLI prints the server's own plan.
      const server = await s.raw("POST", "/api/admin/projects/dry/definition/plan", { definition: definitionFile("dry"), createProject: true });
      expect(plan).toEqual(await server.json());
      expectFailure(await cli(s, ["prefs", "list", "dry", "--json"]), 4, "project_not_found");

      // --dry-run with --confirm is still a dry run.
      const both = await cli(s, ["apply", path, "--create-project", "--confirm", plan.plan_hash, "--dry-run", "--json"]);
      expect(both.code).toBe(0);
      expectFailure(await cli(s, ["prefs", "list", "dry", "--json"]), 4, "project_not_found");

      const human = await cli(s, ["apply", path, "--create-project"]);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain("create   preference prefs/theme: public, string");
      expect(human.stdout).toContain(`To apply this plan, run: prefbase apply ${path} --create-project --confirm ${plan.plan_hash}`);
    });

    it("apply --confirm with the dry run's hash applies, and the same file again applies nothing", async () => {
      const path = await file("app.json", definitionFile("app"));
      const plan = await applied(path, "--create-project");
      const list = await cli(s, ["prefs", "list", "app", "--json"]);
      expect(json<{ key: string; state: string }[]>(list).map((p) => `${p.key}:${p.state}`)).toEqual(["beta:draft", "font_size:public", "tags:public", "theme:public", "motd:public"]);

      const again = await cli(s, ["apply", path, "--json"]);
      expect(again.code).toBe(0);
      expect(json<Plan>(again).summary.changes).toBe(0);
      expect(json<Plan>(again).definition_version).toBeGreaterThan(plan.definition_version);
      const human = await cli(s, ["apply", path]);
      expect(human.stdout).toContain("Nothing to apply");
    });

    it("export writes the server's file pretty-printed, and diff of it shows no change", async () => {
      await applied(await file("exp-in.json", definitionFile("exp")), "--create-project");
      const out = join(s.dir, "exp.json");
      const r = await cli(s, ["export", "exp", "--out", out, "--json"]);
      expect(r.code).toBe(0);
      const server = await (await s.raw("GET", "/api/admin/projects/exp/definition")).json();
      expect(await readFile(out, "utf8")).toBe(`${JSON.stringify(server, null, 2)}\n`);
      expect(json(r)).toEqual({ written: out, project: "exp", definition_version: (server as { definition_version: number }).definition_version });

      // Without --out, the file goes to stdout.
      expect((await cli(s, ["export", "exp"])).stdout).toBe(`${JSON.stringify(server, null, 2)}\n`);

      const diff = await cli(s, ["diff", out, "--json"]);
      expect(diff.code).toBe(0);
      expect(json<Plan>(diff).summary.changes).toBe(0);
    });

    it("apply prints each change with its class and impact, and refuses a wrong hash", async () => {
      await applied(await file("cls-in.json", definitionFile("cls")), "--create-project");
      const out = join(s.dir, "cls.json");
      await cli(s, ["export", "cls", "--out", out]);
      // A new default is safe. A higher max is widening.
      await edit(out, { theme: { default: "dark" }, font_size: { constraints: { min: 8, max: 60 } } });

      const dry = await cli(s, ["apply", out, "--dry-run"]);
      expect(dry.code).toBe(0);
      expect(dry.stdout).toContain("revise   preference prefs/theme: class safe");
      expect(dry.stdout).toContain("revise   preference prefs/font_size: class widening");
      expect(dry.stdout).toContain("constraints.max: 40 -> 60");
      expect(dry.stdout).toMatch(/impact: 0 stored values, 0 fail the new definition, \d+ follow the default/);

      const plan = json<Plan>(await cli(s, ["apply", out, "--json"]));
      expect(plan.items.filter((i) => i.action === "revise").map((i) => `${i.key}:${i.class}`)).toEqual(["font_size:widening", "theme:safe"]);

      const wrong = expectFailure(await cli(s, ["apply", out, "--confirm", "0".repeat(64), "--json"]), 3, "plan_changed");
      expect(wrong.plan_hash).toBe(plan.plan_hash);
      // A hash made with other flags is wrong too: the hash covers them.
      expectFailure(await cli(s, ["apply", out, "--prune", "--confirm", plan.plan_hash, "--json"]), 3, "plan_changed");
      expect((await cli(s, ["diff", out, "--json"])).code).toBe(0);
      // Nothing was applied.
      const after = json<Plan>(await cli(s, ["diff", out, "--json"]));
      expect(after.summary.revise).toBe(2);

      const real = await cli(s, ["apply", out, "--confirm", plan.plan_hash, "--json"]);
      expect(real.code).toBe(0);
      expect(json(real)).toMatchObject({ project: "cls", plan_hash: plan.plan_hash, definition_version: plan.definition_version + 2 });
    });

    it("refuses a file older than the server's definition_version, unless --force", async () => {
      await applied(await file("old-in.json", definitionFile("old")), "--create-project");
      const old = join(s.dir, "old.json");
      await cli(s, ["export", "old", "--out", old]);
      // Someone else changes the server after the export.
      expect((await cli(s, ["deprecate", "old", "prefs", "tags"])).code).toBe(0);
      await edit(old, { theme: { default: "system" } });

      const stale = expectFailure(await cli(s, ["apply", old, "--json"]), 3, "stale_definition");
      expect(stale.next).toContain("prefbase export old");
      const human = await cli(s, ["apply", old]);
      expect(human.code).toBe(3);
      expect(human.stderr).toContain("code: stale_definition (HTTP 409)");
      expect(human.stderr).toContain("next: run prefbase export old");

      const diff = await cli(s, ["diff", old]);
      expect(diff.code).toBe(0);
      expect(diff.stdout).toContain("apply refuses this file without --force");

      const forced = await cli(s, ["apply", old, "--force", "--json"]);
      expect(forced.code).toBe(0);
      // The old file would undo the deprecation: the plan says so.
      expect(json<Plan>(forced).items.some((i) => i.key === "tags" && i.action === "move")).toBe(true);
    });

    it("refuses a migrating change with the server's hint, and applies nothing", async () => {
      await applied(await file("mig-in.json", definitionFile("mig")), "--create-project");
      const out = join(s.dir, "mig.json");
      await cli(s, ["export", "mig", "--out", out]);
      await edit(out, { font_size: { type: "string", default: "14", constraints: { maxLength: 4 } } });

      const r = expectFailure(await cli(s, ["apply", out, "--json"]), 3, "needs_migration");
      expect(r.hint).toMatch(/converter/);
      expect(r.blocked).toEqual([expect.objectContaining({ segment: "prefs", key: "font_size", code: "needs_migration" })]);
      const human = await cli(s, ["apply", out]);
      expect(human.code).toBe(3);
      expect(human.stderr).toContain("revise   preference prefs/font_size: class migrating");
      expect(human.stderr).toContain("converters that fit:");
      expect(human.stderr).toContain("blocked prefs/font_size: needs_migration");
      // Even with a hash, a blocked plan applies nothing.
      expectFailure(await cli(s, ["apply", out, "--confirm", "0".repeat(64), "--json"]), 3, "needs_migration");
      const prefs = json<{ key: string; definition: { type: string } }[]>(await cli(s, ["prefs", "list", "mig", "--json"]));
      expect(prefs.find((p) => p.key === "font_size")?.definition.type).toBe("int");
    });

    it("carries a migrate block: the plan shows the migration, apply runs it, and export and apply of the result change nothing", async () => {
      await applied(await file("blk-in.json", definitionFile("blk")), "--create-project");
      await seedUsers(s, "blk", "prefs", { u1: { font_size: 20 }, u2: { font_size: 30 } });
      const out = join(s.dir, "blk.json");
      expect((await cli(s, ["export", "blk", "--out", out])).code).toBe(0);
      // font_size is at version 1, and the block names the version it migrates from.
      await edit(out, { font_size: { type: "string", default: "14", constraints: { maxLength: 4 }, migrate: { "1": { kind: "format" } } } });

      const diff = await cli(s, ["diff", out]);
      expect(diff.code).toBe(0);
      expect(diff.stdout).toContain('migrates the stored values from version 1 to 2 with {"kind":"format","onFail":"default"}');
      expect(diff.stdout).toContain("2 stored values: 2 converted, 0 unchanged, 0 defaulted, 0 dropped, 0 failed");
      const plan = await applied(out);
      expect(plan.items.find((i) => i.key === "font_size")).toMatchObject({ action: "revise", class: "migrating", migration: { fromVersion: 1, toVersion: 2, counts: { total: 2, converted: 2 } } });
      const read = await cli(s, ["values", "get", "blk", "prefs", "--user", "u1", "--json"]);
      expect(json<{ values: { font_size: unknown } }>(read).values.font_size).toBe("20");

      // The export keeps the block, keyed by the version the run migrated from. Applying the export changes nothing.
      const first = join(s.dir, "blk-1.json");
      expect((await cli(s, ["export", "blk", "--out", first])).code).toBe(0);
      const exported = JSON.parse(await readFile(first, "utf8")) as { segments: { key: string; preferences: Record<string, unknown>[] }[] };
      const fontSize = exported.segments.find((x) => x.key === "prefs")?.preferences.find((p) => p.key === "font_size");
      expect(fontSize).toMatchObject({ type: "string", migrate: { "1": { kind: "format", onFail: "default" } } });
      const same = await cli(s, ["apply", first, "--json"]);
      expect(same.code, same.stdout).toBe(0);
      expect(json<Plan>(same).summary.changes).toBe(0);
      // The file with the hand-written block is older than the server, and its block is past its version: it changes nothing too.
      const old = await cli(s, ["apply", out, "--json"]);
      expect(old.code, old.stdout).toBe(0);
      expect(json<Plan>(old).summary.changes).toBe(0);
      const second = join(s.dir, "blk-2.json");
      expect((await cli(s, ["export", "blk", "--out", second])).code).toBe(0);
      expect(await readFile(second, "utf8")).toBe(await readFile(first, "utf8"));
    });

    it("sends the reserved type function to the server, which refuses it for a token without the functions scope, and reads a file from stdin", async () => {
      const fn = definitionFile("fn");
      (fn.segments as { preferences: Record<string, unknown>[] }[])[0]?.preferences.push({ key: "greeting", type: "function", default: "hi" });
      const path = await file("fn.json", fn);
      expectFailure(await cli(s, ["apply", path, "--create-project", "--json"]), 3, "function_needs_session");
      expectFailure(await cli(s, ["diff", path, "--create-project", "--json"]), 3, "function_needs_session");
      expectFailure(await cli(s, ["prefs", "list", "fn", "--json"]), 4, "project_not_found");

      const piped = await cli(s, ["apply", "-", "--create-project", "--json"], { stdin: JSON.stringify(definitionFile("piped")) });
      expect(piped.code).toBe(0);
      expect(json<Plan>(piped).summary.create).toBe(8);
      expectFailure(await cli(s, ["apply", "-", "--json"], { stdin: "not json" }), 3, "invalid_file");
    });

    it("carries options and default functions: export holds the source, unchanged source passes, and the server decides on new or changed source", async () => {
      await applied(await file("fns-in.json", definitionFile("fns")), "--create-project");
      // The signed-in admin puts the first function source in service.
      await publishAsPerson(s, "fns", "prefs", "genres", {
        type: "list",
        element: { type: "string" },
        default: [],
        functions: { options: { source: GENRES_SOURCE, fallback: ["drama"] } },
      });
      const out = join(s.dir, "fns.json");
      expect((await cli(s, ["export", "fns", "--out", out])).code).toBe(0);
      type Pref = Record<string, unknown> & { key: string; functions?: Record<string, Record<string, unknown>> };
      const exported = JSON.parse(await readFile(out, "utf8")) as { definition_version: number; segments: { key: string; preferences: Pref[] }[] };
      const prefsOf = (doc: typeof exported) => doc.segments.find((x) => x.key === "prefs")?.preferences ?? [];
      expect(prefsOf(exported).find((p) => p.key === "genres")?.functions).toEqual({ options: { source: GENRES_SOURCE, ttlSeconds: 3600, fallback: [{ value: "drama" }] } });

      // The exported file compares equal.
      const same = await cli(s, ["diff", out]);
      expect(same.code).toBe(0);
      expect(same.stdout).toContain("Summary: 0 create, 0 revise");

      // Unchanged source passes through: another change of the file applies with the admin token.
      await edit(out, { theme: { description: "Light or dark" } });
      const plan = await applied(out);
      expect(plan.items.filter((i) => i.action === "revise").map((i) => i.key)).toEqual(["theme"]);
      // A hand-written spelling of the same function is the same function: a bare fallback value and no ttlSeconds.
      // A dropped label would be a change: the label is part of the fallback.
      const respelled = JSON.parse(await readFile(out, "utf8")) as typeof exported;
      respelled.definition_version = plan.definition_version + 1;
      const genres = prefsOf(respelled).find((p) => p.key === "genres");
      if (genres === undefined) throw new Error("no genres in the export");
      genres.functions = { options: { source: GENRES_SOURCE, fallback: ["drama"] } };
      const same2 = await cli(s, ["apply", await file("fns-respelled.json", respelled), "--json"]);
      expect(same2.code, same2.stdout).toBe(0);
      expect(json<Plan>(same2).summary.changes).toBe(0);

      // Any other change of a preference with a function: the new definition holds the function source, so the
      // server's plan refuses it for a token without the functions scope. The CLI sends the plan, never the apply.
      genres.description = "Genres to show";
      const { fetch: planned, sent: plannedSent } = recordingFetch();
      const described = expectFailure(await cli(s, ["apply", await file("fns-described.json", respelled), "--json"], { fetch: planned }), 3, "function_needs_session");
      expect(described.blocked).toEqual([expect.objectContaining({ segment: "prefs", key: "genres", code: "function_needs_session" })]);
      expect(plannedSent).toEqual(["POST /api/admin/projects/fns/definition/plan"]);
      delete genres.description;

      // Changed source: the server's plan refuses it for that token, and the CLI prints the refusal.
      genres.functions = { options: { source: GENRES_SOURCE.replace("western", "noir"), fallback: ["drama"] } };
      const changed = await file("fns-changed.json", respelled);
      const refusedChange = expectFailure(await cli(s, ["apply", changed, "--json"]), 3, "function_needs_session");
      expect(refusedChange.blocked).toEqual([expect.objectContaining({ segment: "prefs", key: "genres", code: "function_needs_session" })]);
      expect(refusedChange.hint).toContain("functions scope");
      const humanRefusal = await cli(s, ["apply", changed]);
      expect(humanRefusal.code).toBe(3);
      expect(humanRefusal.stderr).toContain("blocked prefs/genres: function_needs_session");
      const diff = await cli(s, ["diff", changed]);
      expect(diff.code).toBe(0);
      expect(diff.stdout).toContain("refused  preference prefs/genres: function_needs_session");
      expect(diff.stdout).not.toContain("noir");

      // With the functions scope, the same file applies: the changed source waits as a pending revision, and the
      // token publishes it.
      const scoped = { url: s.url, token: await scopedToken(s) };
      const dry = json<Plan>(await cli(scoped, ["apply", changed, "--json"]));
      expect(dry.items.find((i) => i.key === "genres")).toMatchObject({ action: "revise", pending: true });
      const real = await cli(scoped, ["apply", changed, "--confirm", dry.plan_hash, "--json"]);
      expect(real.code, real.stdout).toBe(0);
      expect(json(await cli(scoped, ["revision", "publish", "fns", "prefs", "genres", "--json"]))).toMatchObject({ key: "genres" });
      const republished = JSON.parse((await cli(s, ["export", "fns"])).stdout) as typeof exported;
      expect(prefsOf(republished).find((p) => p.key === "genres")?.functions?.options?.source).toBe(GENRES_SOURCE.replace("western", "noir"));
      respelled.definition_version = republished.definition_version;

      // A new preference with function source is refused for a token without the scope.
      prefsOf(respelled).push({ key: "greeting", type: "string", nullable: false, default: "hi", state: "public", functions: { default: { source: "async function run() { return 'hello' }" } } });
      const added = expectFailure(await cli(s, ["apply", await file("fns-new.json", respelled), "--json"]), 3, "function_needs_session");
      expect(added.blocked).toEqual([expect.objectContaining({ segment: "prefs", key: "greeting", code: "function_needs_session" })]);

      // A token may remove the functions: the plan shows the function by its hash, never its code.
      prefsOf(respelled).pop();
      delete genres.functions;
      const removed = await cli(s, ["apply", await file("fns-removed.json", respelled), "--dry-run"]);
      expect(removed.code, removed.stderr).toBe(0);
      expect(removed.stdout).toMatch(/functions\.options: source sha256 [0-9a-f]{12}, ttl 3600 s, fallback \["drama"\] -> -/);
      expect(removed.stdout).not.toContain("async function");
    });

    it("carries the functions of a map, a list of objects and a list through export, diff and apply", async () => {
      await applied(await file("kinds-in.json", definitionFile("kinds")), "--create-project");
      const places = 'async function run(ctx) { return ["work", "home"]; }';
      const people = 'async function run(ctx) { return [{ value: { name: "Ann" }, label: "Ann" }]; }';
      const channels = 'async function run(ctx) { return ["news"]; }';
      await publishAsPerson(s, "kinds", "prefs", "labels", { type: "map", element: { type: "string" }, default: {}, functions: { options: { source: places, fallback: ["work", { value: "home", label: "Home" }] } } });
      await publishAsPerson(s, "kinds", "prefs", "contacts", {
        type: "list",
        element: { type: "object", fields: { name: { type: "string", required: true } } },
        default: [],
        functions: { options: { source: people, fallback: [{ value: { name: "Ann" }, label: "Ann" }] } },
      });
      await publishAsPerson(s, "kinds", "prefs", "channels", { type: "list", element: { type: "string" }, default: [], functions: { default: { source: channels } } });

      const out = join(s.dir, "kinds.json");
      expect((await cli(s, ["export", "kinds", "--out", out])).code).toBe(0);
      type Pref = Record<string, unknown> & { key: string; functions?: Record<string, unknown> };
      const exported = JSON.parse(await readFile(out, "utf8")) as { definition_version: number; segments: { key: string; preferences: Pref[] }[] };
      const prefsOf = (doc: typeof exported) => doc.segments.find((x) => x.key === "prefs")?.preferences ?? [];
      const fns = Object.fromEntries(prefsOf(exported).map((p) => [p.key, p.functions]));
      expect(fns.labels).toEqual({ options: { source: places, ttlSeconds: 3600, fallback: [{ value: "work" }, { value: "home", label: "Home" }] } });
      expect(fns.contacts).toEqual({ options: { source: people, ttlSeconds: 3600, fallback: [{ value: { name: "Ann" }, label: "Ann" }] } });
      expect(fns.channels).toEqual({ default: { source: channels, ttlSeconds: 3600 } });

      // The exported file compares equal, and so does a bare map key in place of { value }.
      expect((await cli(s, ["diff", out])).stdout).toContain("Summary: 0 create, 0 revise");
      const labels = prefsOf(exported).find((p) => p.key === "labels");
      if (labels === undefined) throw new Error("no labels in the export");
      labels.functions = { options: { source: places, fallback: ["work", { value: "home", label: "Home" }] } };
      const respelled = await cli(s, ["diff", await file("kinds-respelled.json", exported), "--json"]);
      expect(json<Plan>(respelled).summary.changes).toBe(0);

      // Any admin token may remove the functions. The plan names each fallback by its slot, and never shows the code.
      for (const p of prefsOf(exported)) delete p.functions;
      const path = await file("kinds-removed.json", exported);
      const removed = await cli(s, ["apply", path, "--dry-run"]);
      expect(removed.code, removed.stderr).toBe(0);
      expect(removed.stdout).toMatch(/functions\.options: source sha256 [0-9a-f]{12}, ttl 3600 s, fallback keys \["work","home"\] -> -/);
      expect(removed.stdout).toMatch(/functions\.options: source sha256 [0-9a-f]{12}, ttl 3600 s, fallback objects \[\{"name":"Ann"\}\] -> -/);
      expect(removed.stdout).toMatch(/functions\.default: source sha256 [0-9a-f]{12}, ttl 3600 s -> -/);
      expect(removed.stdout).not.toContain("async function");
      await applied(path);
      const after = JSON.parse((await cli(s, ["export", "kinds"])).stdout) as typeof exported;
      expect(prefsOf(after).filter((p) => p.functions !== undefined)).toEqual([]);
    });
  });
}
