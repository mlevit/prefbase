import { beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/crypto.js";
import { createFirstAdmin } from "../src/auth/store.js";
import { migrate } from "../src/db/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, ORIGIN, PASSWORD, PROXY_ENV, PROXY_SECRET, sessionCookie, setUp, T0 } from "./http-helpers.js";

const HOUR = 3_600_000;

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} admin setup and sign-in`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
    });

    it("opens setup on a fresh database, closes it after the first admin, and refuses a second setup with 404", async () => {
      const h = harness(db());
      expect(await json(await h.call("GET", "/api/admin/setup"))).toEqual({ open: true });

      const res = await h.call("POST", "/api/admin/setup", { body: { username: " Root ", password: PASSWORD } });
      expect(res.status).toBe(201);
      expect(await json(res)).toEqual({ method: "session", name: "root", actor: "admin:root" });
      const cookie = sessionCookie(res);
      expect(await json(await h.call("GET", "/api/admin/me", { cookie }))).toEqual({ method: "session", name: "root", actor: "admin:root" });

      await expectError(await h.call("GET", "/api/admin/setup"), 404, "not_found");
      await expectError(await h.call("POST", "/api/admin/setup", { body: { username: "mallory", password: PASSWORD } }), 404, "not_found");
      expect(await db().query("SELECT username FROM admin_user")).toEqual([{ username: "root" }]);
      const [user] = await db().query<{ password_hash: string }>("SELECT password_hash FROM admin_user");
      expect(user?.password_hash).toMatch(/^\$scrypt\$/);
      expect(await db().query("SELECT action, actor FROM audit")).toEqual([{ action: "admin.setup", actor: "admin:root" }]);
    });

    it("makes exactly one admin when two setups race", async () => {
      const h = harness(db());
      const results = await Promise.all([
        h.call("POST", "/api/admin/setup", { body: { username: "one", password: PASSWORD } }),
        h.call("POST", "/api/admin/setup", { body: { username: "two", password: PASSWORD } }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 404]);
      expect(await db().query("SELECT COUNT(*) AS n FROM admin_user")).toEqual([{ n: 1 }]);
    });

    it("never opens setup when proxy admins are configured", async () => {
      const h = harness(db(), PROXY_ENV);
      await expectError(await h.call("GET", "/api/admin/setup"), 404, "not_found");
      await expectError(await h.call("POST", "/api/admin/setup", { body: { username: "root", password: PASSWORD } }), 404, "not_found");
      expect(await db().query("SELECT id FROM admin_user")).toEqual([]);
    });

    it("refuses a weak password and a bad user name with 422, and makes no admin", async () => {
      const h = harness(db());
      await expectError(await h.call("POST", "/api/admin/setup", { body: { username: "root", password: "short" } }), 422, "weak_password");
      await expectError(await h.call("POST", "/api/admin/setup", { body: { username: "root", password: "x".repeat(257) } }), 422, "weak_password");
      await expectError(await h.call("POST", "/api/admin/setup", { body: { username: "no spaces", password: PASSWORD } }), 422, "invalid_username");
      await expectError(await h.call("POST", "/api/admin/setup", { body: { username: "root" } }), 400, "invalid_request");
      expect(await json(await h.call("GET", "/api/admin/setup"))).toEqual({ open: true });
    });

    it("sets the cookie HttpOnly, SameSite=Strict, Path=/ and Max-Age from the config, without Secure on plain http", async () => {
      const h = harness(db(), { PREFBASE_SESSION_HOURS: "2" });
      const res = await h.call("POST", "/api/admin/setup", { body: { username: "root", password: PASSWORD } });
      const flags = res.headers.get("set-cookie") ?? "";
      expect(flags).toMatch(/^prefbase_session=[A-Za-z0-9_-]{43}; /);
      expect(flags).toContain("HttpOnly");
      expect(flags).toContain("SameSite=Strict");
      expect(flags).toContain("Path=/");
      expect(flags).toContain("Max-Age=7200");
      expect(flags).not.toContain("Secure");
      // The database holds the SHA-256 of the cookie, never the cookie.
      const cookie = sessionCookie(res);
      const rows = await db().query<{ id: string }>("SELECT id FROM admin_session");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toMatch(/^[0-9a-f]{64}$/);
      expect(rows[0]?.id).not.toContain(cookie);
    });

    it("sets Secure when configured, over https, or when the proven proxy says https", async () => {
      const always = harness(db(), { PREFBASE_COOKIE_SECURE: "true" });
      const res = await always.call("POST", "/api/admin/setup", { body: { username: "root", password: PASSWORD } });
      expect(res.headers.get("set-cookie")).toContain("Secure");

      const https = harness(db());
      const login = await https.call("POST", "/api/admin/login", {
        body: { username: "root", password: PASSWORD },
        base: "https://prefbase.test",
        origin: "https://prefbase.test",
      });
      expect(login.status).toBe(200);
      expect(login.headers.get("set-cookie")).toContain("Secure");

      // A forwarded-proto header counts only from a request that carries the proxy secret.
      const proxied = harness(db(), PROXY_ENV);
      const spoofed = await proxied.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD }, headers: { "x-forwarded-proto": "https" } });
      expect(spoofed.status).toBe(200);
      expect(spoofed.headers.get("set-cookie")).not.toContain("Secure");
      const proven = await proxied.call("POST", "/api/admin/login", {
        body: { username: "root", password: PASSWORD },
        headers: { "x-forwarded-proto": "https", "x-prefbase-proxy-secret": PROXY_SECRET },
      });
      expect(proven.status).toBe(200);
      expect(proven.headers.get("set-cookie")).toContain("Secure");
    });

    it("gives the same answer for an unknown user and a wrong password, and audits both without the input", async () => {
      const h = harness(db());
      await setUp(h);
      const unknown = await h.call("POST", "/api/admin/login", { body: { username: "nobody", password: "wrong password 1" } });
      const wrong = await h.call("POST", "/api/admin/login", { body: { username: "root", password: "wrong password 2" } });
      expect(unknown.status).toBe(401);
      expect(wrong.status).toBe(401);
      expect(await json(unknown)).toEqual(await json(wrong));

      const failures = await db().query<{ actor: string; target_id: string | null; before_json: string | null; after_json: string | null }>(
        "SELECT actor, target_id, before_json, after_json FROM audit WHERE action = 'admin.login_failed' ORDER BY id",
      );
      expect(failures).toHaveLength(2);
      expect(failures.map((f) => f.actor)).toEqual(["anonymous", "anonymous"]);
      // The unknown user's row names no account. The wrong password's row names the account.
      expect(failures.map((f) => f.target_id === null).sort()).toEqual([false, true]);
      const audit = JSON.stringify(await db().query("SELECT * FROM audit"));
      for (const secret of ["nobody", "wrong password", PASSWORD]) expect(audit).not.toContain(secret);
    });

    it("signs in with a new session id each time, drops the old one, and signs out", async () => {
      const h = harness(db());
      const first = await setUp(h);
      const login = await h.call("POST", "/api/admin/login", { body: { username: "ROOT", password: PASSWORD }, cookie: first });
      expect(login.status).toBe(200);
      const second = sessionCookie(login);
      expect(second).not.toBe(first);
      await expectError(await h.call("GET", "/api/admin/me", { cookie: first }), 401, "unauthorized");

      const third = sessionCookie(await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD } }));
      expect(new Set([first, second, third]).size).toBe(3);
      expect((await h.call("GET", "/api/admin/me", { cookie: second })).status).toBe(200);
      expect((await h.call("GET", "/api/admin/me", { cookie: third })).status).toBe(200);

      const out = await h.call("POST", "/api/admin/logout", { cookie: third });
      expect(out.status).toBe(204);
      expect(out.headers.get("set-cookie")).toMatch(/prefbase_session=; Max-Age=0/);
      await expectError(await h.call("GET", "/api/admin/me", { cookie: third }), 401, "unauthorized");
      expect((await h.call("GET", "/api/admin/me", { cookie: second })).status).toBe(200);
    });

    it("refuses an expired session with 401", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      h.clock.t = T0 + 12 * HOUR - 1;
      expect((await h.call("GET", "/api/admin/me", { cookie })).status).toBe(200);
      h.clock.t = T0 + 12 * HOUR;
      await expectError(await h.call("GET", "/api/admin/me", { cookie }), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/admin/me", { cookie: "A".repeat(43) }), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/admin/me", { cookie: "not-a-cookie" }), 401, "unauthorized");
    });

    it("refuses a disabled admin's session and sign-in", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      await db().run("UPDATE admin_user SET disabled = 1");
      await expectError(await h.call("GET", "/api/admin/me", { cookie }), 401, "unauthorized");
      await expectError(await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD } }), 401, "login_failed");
    });

    it("rate-limits sign-in to 10 attempts per address in 5 minutes, with Retry-After", async () => {
      const h = harness(db());
      await setUp(h, "root");
      for (let i = 0; i < 10; i++) {
        expect((await h.call("POST", "/api/admin/login", { body: { username: "root", password: `wrong password ${i}` }, ip: "10.0.0.9" })).status).toBe(401);
      }
      const limited = await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD }, ip: "10.0.0.9" });
      await expectError(limited, 429, "rate_limited");
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      // The limit is per address: another one may still try.
      expect((await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD }, ip: "10.0.0.8" })).status).toBe(200);
      h.clock.t = T0 + 5 * 60_000 + 1;
      expect((await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD }, ip: "10.0.0.9" })).status).toBe(200);
    });

    it("refuses a cross-origin sign-in from a browser", async () => {
      const h = harness(db());
      await setUp(h);
      await expectError(
        await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD }, origin: "https://evil.test" }),
        403,
        "cross_origin",
      );
      await expectError(
        await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD }, origin: null, headers: { "sec-fetch-site": "cross-site" } }),
        403,
        "cross_origin",
      );
      // A client with no browser headers (curl, a script) may sign in.
      expect((await h.call("POST", "/api/admin/login", { body: { username: "root", password: PASSWORD }, origin: null })).status).toBe(200);
    });
  });

  describe.skipIf(!target.available)(`${target.dialect} admin identity`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
    });

    it("answers 401 on every admin route without a credential", async () => {
      const h = harness(db());
      const open = new Set(["GET /api/admin/setup", "POST /api/admin/setup", "POST /api/admin/login", "POST /api/admin/logout"]);
      const admin = h.app.routes.filter((r) => r.method !== "ALL" && r.path.startsWith("/api/admin/") && !open.has(`${r.method} ${r.path}`));
      const seen = new Set<string>();
      for (const route of admin) {
        const key = `${route.method} ${route.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const path = route.path.replace(/:[a-z]+/g, "x");
        const res = await h.call(route.method, path, { origin: null, ...(route.method === "POST" ? { body: {} } : {}) });
        expect({ key, status: res.status }).toEqual({ key, status: 401 });
      }
      expect(seen.size).toBeGreaterThanOrEqual(15);
    });

    it("answers 401 for a bad, unknown or revoked admin token, and 403 for a project token", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const made = await json<{ id: string; token: string }>(await h.call("POST", "/api/admin/admin-tokens", { cookie, body: { name: "cli" } }));
      expect(made.token).toMatch(/^pba_[A-Za-z0-9_-]{43}$/);
      expect((await h.call("GET", "/api/admin/me", { token: made.token })).status).toBe(200);

      await expectError(await h.call("GET", "/api/admin/me", { token: "pba_unknown" }), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/admin/me", { token: "garbage" }), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/admin/me", { headers: { authorization: "Basic cm9vdDpwdw==" } }), 401, "unauthorized");

      expect((await h.call("DELETE", `/api/admin/admin-tokens/${made.id}`, { cookie })).status).toBe(204);
      await expectError(await h.call("GET", "/api/admin/me", { token: made.token }), 401, "unauthorized");

      await h.call("POST", "/api/admin/projects", { cookie, body: { key: "ink", name: "Ink" } });
      const project = await json<{ token: string }>(await h.call("POST", "/api/admin/projects/ink/tokens", { cookie, body: { name: "app", scope: "rw" } }));
      expect(project.token).toMatch(/^pbp_[A-Za-z0-9_-]{43}$/);
      const refused = await expectError(await h.call("GET", "/api/admin/projects", { token: project.token }), 403, "project_token_not_allowed");
      expect(refused.hint).toMatch(/\/api\/v1/);
    });

    it("trusts a proxy user only with the right secret, and only an admin login", async () => {
      const h = harness(db(), PROXY_ENV);
      const user = (login: string) => ({ "x-forwarded-user": login });
      await expectError(await h.call("GET", "/api/admin/me", { headers: user("alice@example.test") }), 401, "unauthorized");
      await expectError(
        await h.call("GET", "/api/admin/me", { headers: { ...user("alice@example.test"), "x-prefbase-proxy-secret": "wrong" } }),
        401,
        "unauthorized",
      );
      await expectError(await h.call("GET", "/api/admin/me", { headers: { "x-prefbase-proxy-secret": "wrong" } }), 401, "unauthorized");
      await expectError(
        await h.call("GET", "/api/admin/me", { headers: { ...user("mallory@example.test"), "x-prefbase-proxy-secret": PROXY_SECRET } }),
        403,
        "not_an_admin",
      );
      const ok = await h.call("GET", "/api/admin/me", { headers: { ...user("Alice@Example.TEST"), "x-prefbase-proxy-secret": PROXY_SECRET } });
      expect(ok.status).toBe(200);
      expect(await json(ok)).toEqual({ method: "proxy", name: "alice@example.test", actor: "proxy:alice@example.test" });
    });

    it("refuses an identity header without the secret even next to a valid session", async () => {
      const h = harness(db(), PROXY_ENV);
      const made = await createFirstAdmin(db(), { username: "root", passwordHash: await hashPassword(PASSWORD), at: T0, sessionMs: 12 * HOUR });
      const cookie = made?.cookie ?? "";
      expect((await h.call("GET", "/api/admin/me", { cookie })).status).toBe(200);
      await expectError(await h.call("GET", "/api/admin/me", { cookie, headers: { "x-forwarded-user": "alice@example.test" } }), 401, "unauthorized");
    });

    it("ignores identity headers when no proxy is configured", async () => {
      const h = harness(db());
      await setUp(h);
      await expectError(
        await h.call("GET", "/api/admin/me", { headers: { "x-forwarded-user": "root", "x-prefbase-proxy-secret": PROXY_SECRET } }),
        401,
        "unauthorized",
      );
    });

    it("answers 404 for an admin route asked for under /api/v1, whatever the credential", async () => {
      const h = harness(db(), PROXY_ENV);
      const proxy = { "x-forwarded-user": "alice@example.test", "x-prefbase-proxy-secret": PROXY_SECRET };
      expect((await h.call("GET", "/api/admin/projects", { headers: proxy })).status).toBe(200);
      for (const path of ["/api/v1/projects", "/api/v1/admin/projects", "/api/v1/me"]) {
        await expectError(await h.call("GET", path, { headers: proxy }), 404, "not_found");
      }
    });

    it("refuses a cookie state change that does not prove it is same-origin", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const create = (key: string, options: Parameters<typeof h.call>[2]) =>
        h.call("POST", "/api/admin/projects", { cookie, body: { key, name: key }, ...options });
      await expectError(await create("a", { origin: null }), 403, "cross_origin");
      await expectError(await create("b", { origin: "https://evil.test" }), 403, "cross_origin");
      await expectError(await create("c", { origin: "null" }), 403, "cross_origin");
      await expectError(await create("d", { origin: null, headers: { "sec-fetch-site": "cross-site" } }), 403, "cross_origin");
      await expectError(await create("e", { origin: ORIGIN, headers: { "sec-fetch-site": "same-site" } }), 403, "cross_origin");
      expect((await create("f", { origin: ORIGIN })).status).toBe(201);
      expect((await create("g", { origin: null, headers: { "sec-fetch-site": "same-origin" } })).status).toBe(201);
      expect((await db().query<{ key: string }>("SELECT key FROM project ORDER BY key")).map((r) => r.key)).toEqual(["f", "g"]);
    });

    it("refuses a cross-site state change through the proxy, and lets a bearer token skip the origin check", async () => {
      const h = harness(db(), PROXY_ENV);
      const proxy = { "x-forwarded-user": "alice@example.test", "x-prefbase-proxy-secret": PROXY_SECRET };
      expect((await h.call("POST", "/api/admin/projects", { headers: proxy, body: { key: "ink", name: "Ink" } })).status).toBe(201);
      await h.call("POST", "/api/admin/projects/ink/segments", { headers: proxy, body: { key: "display", scope: "user" } });
      await h.call("POST", "/api/admin/projects/ink/segments/display/preferences", {
        headers: proxy,
        body: { key: "theme", definition: { type: "string", default: "light" } },
      });
      const publish = "/api/admin/projects/ink/segments/display/preferences/theme/publish";
      // A page on another site that posts with no body: the proxy adds the identity, the browser adds Origin.
      await expectError(await h.call("POST", publish, { headers: proxy, origin: "https://evil.test" }), 403, "cross_origin");
      await expectError(await h.call("POST", publish, { headers: { ...proxy, "sec-fetch-site": "cross-site" }, origin: null }), 403, "cross_origin");
      expect(await db().query("SELECT state FROM preference")).toEqual([{ state: "draft" }]);
      // A script with no browser headers goes through.
      expect((await h.call("POST", publish, { headers: proxy, origin: null })).status).toBe(200);

      const token = await json<{ token: string }>(await h.call("POST", "/api/admin/admin-tokens", { headers: proxy, body: { name: "cli" } }));
      expect((await h.call("POST", "/api/admin/projects", { token: token.token, body: { key: "drift", name: "Drift" }, origin: "https://evil.test" })).status).toBe(201);
    });

    it("lets only a session or a proxy admin make an admin token", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const made = await json<{ token: string }>(await h.call("POST", "/api/admin/admin-tokens", { cookie, body: { name: "cli" } }));
      await expectError(await h.call("POST", "/api/admin/admin-tokens", { token: made.token, body: { name: "more" } }), 403, "admin_token_not_allowed");
      expect(await db().query("SELECT name FROM token")).toEqual([{ name: "cli" }]);
      expect(await json(await h.call("GET", "/api/admin/me", { token: made.token }))).toMatchObject({ method: "token", name: "cli" });
    });
  });
}
