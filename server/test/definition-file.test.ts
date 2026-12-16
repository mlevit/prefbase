import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { DAY_MS, pathOf, type DefinitionFile, type DefinitionPlan, type FilePreference } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, T0, type CallOptions, type Harness } from "./http-helpers.js";

const HELM = JSON.parse(readFileSync(new URL("./fixtures/definition/helm.json", import.meta.url), "utf8")) as DefinitionFile;
const PATH = "/api/admin/projects/helm/definition";

/** A copy of the Helm-like file of 40 preferences, at a definition_version. */
function helm(version = 0): DefinitionFile {
  return { ...structuredClone(HELM), definition_version: version };
}

function prefOf(file: DefinitionFile, segment: string, key: string): FilePreference {
  const p = file.segments.find((s) => s.key === segment)?.preferences.find((x) => x.key === key);
  if (!p) throw new Error(`no ${segment}/${key} in the file`);
  return p;
}

type Auth = Pick<CallOptions, "cookie" | "token">;

async function signIn(h: Harness): Promise<{ cookie: Auth; token: Auth; adminToken: string }> {
  const cookie = await setUp(h);
  const made = await json<{ token: string }>(await h.call("POST", "/api/admin/admin-tokens", { cookie, body: { name: "cli" } }));
  return { cookie: { cookie }, token: { token: made.token }, adminToken: made.token };
}

async function plan(h: Harness, auth: Auth, file: DefinitionFile, extra: Record<string, unknown> = {}): Promise<Response> {
  return h.call("POST", `${PATH}/plan`, { ...auth, body: { definition: file, ...extra } });
}

/** Plans the file, then applies it with the plan's hash. Returns the plan and the apply's answer. */
async function planAndApply(h: Harness, auth: Auth, file: DefinitionFile, extra: Record<string, unknown> = {}): Promise<{ plan: DefinitionPlan; res: Response }> {
  const res = await plan(h, auth, file, extra);
  expect(res.status).toBe(200);
  const p = await json<DefinitionPlan>(res);
  return { plan: p, res: await h.call("PUT", PATH, { ...auth, body: { definition: file, plan_hash: p.plan_hash, ...extra } }) };
}

async function exported(h: Harness, auth: Auth): Promise<DefinitionFile> {
  const res = await h.call("GET", PATH, auth);
  expect(res.status).toBe(200);
  return json<DefinitionFile>(res);
}

const actions = (p: DefinitionPlan) => p.items.filter((i) => i.action !== "unchanged").map((i) => `${i.action} ${i.target} ${i.segment ?? ""}${i.key !== undefined ? `/${i.key}` : ""}`);

