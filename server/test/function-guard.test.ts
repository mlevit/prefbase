import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, PROXY_ENV, PROXY_SECRET, type CallOptions, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

/**
 * Every admin route that changes something, by class:
 * - `publish`: it can store function source, put it in service or run it with the network and the env. Only a person
 *   who signed in, or an admin token with the functions scope, may do that (`function_needs_session`): this file
 *   proves the refusal on each one for a token without the scope, and that a scoped token passes. A plan writes
 *   nothing, so an unscoped token's plan answers 200 and refuses the item that brings in function source.
 * - `none`: it cannot. A new route fails the first test until it is added here, so nobody adds a publish route
 *   without the guard by mistake.
 */
const CLASSES: Record<string, "publish" | "none"> = {
  "post /api/admin/projects/{project}/segments/{segment}/preferences": "publish",
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/publish": "publish",
  // An edit of a draft in place stores function source, as a create does.
  "patch /api/admin/projects/{project}/segments/{segment}/preferences/{key}": "publish",
  // A discard of a draft removes function source: it puts none in service.
  "delete /api/admin/projects/{project}/segments/{segment}/preferences/{key}": "none",
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision": "publish",
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision/publish": "publish",
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/move": "publish",
  "post /api/admin/projects/{project}/definition/plan": "publish",
  "put /api/admin/projects/{project}/definition": "publish",
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/functions/test": "publish",
  // The test run of a preference that does not exist yet (the New sheet).
  "post /api/admin/projects/{project}/segments/{segment}/functions/test": "publish",
  // A migration publishes its pending revision, and an undo publishes the old definition again.
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision/migrate": "publish",
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/migration/undo": "publish",
  // The replacement must be public already: a replace puts no function source in service.
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/replace": "none",
  // It runs code that a person published already, so an admin token may start it.
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/functions/{kind}/refresh": "none",
  "post /api/admin/setup": "none",
  "post /api/admin/login": "none",
  "post /api/admin/logout": "none",
  "post /api/admin/projects": "none",
  "patch /api/admin/projects/{project}": "none",
  "delete /api/admin/projects/{project}": "none",
  "post /api/admin/projects/{project}/retire": "none",
  "post /api/admin/projects/{project}/purge-retired": "none",
  "post /api/admin/projects/{project}/segments": "none",
  "patch /api/admin/projects/{project}/segments/{segment}": "none",
  "post /api/admin/projects/{project}/segments/{segment}/rename": "none",
  "post /api/admin/projects/{project}/segments/{segment}/retire": "none",
  "post /api/admin/projects/{project}/segments/{segment}/restore": "none",
  "delete /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision": "none",
  "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/rename": "none",
  "delete /api/admin/projects/{project}/segments/{segment}/preferences/{key}/aliases/{oldKey}": "none",
  "patch /api/admin/projects/{project}/segments/{segment}/values": "none",
  "patch /api/admin/projects/{project}/users/{user}/segments/{segment}/values": "none",
  "post /api/admin/projects/{project}/tokens": "none",
  "delete /api/admin/projects/{project}/tokens/{id}": "none",
  "post /api/admin/admin-tokens": "none",
  "delete /api/admin/admin-tokens/{id}": "none",
};

const ADMIN = "/api/admin/projects/demo";
const PREFS = `${ADMIN}/segments/prefs/preferences`;
const SOURCE = "async function run() { return ['a', 'b'] }";
const definition = () => ({ type: "string", default: "a", functions: { options: { source: SOURCE, fallback: ["a"] } } });
const withFunctions = (key: string) => ({ key, ...definition() });

