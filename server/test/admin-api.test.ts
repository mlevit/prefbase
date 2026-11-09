import { beforeEach, describe, expect, it } from "vitest";
import { toOpenApiPath } from "../src/http/routes.js";
import { migrate } from "../src/db/index.js";
import type { Db } from "../src/db/types.js";
import { resolveSegment } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, PASSWORD, PROXY_ENV, PROXY_SECRET, setUp } from "./http-helpers.js";

const THEME = { type: "string", default: "light", constraints: { enum: ["light", "dark"] }, description: "Colour scheme" };

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} /api/admin`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
    });

    it("creates a project, a segment and a draft, then publishes it, all over HTTP", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      const created = await h.call("POST", "/api/admin/projects", { cookie, body: { key: "ink", name: "Ink", description: "Notes" } });
      expect(created.status).toBe(201);
      expect(await json(created)).toMatchObject({ key: "ink", name: "Ink", description: "Notes", definitionVersion: 0 });
      await expectError(await h.call("POST", "/api/admin/projects", { cookie, body: { key: "ink", name: "Again" } }), 409, "already_exists");
      await expectError(await h.call("POST", "/api/admin/projects", { cookie, body: { key: "Bad Key", name: "x" } }), 422, "invalid_key");
      await expectError(await h.call("POST", "/api/admin/projects", { cookie, body: { key: "x", name: "x", extra: 1 } }), 400, "invalid_request");

      expect(await json(await h.call("GET", "/api/admin/projects", { cookie }))).toEqual([
        expect.objectContaining({ key: "ink", name: "Ink", state: "active", definitionVersion: 0 }) as unknown,
      ]);
      expect(await json(await h.call("GET", "/api/admin/projects/ink", { cookie }))).toMatchObject({ key: "ink", state: "active" });
      await expectError(await h.call("GET", "/api/admin/projects/nope", { cookie }), 404, "project_not_found");

      const segment = await h.call("POST", "/api/admin/projects/ink/segments", { cookie, body: { key: "display", scope: "user" } });
      expect(segment.status).toBe(201);
      expect(await json(segment)).toMatchObject({ project: "ink", key: "display", scope: "user", position: 0 });

      const draft = await h.call("POST", "/api/admin/projects/ink/segments/display/preferences", { cookie, body: { key: "theme", definition: THEME, note: "first" } });
      expect(draft.status).toBe(201);
      expect(await json(draft)).toMatchObject({ key: "theme", state: "draft", version: 1 });
      const bad = await h.call("POST", "/api/admin/projects/ink/segments/display/preferences", {
        cookie,
        body: { key: "size", definition: { type: "int", default: 99, constraints: { max: 40 } } },
      });
      expect(await expectError(bad, 422, "invalid_default")).toMatchObject({ key: "size" });
      await expectError(
        await h.call("POST", "/api/admin/projects/ink/segments/display/preferences", { cookie, body: { key: "f", definition: { type: "function", default: 1 } } }),
        422,
        "function_not_available",
      );

      const before = await json<{ preferences: { key: string; state: string }[] }>(await h.call("GET", "/api/admin/projects/ink/definitions", { cookie }));
      expect(before.preferences.map((p) => [p.key, p.state])).toEqual([["theme", "draft"]]);

      const published = await h.call("POST", "/api/admin/projects/ink/segments/display/preferences/theme/publish", { cookie });
      expect(published.status).toBe(200);
      expect(await json(published)).toEqual({ key: "theme", state: "public", version: 1, definitionVersion: 1 });
      await expectError(await h.call("POST", "/api/admin/projects/ink/segments/display/preferences/theme/publish", { cookie }), 409, "not_draft");
      await expectError(await h.call("POST", "/api/admin/projects/ink/segments/display/preferences/nope/publish", { cookie }), 404, "preference_not_found");

      const after = await json<{ project: { definitionVersion: number }; preferences: { state: string; definition: unknown }[] }>(
        await h.call("GET", "/api/admin/projects/ink/definitions", { cookie }),
      );
      expect(after.project.definitionVersion).toBe(1);
      expect(after.preferences).toEqual([expect.objectContaining({ state: "public", definition: { ...THEME, nullable: false } }) as unknown]);

      const audit = await json<{ entries: { action: string; actor: string }[]; next: number | null }>(
        await h.call("GET", "/api/admin/projects/ink/audit", { cookie }),
      );
      expect(audit.entries.map((e) => e.action)).toEqual(["preference.publish", "preference.create", "segment.create", "project.create"]);
      expect(new Set(audit.entries.map((e) => e.actor))).toEqual(new Set(["admin:root"]));
      expect(audit.next).toBeNull();
      const page = await json<{ entries: { action: string }[]; next: number | null }>(await h.call("GET", "/api/admin/projects/ink/audit?limit=2&offset=1", { cookie }));
      expect(page.entries.map((e) => e.action)).toEqual(["preference.create", "segment.create"]);
      expect(page.next).toBe(3);
      await expectError(await h.call("GET", "/api/admin/projects/ink/audit?limit=0", { cookie }), 400, "invalid_request");

      // An admin read registers no user.
      expect(await json(await h.call("GET", "/api/admin/projects/ink/users", { cookie }))).toEqual({ users: [], next: null });
    });

    it("shows a project token once, stores only its hash, lists it without the secret and revokes it", async () => {
      const h = harness(db(), {}, { tick: true });
      const cookie = await setUp(h);
      await h.call("POST", "/api/admin/projects", { cookie, body: { key: "ink", name: "Ink" } });
      await expectError(await h.call("POST", "/api/admin/projects/ink/tokens", { cookie, body: { name: "app", scope: "admin" } }), 400, "invalid_request");
      await expectError(await h.call("POST", "/api/admin/projects/nope/tokens", { cookie, body: { name: "app", scope: "rw" } }), 404, "project_not_found");

      const res = await h.call("POST", "/api/admin/projects/ink/tokens", { cookie, body: { name: "ink-app", scope: "ro" } });
      expect(res.status).toBe(201);
      const made = await json<{ id: string; token: string; prefix: string }>(res);
      expect(made).toMatchObject({ name: "ink-app", scope: "ro", lastUsedAt: null, revokedAt: null, createdBy: "admin:root" });
      expect(made.prefix).toBe(made.token.slice(0, 12));

      const list = await h.call("GET", "/api/admin/projects/ink/tokens", { cookie });
      const listed = await json<Record<string, unknown>[]>(list);
      expect(listed).toHaveLength(1);
      expect(Object.keys(listed[0] ?? {}).sort()).toEqual(["createdAt", "createdBy", "id", "lastUsedAt", "name", "prefix", "revokedAt", "scope"]);
      expect(JSON.stringify(listed)).not.toContain(made.token);

      const stored = JSON.stringify(await db().query("SELECT * FROM token"));
      expect(stored).not.toContain(made.token);
      expect(stored).not.toContain(made.token.slice(12));

      expect((await h.call("DELETE", `/api/admin/projects/ink/tokens/${made.id}`, { cookie })).status).toBe(204);
      expect((await h.call("DELETE", `/api/admin/projects/ink/tokens/${made.id}`, { cookie })).status).toBe(204);
      await expectError(await h.call("DELETE", "/api/admin/projects/ink/tokens/nope", { cookie }), 404, "token_not_found");
      const revoked = await json<{ revokedAt: number | null }[]>(await h.call("GET", "/api/admin/projects/ink/tokens", { cookie }));
      expect(revoked[0]?.revokedAt).toEqual(expect.any(Number));

      const audit = await json<{ entries: { action: string; after: unknown }[] }>(await h.call("GET", "/api/admin/projects/ink/audit", { cookie }));
      expect(audit.entries.map((e) => e.action)).toEqual(["token.revoke", "token.create", "project.create"]);
      expect(JSON.stringify(audit)).not.toContain(made.token.slice(12));
    });

    it("lists admin tokens without the secret, and revokes one", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const made = await json<{ id: string; token: string }>(await h.call("POST", "/api/admin/admin-tokens", { cookie, body: { name: "cli" } }));
      const listed = await json<{ id: string; scope: string }[]>(await h.call("GET", "/api/admin/admin-tokens", { token: made.token }));
      expect(listed).toEqual([expect.objectContaining({ id: made.id, scope: "rw", name: "cli" }) as unknown]);
      expect(JSON.stringify(listed)).not.toContain(made.token);
      await expectError(await h.call("DELETE", "/api/admin/admin-tokens/nope", { cookie }), 404, "token_not_found");
      expect((await h.call("DELETE", `/api/admin/admin-tokens/${made.id}`, { cookie })).status).toBe(204);
      expect(await db().query("SELECT action FROM audit WHERE action LIKE 'admin_token.%' ORDER BY action")).toEqual([
        { action: "admin_token.create" },
        { action: "admin_token.revoke" },
      ]);
    });

    it("pages the users of a project by id, filters by prefix and never returns values", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      await h.call("POST", "/api/admin/projects", { cookie, body: { key: "ink", name: "Ink" } });
      await h.call("POST", "/api/admin/projects/ink/segments", { cookie, body: { key: "display", scope: "user" } });
      for (const userId of ["carol", "alice", "albert", "Alfred", "bob"]) {
        await resolveSegment(db(), { project: "ink", segment: "display", userId, register: true });
      }
      const all = await json<{ users: { userId: string }[]; next: number | null }>(await h.call("GET", "/api/admin/projects/ink/users?prefix=al", { cookie }));
      expect(all.users.map((u) => u.userId)).toEqual(["albert", "alice"]);
      expect(all.next).toBeNull();
      expect(Object.keys(all.users[0] ?? {}).sort()).toEqual(["firstSeenAt", "lastSeenAt", "userId"]);

      const first = await json<{ users: { userId: string }[]; next: number | null }>(await h.call("GET", "/api/admin/projects/ink/users?prefix=al&limit=1", { cookie }));
      expect(first).toMatchObject({ users: [{ userId: "albert" }], next: 1 });
      const second = await json<{ users: { userId: string }[]; next: number | null }>(
        await h.call("GET", "/api/admin/projects/ink/users?prefix=al&limit=1&offset=1", { cookie }),
      );
      expect(second).toMatchObject({ users: [{ userId: "alice" }], next: null });
      expect((await json<{ users: unknown[] }>(await h.call("GET", "/api/admin/projects/ink/users", { cookie }))).users).toHaveLength(5);
    });
  });
}

describe("HTTP plumbing", () => {
  const target = TARGETS[0];
  if (target === undefined) throw new Error("no SQLite target");
  const db = freshDb(target);
  beforeEach(async () => {
    await migrate(db());
  });

  it("puts the security headers on success and error answers, and no-store on /api", async () => {
    const h = harness(db());
    for (const [path, status] of [
      ["/health", 200],
      ["/api/admin/me", 401],
      ["/api/nothing", 404],
    ] as const) {
      const res = await h.call("GET", path);
      expect(res.status).toBe(status);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cache-control")).toBe(path.startsWith("/api/") ? "no-store" : null);
    }
  });

  it("refuses a body over 1 MB, a body that is not JSON and JSON that does not parse", async () => {
    const h = harness(db());
    const cookie = await setUp(h);
    await expectError(await h.call("POST", "/api/admin/projects", { cookie, rawBody: "x".repeat(1024 * 1024 + 1), headers: { "content-type": "application/json" } }), 413, "payload_too_large");
    await expectError(await h.call("POST", "/api/admin/projects", { cookie, rawBody: "key=a", headers: { "content-type": "application/x-www-form-urlencoded" } }), 415, "unsupported_media_type");
    await expectError(await h.call("POST", "/api/admin/projects", { cookie, rawBody: '{"key":"a","name":"A"}', headers: { "content-type": "text/plain" } }), 415, "unsupported_media_type");
    await expectError(await h.call("POST", "/api/admin/projects", { cookie, rawBody: "{not json", headers: { "content-type": "application/json" } }), 400, "invalid_request");
    await expectError(await h.call("POST", "/api/admin/logout", { cookie, rawBody: "x", headers: { "content-type": "text/plain" } }), 415, "unsupported_media_type");
    expect(await db().query("SELECT id FROM project")).toEqual([]);
  });

  it("answers a generic 500 and logs the real error only", async () => {
    const real = db();
    const broken: Db = {
      ...real,
      query: (sql, params) => (sql.includes("FROM project ORDER BY key") ? Promise.reject(new Error("disk on fire at /secret/path")) : real.query(sql, params)),
    };
    const h = harness(broken);
    const cookie = await setUp(h);
    const res = await h.call("GET", "/api/admin/projects", { cookie });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal error", code: "internal" });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(h.lines.some((l) => l.includes("disk on fire"))).toBe(true);
  });

  it("lists every registered route in the OpenAPI document, and nothing else", async () => {
    const h = harness(db());
    const res = await h.call("GET", "/openapi.json");
    expect(res.status).toBe(200);
    const doc = await json<{ openapi: string; paths: Record<string, Record<string, { security: unknown[]; requestBody?: unknown }>> }>(res);
    expect(doc.openapi).toBe("3.1.0");

    const registered = new Set(h.app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method.toLowerCase()} ${toOpenApiPath(r.path)}`));
    const documented = new Set(Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m} ${path}`)));
    expect([...registered].sort()).toEqual([...documented].sort());
    expect(registered.size).toBe(64);
    expect([...documented]).toEqual(
      expect.arrayContaining([
        "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/functions/test",
        "post /api/admin/projects/{project}/segments/{segment}/functions/test",
        "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/functions/{kind}/refresh",
        "get /api/admin/projects/{project}/segments/{segment}/values",
        "patch /api/admin/projects/{project}/segments/{segment}/values",
        "get /api/admin/projects/{project}/users/{user}/segments/{segment}/values",
        "patch /api/admin/projects/{project}/users/{user}/segments/{segment}/values",
        "put /api/admin/projects/{project}/definition",
        "post /api/admin/projects/{project}/definition/plan",
        "get /api/admin/projects/{project}/segments/{segment}/preferences/{key}",
        "patch /api/admin/projects/{project}/segments/{segment}/preferences/{key}",
        "delete /api/admin/projects/{project}/segments/{segment}/preferences/{key}",
        "delete /api/admin/projects/{project}/segments/{segment}/preferences/{key}/aliases/{oldKey}",
        "patch /api/admin/projects/{project}/segments/{segment}",
        "get /api/admin/projects/{project}/delete-preview",
        "delete /api/admin/projects/{project}",
        "get /api/admin/audit",
        "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/revision/migrate",
        "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/migration/undo",
        "get /api/admin/projects/{project}/segments/{segment}/preferences/{key}/migrations",
        "post /api/admin/projects/{project}/segments/{segment}/preferences/{key}/replace",
      ]),
    );
    const v1 = [
      "get /api/v1/projects/{project}/definitions",
      "get /api/v1/projects/{project}/segments/{segment}",
      "get /api/v1/projects/{project}/segments/{segment}/explain/{key}",
      "get /api/v1/projects/{project}/users/{user}/segments/{segment}",
      "get /api/v1/projects/{project}/users/{user}/segments/{segment}/explain/{key}",
      "patch /api/v1/projects/{project}/segments/{segment}",
      "patch /api/v1/projects/{project}/users/{user}/segments/{segment}",
    ];
    expect([...documented].filter((r) => r.includes("/api/v1/")).sort()).toEqual(v1);

    expect(doc.paths["/api/admin/projects/{project}/tokens"]?.post?.requestBody).toMatchObject({
      content: { "application/json": { schema: { properties: { scope: { enum: ["rw", "ro"] } } } } },
    });
    expect(doc.paths["/api/admin/projects"]?.get?.security).toHaveLength(3);
    expect(doc.paths["/health"]?.get?.security).toEqual([]);

    const segment = doc.paths["/api/v1/projects/{project}/users/{user}/segments/{segment}"] as Record<string, Record<string, unknown>>;
    expect(segment.get?.security).toEqual([{ projectToken: [] }]);
    expect(Object.keys(segment.get?.responses as object)).toEqual(expect.arrayContaining(["200", "304", "401", "403", "404"]));
    expect(segment.get?.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: "If-None-Match", in: "header" })]));
    expect(segment.patch?.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: "If-Match", in: "header" })]));
    expect(Object.keys(segment.patch?.responses as object)).toEqual(expect.arrayContaining(["200", "412", "415", "422"]));
    expect(segment.patch?.requestBody).toMatchObject({ content: { "application/json": { schema: { properties: { set: {}, unset: {} } } } } });

    // An option's value is a scalar or an object: a map's key is a string, a list of objects offers objects.
    const at = (node: unknown, ...keys: string[]) => keys.reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], node);
    const optionValue = { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "object" }] };
    const listed = at(doc.paths, "/api/v1/projects/{project}/definitions", "get", "responses", "200", "content", "application/json", "schema");
    expect(at(listed, "properties", "segments", "items", "properties", "preferences", "items", "properties", "options", "properties", "items", "items", "properties", "value")).toMatchObject(optionValue);
    const created = at(doc.paths, "/api/admin/projects/{project}/segments/{segment}/preferences", "post", "requestBody", "content", "application/json", "schema");
    // A fallback item is any JSON: the domain checks it and answers 422 with a hint.
    const fallback = at(created, "properties", "definition", "properties", "functions", "properties", "options", "properties", "fallback", "items");
    expect(fallback).toMatchObject({ description: expect.stringContaining("{ value: { ... }, label }") as unknown });
  });

  it("never writes a password, token, cookie or proxy secret to the log", async () => {
    const h = harness(db(), PROXY_ENV);
    const proxy = { "x-forwarded-user": "alice@example.test", "x-prefbase-proxy-secret": PROXY_SECRET };
    // Proxy mode closes setup, so make the password admin through the proxy-free path: a second app on the same database.
    const plain = harness(db());
    const cookie = await setUp(plain);
    const login = await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD } });
    const fresh = /prefbase_session=([^;]*)/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? "";
    await h.call("POST", "/api/admin/login", { body: { username: "root", password: "wrong-password-xyz" } });
    await h.call("POST", "/api/admin/projects", { headers: proxy, body: { key: "ink", name: "Ink" } });
    const admin = await json<{ token: string }>(await h.call("POST", "/api/admin/admin-tokens", { cookie: fresh, body: { name: "cli" } }));
    const project = await json<{ token: string }>(await h.call("POST", "/api/admin/projects/ink/tokens", { token: admin.token, body: { name: "app", scope: "rw" } }));
    await h.call("GET", "/api/admin/me", { token: project.token });
    await h.call("GET", "/api/admin/me", { headers: { "x-forwarded-user": "alice@example.test", "x-prefbase-proxy-secret": "wrong-secret-abc" } });
    await h.call("GET", "/api/admin/projects/ink/users?prefix=secret-prefix-q", { headers: proxy });

    const log = [...h.lines, ...plain.lines].join("\n");
    expect(h.lines.length).toBeGreaterThan(5);
    for (const secret of [PASSWORD, "wrong-password-xyz", cookie, fresh, admin.token, project.token, PROXY_SECRET, "wrong-secret-abc", "secret-prefix-q"]) {
      expect(secret.length).toBeGreaterThan(8);
      expect(log).not.toContain(secret);
    }
  });
});