describe("pathOf", () => {
  it("finds the fewest moves the MOVES table allows, and none back to draft", () => {
    const verbs = (from: Parameters<typeof pathOf>[0], to: Parameters<typeof pathOf>[1]) => pathOf(from, to)?.map((s) => s.verb) ?? null;
    expect(verbs("draft", "retired")).toEqual(["publish", "deprecate", "retire"]);
    expect(verbs("public", "retired")).toEqual(["deprecate", "retire"]);
    expect(verbs("retired", "public")).toEqual(["restore", "restore"]);
    expect(verbs("deprecated", "public")).toEqual(["restore"]);
    expect(verbs("public", "public")).toEqual([]);
    expect(verbs("public", "draft")).toBeNull();
  });
});

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} definition plan and apply`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
    });

    /** A server with the Helm file applied: definition_version 40. */
    async function applied(): Promise<{ h: Harness; auth: Auth; adminToken: string; planHash: string }> {
      const h = harness(db());
      const { cookie, adminToken } = await signIn(h);
      const { plan: p, res } = await planAndApply(h, cookie, helm(), { createProject: true });
      expect(res.status).toBe(200);
      return { h, auth: cookie, adminToken, planHash: p.plan_hash };
    }

    it("builds a project of 40 preferences from a file, and the second apply of the same file is a no-op", async () => {
      const h = harness(db());
      const { cookie } = await signIn(h);
      await expectError(await plan(h, cookie, helm()), 404, "project_not_found");
      await expectError(await plan(h, cookie, { ...helm(), project: "other" }, { createProject: true }), 400, "invalid_request");

      const first = await json<DefinitionPlan>(await plan(h, cookie, helm(), { createProject: true }));
      expect(first.blocked).toEqual([]);
      expect(first.summary).toEqual({ create: 47, unchanged: 0, revise: 0, move: 0, rename: 0, retire: 0, refused: 0, changes: 47, applicable: true });
      expect(first.items[0]).toEqual({ target: "project", action: "create", segment: "helm" });
      expect(first.plan_hash).toMatch(/^[0-9a-f]{64}$/);
      // The same file and options give the same hash.
      expect((await json<DefinitionPlan>(await plan(h, cookie, helm(), { createProject: true }))).plan_hash).toBe(first.plan_hash);

      const res = await h.call("PUT", PATH, { ...cookie, body: { definition: helm(), plan_hash: first.plan_hash, createProject: true } });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ project: "helm", plan_hash: first.plan_hash, definition_version: 40 });

      // Every type and every preference is there, published.
      const out = await exported(h, cookie);
      expect(out.definition_version).toBe(40);
      expect(out.segments.map((s) => [s.key, s.preferences.length])).toEqual([
        ["supervisors", 11],
        ["usage", 5],
        ["models", 4],
        ["capture", 6],
        ["disk", 3],
        ["ui", 11],
      ]);
      const all = out.segments.flatMap((s) => s.preferences);
      expect(new Set(all.map((p) => p.type))).toEqual(new Set(["int", "double", "string", "bool", "list", "map"]));
      expect(all.every((p) => p.state === "public" && typeof p.nullable === "boolean")).toBe(true);
      expect(prefOf(out, "supervisors", "issues_priority")).toEqual({
        key: "issues_priority",
        type: "list",
        element: { type: "string" },
        nullable: false,
        default: ["p0", "p1", "p2"],
        constraints: { enum: ["p0", "p1", "p2", "p3", "p4"], maxItems: 5 },
        description: "The priorities the issues supervisor starts",
        state: "public",
      });

      // The export plans as all unchanged, and so does the first file again: it is not stale, because it changes nothing.
      const again = await json<DefinitionPlan>(await plan(h, cookie, out));
      expect(again.summary).toMatchObject({ changes: 0, unchanged: 46, applicable: true });
      const second = await planAndApply(h, cookie, helm(), { createProject: true });
      expect(second.plan.summary.changes).toBe(0);
      expect(second.res.status).toBe(200);
      expect(await json(second.res)).toMatchObject({ definition_version: 40 });

      // Each step of the first apply wrote its audit row with the plan hash, plus one summary row. The no-op wrote none.
      const rows = await db().query<{ action: string; after_json: string }>("SELECT action, after_json FROM audit WHERE after_json LIKE ?", [`%${first.plan_hash}%`]);
      const count = (a: string) => rows.filter((r) => r.action === a).length;
      expect([count("project.create"), count("segment.create"), count("preference.create"), count("preference.publish"), count("definition.apply")]).toEqual([1, 6, 40, 40, 1]);
      expect(rows).toHaveLength(88);
      expect(await db().query("SELECT action FROM audit WHERE action = 'definition.apply'")).toHaveLength(1);
    });

    it("publishes a safe and a widening change at once, through a revision", async () => {
      const { h, auth } = await applied();
      const file = helm(40);
      prefOf(file, "supervisors", "pr_every").default = 2;
      prefOf(file, "disk", "warn").description = "Percent used that warns";
      prefOf(file, "models", "low").constraints = { enum: ["haiku", "sonnet", "opus", "fable"] };
      prefOf(file, "ui", "board_zoom").constraints = { min: 0.5, max: 4 };
      const { plan: p, res } = await planAndApply(h, auth, file);
      expect(res.status).toBe(200);
      const revises = p.items.filter((i) => i.action === "revise");
      expect(revises.map((i) => `${i.key ?? ""} ${i.class ?? ""}`).sort()).toEqual(["board_zoom widening", "low widening", "pr_every safe", "warn safe"]);
      expect(revises.find((i) => i.key === "pr_every")?.changes).toEqual([{ field: "default", before: 1, after: 2 }]);
      expect(revises.find((i) => i.key === "pr_every")?.impact).toMatchObject({ stored: { users: 0, project: 0 }, failing: 0, followingDefault: 1 });
      expect(await json(res)).toMatchObject({ definition_version: 44 });
      const out = await exported(h, auth);
      expect(prefOf(out, "supervisors", "pr_every").default).toBe(2);
      expect(prefOf(out, "models", "low").constraints).toEqual({ enum: ["haiku", "sonnet", "opus", "fable"] });
      // The revision went through version 2, published.
      const detail = await json<{ version: number; versions: { version: number; publishedBy: string }[] }>(
        await h.call("GET", "/api/admin/projects/helm/segments/supervisors/preferences/pr_every", auth),
      );
      expect(detail.version).toBe(2);
      expect(detail.versions.map((v) => v.version)).toEqual([2, 1]);
    });

    it("refuses a migrating change with needs_migration and applies nothing of the file", async () => {
      const { h, auth } = await applied();
      const file = helm(40);
      prefOf(file, "usage", "ceiling").constraints = { enum: [60, 70, 80, 90, 95] };
      prefOf(file, "supervisors", "pr_every").default = 5;
      const p = await json<DefinitionPlan>(await plan(h, auth, file));
      const ceiling = p.items.find((i) => i.key === "ceiling");
      expect(ceiling).toMatchObject({ action: "revise", class: "migrating", converters: ["map", "default"] });
      expect(ceiling?.reasons).toEqual(["migrating: enum narrowed: 50 removed"]);
      expect(p.summary.applicable).toBe(false);
      expect(p.blocked).toEqual([expect.objectContaining({ segment: "usage", key: "ceiling", code: "needs_migration", status: 422 }) as unknown]);
      const res = await h.call("PUT", PATH, { ...auth, body: { definition: file, plan_hash: p.plan_hash } });
      const body = await expectError(res, 422, "needs_migration");
      expect(body.hint).toContain("map, default");
      const out = await exported(h, auth);
      expect(out.definition_version).toBe(40);
      expect(prefOf(out, "supervisors", "pr_every").default).toBe(1);
    });

    it("moves states through the lifecycle, and refuses a move back to draft", async () => {
      const { h, auth } = await applied();
      const sunset = T0 + 30 * DAY_MS;
      let file = helm(40);
      Object.assign(prefOf(file, "ui", "density"), { state: "deprecated", sunset, replacedBy: "ui/theme" });
      let step = await planAndApply(h, auth, file);
      expect(step.res.status).toBe(200);
      expect(actions(step.plan)).toEqual(["move preference ui/density"]);
      expect(step.plan.items.find((i) => i.key === "density")).toMatchObject({ from: "public", to: "deprecated", steps: ["deprecate"], sunset, replacedBy: "ui/theme" });
      let out = await exported(h, auth);
      expect(prefOf(out, "ui", "density")).toMatchObject({ state: "deprecated", sunset, replacedBy: "ui/theme" });

      // The export of a deprecated preference plans as unchanged. Another sunset on it is refused.
      expect((await json<DefinitionPlan>(await plan(h, auth, out))).summary.changes).toBe(0);
      file = structuredClone(out);
      prefOf(file, "ui", "density").sunset = sunset + DAY_MS;
      expect((await json<DefinitionPlan>(await plan(h, auth, file))).blocked).toEqual([expect.objectContaining({ key: "density", code: "invalid_transition" }) as unknown]);

      file = structuredClone(out);
      Object.assign(prefOf(file, "ui", "density"), { state: "retired", sunset: undefined, replacedBy: undefined });
      step = await planAndApply(h, auth, file);
      expect(step.res.status).toBe(200);
      expect(step.plan.items.find((i) => i.key === "density")).toMatchObject({ action: "move", steps: ["retire"] });

      out = await exported(h, auth);
      file = structuredClone(out);
      prefOf(file, "ui", "density").state = "public";
      step = await planAndApply(h, auth, file);
      expect(step.res.status).toBe(200);
      expect(step.plan.items.find((i) => i.key === "density")).toMatchObject({ action: "move", from: "retired", to: "public", steps: ["restore", "restore"] });

      out = await exported(h, auth);
      prefOf(out, "ui", "density").state = "draft";
      const back = await json<DefinitionPlan>(await plan(h, auth, out));
      expect(back.items.find((i) => i.key === "density")).toMatchObject({ action: "refused", code: "invalid_transition", expected: "from public: deprecate (to deprecated)" });
    });

    it("creates drafts as drafts, and deprecated and retired preferences through their moves", async () => {
      const { h, auth } = await applied();
      const file = helm(40);
      file.segments[5]?.preferences.push(
        { key: "beta_board", type: "bool", default: false, state: "draft" },
        { key: "old_layout", type: "string", default: "grid", state: "deprecated", sunset: T0 + DAY_MS, replacedBy: "ui/density" },
        { key: "older_layout", type: "string", default: "list", state: "retired" },
      );
      const { plan: p, res } = await planAndApply(h, auth, file);
      expect(res.status).toBe(200);
      expect(actions(p)).toEqual(["create preference ui/beta_board", "create preference ui/old_layout", "create preference ui/older_layout"]);
      const out = await exported(h, auth);
      expect(["beta_board", "old_layout", "older_layout"].map((k) => prefOf(out, "ui", k).state)).toEqual(["draft", "deprecated", "retired"]);
      expect(prefOf(out, "ui", "old_layout")).toMatchObject({ sunset: T0 + DAY_MS, replacedBy: "ui/density" });

      // A draft is not served, so a file changes it in place: a revise with no class, no new version, and
      // definition_version stays.
      Object.assign(prefOf(out, "ui", "beta_board"), { default: true, description: "A board in beta" });
      let step = await planAndApply(h, auth, out);
      expect(step.res.status).toBe(200);
      const revise = step.plan.items.find((i) => i.key === "beta_board");
      expect(revise).toMatchObject({ action: "revise", draft: true, changes: [{ field: "default", before: false, after: true }, { field: "description", after: "A board in beta" }] });
      expect(revise).not.toHaveProperty("class");
      expect(step.plan.blocked).toEqual([]);
      expect(await json(step.res)).toMatchObject({ definition_version: out.definition_version });
      const versions = await db().query<{ version: number; published_at: number | null; default_json: string }>(
        "SELECT v.version, v.published_at, v.default_json FROM preference_version v JOIN preference p ON p.id = v.preference_id WHERE p.key = 'beta_board'",
      );
      expect(versions).toEqual([{ version: 1, published_at: null, default_json: "true" }]);
      expect((await json<DefinitionPlan>(await plan(h, auth, out))).summary.changes).toBe(0);

      // A file that leaves the draft out never discards it, prune or not.
      const without = structuredClone(out);
      const ui = without.segments.find((s) => s.key === "ui");
      if (ui) ui.preferences = ui.preferences.filter((p) => p.key !== "beta_board");
      const pruned = await json<DefinitionPlan>(await plan(h, auth, without, { prune: true }));
      expect(pruned.items.find((i) => i.key === "beta_board")).toMatchObject({ action: "unchanged", state: "draft" });

      // A changed draft that the file publishes: the change lands before the publish.
      Object.assign(prefOf(out, "ui", "beta_board"), { default: false, state: "public" });
      step = await planAndApply(h, auth, out);
      expect(step.res.status).toBe(200);
      expect(actions(step.plan)).toEqual(["revise preference ui/beta_board", "move preference ui/beta_board"]);
      expect(prefOf(await exported(h, auth), "ui", "beta_board")).toMatchObject({ state: "public", default: false, description: "A board in beta" });
      expect(await json(step.res)).toMatchObject({ definition_version: out.definition_version + 1 });
    });

    it("refuses a stale file unless forced, and answers plan_changed when the plan moved on", async () => {
      const { h, auth } = await applied();
      const file = helm(0);
      prefOf(file, "ui", "theme").default = "dark";
      const stale = await expectError(await plan(h, auth, file), 409, "stale_definition");
      expect(stale.hint).toContain("export");
      expect((await plan(h, auth, file, { force: true })).status).toBe(200);
      expect((await plan(h, auth, file, { expected_definition_version: 40 })).status).toBe(200);

      // A user writes a value of the preference the plan revises: its stored-value counts change, so does the hash.
      const p = await json<DefinitionPlan>(await plan(h, auth, file, { force: true }));
      const token = await json<{ token: string }>(await h.call("POST", "/api/admin/projects/helm/tokens", { ...auth, body: { name: "helm-app", scope: "rw" } }));
      const write = await h.call("PATCH", "/api/v1/projects/helm/users/u1/segments/ui", { token: token.token, body: { set: { theme: "light" } } });
      expect(write.status).toBe(200);
      await expectError(await h.call("PUT", PATH, { ...auth, body: { definition: file, plan_hash: p.plan_hash, force: true } }), 409, "plan_changed");
      await expectError(await h.call("PUT", PATH, { ...auth, body: { definition: file, plan_hash: "0".repeat(64), force: true } }), 409, "plan_changed");
      // Other options than the plan's change the hash too.
      const fresh = await json<DefinitionPlan>(await plan(h, auth, file, { force: true }));
      expect(fresh.plan_hash).not.toBe(p.plan_hash);
      await expectError(await h.call("PUT", PATH, { ...auth, body: { definition: file, plan_hash: fresh.plan_hash, force: true, prune: true } }), 409, "plan_changed");
      expect(prefOf(await exported(h, auth), "ui", "theme").default).toBe("system");
      expect((await h.call("PUT", PATH, { ...auth, body: { definition: file, plan_hash: fresh.plan_hash, force: true } })).status).toBe(200);
      expect(prefOf(await exported(h, auth), "ui", "theme").default).toBe("dark");
    });

    it("retires what the file leaves out only with prune, a whole segment included", async () => {
      const { h, auth } = await applied();
      const file = helm(40);
      const capture = file.segments.find((s) => s.key === "capture");
      if (!capture) throw new Error("no capture segment");
      capture.preferences = capture.preferences.filter((p) => p.key !== "tool_output");
      file.segments = file.segments.filter((s) => s.key !== "disk");

      const kept = await json<DefinitionPlan>(await plan(h, auth, file));
      expect(kept.summary.changes).toBe(0);
      expect(kept.items.find((i) => i.key === "tool_output")).toMatchObject({ action: "unchanged", note: "not in the file: prune retires it" });
      expect(kept.items.find((i) => i.target === "segment" && i.segment === "disk")).toMatchObject({ action: "unchanged" });

      const { plan: p, res } = await planAndApply(h, auth, file, { prune: true });
      expect(res.status).toBe(200);
      expect(actions(p)).toEqual([
        "retire preference capture/tool_output",
        "retire segment disk",
        "retire preference disk/crit",
        "retire preference disk/self_heal",
        "retire preference disk/warn",
      ]);
      expect(p.items.find((i) => i.key === "tool_output")).toMatchObject({ from: "public", steps: ["deprecate", "retire"] });
      const out = await exported(h, auth);
      expect(prefOf(out, "capture", "tool_output").state).toBe("retired");
      expect(out.segments.map((s) => s.key)).not.toContain("disk");
    });

    it("renames once through renamedFrom, and refuses a stale file that creates the old key again", async () => {
      const { h, auth } = await applied();
      const file = helm(40);
      Object.assign(prefOf(file, "ui", "density"), { key: "layout_density", renamedFrom: "density" });
      const { plan: p, res } = await planAndApply(h, auth, file);
      expect(res.status).toBe(200);
      expect(actions(p)).toEqual(["rename preference ui/layout_density"]);
      const detail = await json<{ aliases: { key: string }[] }>(await h.call("GET", "/api/admin/projects/helm/segments/ui/preferences/layout_density", auth));
      expect(detail.aliases).toEqual([{ key: "density", endsAt: null }]);

      const twice = await json<DefinitionPlan>(await plan(h, auth, { ...file, definition_version: 41 }));
      expect(twice.summary.changes).toBe(0);

      const old = await json<DefinitionPlan>(await plan(h, auth, helm(0), { force: true }));
      expect(old.items.find((i) => i.key === "density")).toMatchObject({ action: "refused", code: "alias_live" });
    });

    it("refuses a function preference: function_not_available for a person, function_needs_session for a token", async () => {
      const h = harness(db());
      const { cookie, token } = await signIn(h);
      const file = helm(0);
      file.segments[0]?.preferences.push({ key: "computed", type: "function", default: 1 });
      const p = await json<DefinitionPlan>(await plan(h, cookie, file, { createProject: true }));
      expect(p.items.find((i) => i.key === "computed")).toMatchObject({ action: "refused", code: "function_not_available" });
      await expectError(await h.call("PUT", PATH, { ...cookie, body: { definition: file, plan_hash: p.plan_hash, createProject: true } }), 422, "function_not_available");
      await expectError(await plan(h, token, file, { createProject: true }), 403, "function_needs_session");
      await expectError(await h.call("PUT", PATH, { ...token, body: { definition: file, plan_hash: p.plan_hash, createProject: true } }), 403, "function_needs_session");
      expect(await db().query("SELECT id FROM project")).toEqual([]);
    });

    it("keeps user values out of the audit rows and the log, and stamps each apply row with the plan hash", async () => {
      const { h, auth, adminToken } = await applied();
      const token = await json<{ token: string }>(await h.call("POST", "/api/admin/projects/helm/tokens", { ...auth, body: { name: "helm-app", scope: "rw" } }));
      const marker = "secret-value-7f3a";
      const write = await h.call("PATCH", "/api/v1/projects/helm/users/u1/segments/ui", { token: token.token, body: { set: { pinned_projects: [marker], column_widths: { a: 799 } } } });
      expect(write.status).toBe(200);
      const file = helm(40);
      prefOf(file, "ui", "pinned_projects").constraints = { maxItems: 30, maxLength: 40 };
      prefOf(file, "ui", "column_widths").constraints = { min: 40, max: 900, maxItems: 30 };
      const { plan: p, res } = await planAndApply(h, auth, file);
      expect(res.status).toBe(200);
      // The admin's preview shows samples of stored values. The audit rows never do.
      expect(JSON.stringify(p.items)).toContain(marker);
      expect(p.items.find((i) => i.key === "pinned_projects")?.impact).toMatchObject({ stored: { users: 1, project: 0 }, failing: 0 });
      const rows = await db().query<{ action: string; after_json: string | null; before_json: string | null }>("SELECT action, before_json, after_json FROM audit");
      expect(JSON.stringify(rows)).not.toContain(marker);
      // Compare parsed values, not text: ids, hashes and times may hold the digits 799 by chance.
      const numbers = (v: unknown): unknown[] => (v === null || typeof v !== "object" ? [v] : Object.values(v).flatMap(numbers));
      expect(rows.flatMap((r) => [r.before_json, r.after_json]).flatMap((j) => (j === null ? [] : numbers(JSON.parse(j))))).not.toContain(799);
      const stamped = rows.filter((r) => r.after_json?.includes(p.plan_hash));
      expect(stamped.map((r) => r.action).sort()).toEqual([
        "definition.apply",
        "preference.revision.create",
        "preference.revision.create",
        "preference.revision.publish",
        "preference.revision.publish",
      ]);
      const log = h.lines.join("\n");
      for (const secret of [marker, token.token, adminToken]) expect(log).not.toContain(secret);
    });

    it("refuses a file that lists a key twice or mixes up its lifecycle fields", async () => {
      const { h, auth } = await applied();
      const dup = helm(40);
      dup.segments[0]?.preferences.push({ key: "pr_every", type: "int", default: 1 });
      await expectError(await plan(h, auth, dup), 422, "invalid_definition");
      const sunsetOnPublic = helm(40);
      prefOf(sunsetOnPublic, "ui", "theme").sunset = T0 + DAY_MS;
      await expectError(await plan(h, auth, sunsetOnPublic), 422, "invalid_definition");
      const unknownField = helm(40) as unknown as { segments: { preferences: Record<string, unknown>[] }[] };
      (unknownField.segments[0]?.preferences[0] ?? {}).colour = "red";
      await expectError(await plan(h, auth, unknownField as unknown as DefinitionFile), 400, "invalid_request");
      const badReplacement = helm(40);
      Object.assign(prefOf(badReplacement, "ui", "density"), { state: "deprecated", replacedBy: "ui/nope" });
      const p = await json<DefinitionPlan>(await plan(h, auth, badReplacement));
      expect(p.blocked).toEqual([expect.objectContaining({ key: "density", code: "preference_not_found" }) as unknown]);
    });
  });
}