/** One call of a publish route: its request, after the setup that makes it meaningful. */
interface Scenario {
  setup?: (h: Harness, person: CallOptions) => Promise<void>;
  method: string;
  path: string;
  /** The body, made with the caller's own credential (a plan hash depends on who plans). */
  body?: (h: Harness, auth: CallOptions) => Promise<unknown>;
  /** The status a person gets: proof that the scenario would really publish. */
  ok: number;
  /** What an admin token without the functions scope gets, when it is not 403 `function_needs_session`. */
  token?: (res: Response) => Promise<void>;
  /** What an admin token with the functions scope gets, when it is not `ok` and an audit row by the token. */
  scoped?: (res: Response) => Promise<void>;
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} the function guard on every publish route`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });

    // Trusted-proxy mode, so the same harness has a person (the proxy with its secret) and a header without the secret.
    const person: CallOptions = { headers: { "x-forwarded-user": "alice@example.test", "x-prefbase-proxy-secret": PROXY_SECRET } };
    const noSecret: CallOptions = { headers: { "x-forwarded-user": "alice@example.test" } };
    const call = (h: Harness, s: Scenario, auth: CallOptions, body: unknown) => h.call(s.method, s.path, { ...auth, ...(body !== undefined ? { body } : {}) });
    const expectOk = async (res: Response, status = 200) => {
      expect([res.status, res.status >= 300 ? await res.text() : ""]).toEqual([status, ""]);
    };
    /** The body of a real run: the dry run's plan hash as confirm, planned with the caller's own credential. */
    const confirmOf = async (h: Harness, auth: CallOptions, path: string) => {
      const res = await h.call("POST", path, { ...auth, body: {} });
      expect(res.status).toBe(200);
      return { confirm: (await json<{ planHash: string }>(res)).planHash };
    };
    const fileWith = async (h: Harness, auth: CallOptions) => {
      const file = await json<{ segments: { key: string; preferences: unknown[] }[] }>(await h.call("GET", `${ADMIN}/definition`, auth));
      file.segments.find((s) => s.key === "prefs")?.preferences.push(withFunctions("from_file"));
      return file;
    };

    const SCENARIOS: Record<string, Scenario> = {
      "post /api/admin/projects/{project}/segments/{segment}/preferences": { method: "POST", path: PREFS, body: () => Promise.resolve({ key: "made", definition: definition() }), ok: 201 },
      "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/publish": {
        setup: async (h, p) => expectOk(await h.call("POST", PREFS, { ...p, body: { key: "draft_fn", definition: definition() } }), 201),
        method: "POST",
        path: `${PREFS}/draft_fn/publish`,
        ok: 200,
      },
      "patch /api/admin/projects/{project}/segments/{segment}/preferences/{key}": {
        setup: async (h, p) => expectOk(await h.call("POST", PREFS, { ...p, body: { key: "plain_draft", definition: { type: "string", default: "a" } } }), 201),
        method: "PATCH",
        path: `${PREFS}/plain_draft`,
        body: () => Promise.resolve({ patch: { functions: definition().functions } }),
        ok: 200,
      },
      "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision": {
        method: "POST",
        path: `${PREFS}/theme/revision`,
        body: () => Promise.resolve({ patch: { constraints: null, functions: { options: { source: SOURCE, fallback: ["light"] } } } }),
        ok: 201,
      },
      "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision/publish": {
        setup: async (h, p) => expectOk(await h.call("POST", `${PREFS}/font_size/revision`, { ...p, body: { patch: { functions: { default: { source: "async function run() { return 12 }" } } } } }), 201),
        method: "POST",
        path: `${PREFS}/font_size/revision/publish`,
        ok: 200,
      },
      "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/move": {
        // A restore of a retired preference that holds function source. The draft to public publish is proven below.
        setup: async (h, p) => {
          await expectOk(await h.call("POST", PREFS, { ...p, body: { key: "old_fn", definition: definition() } }), 201);
          await expectOk(await h.call("POST", `${PREFS}/old_fn/publish`, p));
          await expectOk(await h.call("POST", `${PREFS}/old_fn/move`, { ...p, body: { to: "deprecated" } }));
          await expectOk(await h.call("POST", `${PREFS}/old_fn/move`, { ...p, body: { to: "retired" } }));
        },
        method: "POST",
        path: `${PREFS}/old_fn/move`,
        body: () => Promise.resolve({ to: "deprecated" }),
        ok: 200,
      },
      "post /api/admin/projects/{project}/definition/plan": {
        method: "POST",
        path: `${ADMIN}/definition/plan`,
        body: async (h, p) => ({ definition: await fileWith(h, p) }),
        ok: 200,
        // A plan writes nothing: a token's plan answers, and refuses the item that brings in function source.
        token: async (res) => {
          expect(res.status).toBe(200);
          const plan = await json<{ items: Record<string, unknown>[]; summary: { applicable: boolean } }>(res);
          expect(plan.items.find((i) => i.key === "from_file")).toMatchObject({ action: "refused", code: "function_needs_session", status: 403 });
          expect(plan.summary.applicable).toBe(false);
        },
        // A scoped token plans as a person does: the new preference with function source comes in as a draft.
        scoped: async (res) => {
          expect(res.status).toBe(200);
          const plan = await json<{ items: Record<string, unknown>[]; summary: { applicable: boolean } }>(res);
          expect(plan.items.find((i) => i.key === "from_file")).toMatchObject({ action: "create", state: "draft" });
          expect(plan.summary.applicable).toBe(true);
        },
      },
      "put /api/admin/projects/{project}/definition": {
        method: "PUT",
        path: `${ADMIN}/definition`,
        body: async (h, p) => {
          const file = await fileWith(h, p);
          const plan = await json<{ plan_hash: string }>(await h.call("POST", `${ADMIN}/definition/plan`, { ...p, body: { definition: file } }));
          return { definition: file, plan_hash: plan.plan_hash };
        },
        ok: 200,
      },
      "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/functions/test": {
        method: "POST",
        path: `${PREFS}/theme/functions/test`,
        body: () => Promise.resolve({ kind: "default", source: "async function run() { return 'dark' }" }),
        ok: 200,
      },
      "post /api/admin/projects/{project}/segments/{segment}/functions/test": {
        method: "POST",
        path: `${ADMIN}/segments/prefs/functions/test`,
        body: () => Promise.resolve({ key: "made", kind: "default", source: "async function run() { return 'b' }", definition: { type: "string", default: "a" } }),
        ok: 200,
      },
      // A dry run writes nothing, so a token gets its plan hash. The run with it would publish function source.
      "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision/migrate": {
        setup: async (h, p) => {
          const patch = { type: "string", constraints: null, default: "14", functions: { default: { source: "async function run() { return '12' }" } } };
          await expectOk(await h.call("POST", `${PREFS}/font_size/revision`, { ...p, body: { patch, converter: { kind: "format" } } }), 201);
        },
        method: "POST",
        path: `${PREFS}/font_size/revision/migrate`,
        body: (h, auth) => confirmOf(h, auth, `${PREFS}/font_size/revision/migrate`),
        ok: 200,
      },
      "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/migration/undo": {
        setup: async (h, p) => {
          const fn = { type: "string", default: "ab", constraints: { maxLength: 9 }, functions: { default: { source: "async function run() { return 'ab' }" } } };
          await expectOk(await h.call("POST", PREFS, { ...p, body: { key: "fn_size", definition: fn } }), 201);
          await expectOk(await h.call("POST", `${PREFS}/fn_size/publish`, p));
          await expectOk(await h.call("POST", `${PREFS}/fn_size/revision`, { ...p, body: { patch: { constraints: { maxLength: 5 } }, converter: { kind: "truncate" } } }), 201);
          await expectOk(await h.call("POST", `${PREFS}/fn_size/revision/migrate`, { ...p, body: await confirmOf(h, p, `${PREFS}/fn_size/revision/migrate`) }));
        },
        method: "POST",
        path: `${PREFS}/fn_size/migration/undo`,
        body: (h, auth) => confirmOf(h, auth, `${PREFS}/fn_size/migration/undo`),
        ok: 200,
      },
    };

    it("classifies every admin route that changes something, so a new publish route cannot miss the guard", async () => {
      const h = harness(db(), PROXY_ENV);
      const doc = await json<{ paths: Record<string, Record<string, unknown>> }>(await h.call("GET", "/openapi.json"));
      const changing = Object.entries(doc.paths)
        .filter(([path]) => path.startsWith("/api/admin/"))
        .flatMap(([path, ops]) => Object.keys(ops).filter((m) => m !== "get").map((m) => `${m} ${path}`))
        .sort();
      expect(changing).toEqual(Object.keys(CLASSES).sort());
      expect(Object.keys(SCENARIOS).sort()).toEqual(
        Object.entries(CLASSES)
          .filter(([, c]) => c === "publish")
          .map(([r]) => r)
          .sort(),
      );
    });

    for (const [route, scenario] of Object.entries(SCENARIOS)) {
      it(`refuses ${route} for an admin token, a project token and a proxy header without the secret, and lets a person through`, async () => {
        const h = harness(db(), PROXY_ENV, { tick: true });
        const admin: CallOptions = { token: tokens.ADMIN_TOKEN };
        await scenario.setup?.(h, person);
        const body = await scenario.body?.(h, person);
        const tokenBody = await scenario.body?.(h, admin);
        const state = async () => ({
          // functions_json too: an edit of a draft changes its version row in place.
          versions: await db().query("SELECT preference_id, version, published_at, functions_json FROM preference_version ORDER BY preference_id, version"),
          prefs: await db().query("SELECT id, state, current_version FROM preference ORDER BY id"),
          results: await db().query("SELECT preference_id FROM function_result"),
          audit: (await db().query("SELECT id FROM audit")).length,
        });
        const before = await state();
        const byToken = await call(h, scenario, admin, tokenBody);
        if (scenario.token === undefined) await expectError(byToken, 403, "function_needs_session");
        else await scenario.token(byToken);
        await expectError(await call(h, scenario, { token: tokens.TOKEN }, body), 403, "project_token_not_allowed");
        await expectError(await call(h, scenario, noSecret, body), 401, "unauthorized");
        // Nothing changed: no definition, no state, no result, no audit row.
        expect(await state()).toEqual(before);
        await expectOk(await call(h, scenario, person, body), scenario.ok);
      });
    }

    /** An admin token with the functions scope, made by the person through the admin route. */
    const scopedToken = async (h: Harness): Promise<{ id: string; token: string }> => {
      const res = await h.call("POST", "/api/admin/admin-tokens", { ...person, body: { name: "deploy", functions: true } });
      expect(res.status).toBe(201);
      const made = await json<{ id: string; token: string; functions: boolean }>(res);
      expect(made.functions).toBe(true);
      return made;
    };

    for (const [route, scenario] of Object.entries(SCENARIOS)) {
      it(`lets an admin token with the functions scope through ${route}, and audits it as that token`, async () => {
        const h = harness(db(), PROXY_ENV, { tick: true });
        const made = await scopedToken(h);
        const scoped: CallOptions = { token: made.token };
        await scenario.setup?.(h, person);
        const body = await scenario.body?.(h, scoped);
        const res = await call(h, scenario, scoped, body);
        if (scenario.scoped !== undefined) {
          await scenario.scoped(res);
          return;
        }
        await expectOk(res, scenario.ok);
        // The newest audit row is the route's own, and it names the token as the actor.
        const [last] = await db().query<{ actor: string; action: string }>("SELECT actor, action FROM audit ORDER BY id DESC LIMIT 1");
        expect(last?.actor).toBe(`token:${made.id}`);
      });
    }

    it("never lets an admin token make an admin token, with or without the functions scope, and shows the scope", async () => {
      const h = harness(db(), PROXY_ENV, { tick: true });
      const made = await scopedToken(h);
      await expectError(await h.call("POST", "/api/admin/admin-tokens", { token: made.token, body: { name: "more", functions: true } }), 403, "admin_token_not_allowed");
      await expectError(await h.call("POST", "/api/admin/admin-tokens", { token: tokens.ADMIN_TOKEN, body: { name: "more" } }), 403, "admin_token_not_allowed");
      // The seed's token has no scope: a token is made without it unless the body asks.
      const listed = await json<{ name: string; functions: boolean }[]>(await h.call("GET", "/api/admin/admin-tokens", person));
      expect(listed.map((t) => [t.name, t.functions])).toEqual([
        ["cli", false],
        ["deploy", true],
      ]);
      expect(await json(await h.call("GET", "/api/admin/me", { token: made.token }))).toMatchObject({ method: "token", functions: true });
      expect(await json(await h.call("GET", "/api/admin/me", { token: tokens.ADMIN_TOKEN }))).toMatchObject({ method: "token", functions: false });
      expect(await json(await h.call("GET", "/api/admin/me", person))).not.toHaveProperty("functions");
      const [row] = await db().query<{ actor: string; after_json: string }>("SELECT actor, after_json FROM audit WHERE action = 'admin_token.create' AND target_id = ?", [made.id]);
      expect(row?.actor).toBe("proxy:alice@example.test");
      expect(JSON.parse(row?.after_json ?? "{}")).toMatchObject({ name: "deploy", scope: "rw", functions: true });
      // The refusal of a token without the scope names the scope in its hint.
      const refused = await expectError(await h.call("POST", PREFS, { token: tokens.ADMIN_TOKEN, body: { key: "made", definition: definition() } }), 403, "function_needs_session");
      expect(refused.hint).toContain("functions scope");
    });

    it("refuses an admin token on a draft to public move, and on a restore from deprecated to public", async () => {
      const h = harness(db(), PROXY_ENV, { tick: true });
      await expectOk(await h.call("POST", PREFS, { ...person, body: { key: "draft_fn", definition: definition() } }), 201);
      await expectError(await h.call("POST", `${PREFS}/draft_fn/move`, { token: tokens.ADMIN_TOKEN, body: { to: "public" } }), 403, "function_needs_session");
      await expectOk(await h.call("POST", `${PREFS}/draft_fn/move`, { ...person, body: { to: "public" } }));
      await expectOk(await h.call("POST", `${PREFS}/draft_fn/move`, { token: tokens.ADMIN_TOKEN, body: { to: "deprecated" } }));
      await expectError(await h.call("POST", `${PREFS}/draft_fn/move`, { token: tokens.ADMIN_TOKEN, body: { to: "public" } }), 403, "function_needs_session");
      // A token may still retire it, and may remove its function source with a revision.
      await expectOk(await h.call("POST", `${PREFS}/draft_fn/revision`, { token: tokens.ADMIN_TOKEN, body: { patch: { functions: null } } }), 201);
      await expectOk(await h.call("POST", `${PREFS}/draft_fn/revision/publish`, { token: tokens.ADMIN_TOKEN }));
      await expectOk(await h.call("POST", `${PREFS}/draft_fn/move`, { token: tokens.ADMIN_TOKEN, body: { to: "public" } }));
    });
  });
}
