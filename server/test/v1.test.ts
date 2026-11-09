import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import type { Db } from "../src/db/types.js";
import { createPreference, createSegment, etagOfJson, publishPreference } from "../src/domain/index.js";
import { noneMatchHits, parseIfMatch } from "../src/http/v1.js";
import { freshDb, TARGETS } from "./helpers.js";
import { expectError, harness, json, PROXY_ENV, PROXY_SECRET, setUp, T0 } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const USER = "/api/v1/projects/demo/users/alice/segments/prefs";
const SITE = "/api/v1/projects/demo/segments/site";

interface SegmentBody {
  values: Record<string, unknown>;
  sources: Record<string, string>;
  meta: Record<string, unknown>;
  revision: number;
}

const count = async (db: Db, sql: string) => (await db.query<{ n: number }>(sql))[0]?.n;

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} /api/v1`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });

    it("ignores identity headers and cookies: the right proxy secret, an admin login and a live session still get 401", async () => {
      const plain = harness(db());
      const cookie = await setUp(plain);
      const h = harness(db(), PROXY_ENV);
      const identity = { "x-forwarded-user": "alice@example.test", "x-prefbase-proxy-secret": PROXY_SECRET };
      // The same identity is an admin on /api/admin.
      expect((await h.call("GET", "/api/admin/me", { headers: identity })).status).toBe(200);
      expect((await h.call("GET", "/api/admin/me", { cookie })).status).toBe(200);

      await expectError(await h.call("GET", USER, { headers: identity, cookie }), 401, "unauthorized");
      await expectError(await h.call("GET", "/api/v1/projects/demo/definitions", { headers: identity }), 401, "unauthorized");
      await expectError(await h.call("PATCH", USER, { headers: identity, cookie, body: { set: { theme: "dark" } } }), 401, "unauthorized");
      expect(await count(db(), "SELECT COUNT(*) AS n FROM app_user")).toBe(0);
      // With a project token, the identity headers change nothing.
      expect((await h.call("GET", USER, { headers: identity, cookie, token: tokens.TOKEN })).status).toBe(200);
    });

    it("refuses an admin token, a revoked token, an unknown token and a malformed header with 401", async () => {
      const h = harness(db());
      for (const authorization of [
        `Bearer ${tokens.ADMIN_TOKEN}`,
        `Bearer ${tokens.REVOKED_TOKEN}`,
        "Bearer pbp_unknown0000000000000000000000000000000000",
        `Basic ${tokens.TOKEN}`,
        `Bearer ${tokens.TOKEN} extra`,
        "",
      ]) {
        await expectError(await h.call("GET", USER, { headers: { authorization } }), 401, "unauthorized");
      }
      // A project token still cannot call the admin API.
      await expectError(await h.call("GET", "/api/admin/projects", { token: tokens.TOKEN }), 403, "project_token_not_allowed");
    });

    it("keeps a token to its own project: any other project's path is 403, and nothing is read or written there", async () => {
      const h = harness(db());
      const other = "/api/v1/projects/other/users/alice/segments/prefs";
      await expectError(await h.call("GET", other, { token: tokens.TOKEN }), 403, "forbidden_project");
      await expectError(await h.call("PATCH", other, { token: tokens.TOKEN, body: { set: { theme: "light" } } }), 403, "forbidden_project");
      await expectError(await h.call("GET", `${other}/explain/theme`, { token: tokens.TOKEN }), 403, "forbidden_project");
      await expectError(await h.call("GET", "/api/v1/projects/other/definitions", { token: tokens.TOKEN }), 403, "forbidden_project");
      // A project that does not exist gives the same answer, so a token cannot find out which projects exist.
      await expectError(await h.call("GET", "/api/v1/projects/nope/users/alice/segments/prefs", { token: tokens.TOKEN }), 403, "forbidden_project");
      // The other way round too.
      await expectError(await h.call("PATCH", USER, { token: tokens.OTHER_TOKEN, body: { set: { theme: "dark" } } }), 403, "forbidden_project");
      expect(await count(db(), "SELECT COUNT(*) AS n FROM app_user")).toBe(0);
      expect(await count(db(), "SELECT COUNT(*) AS n FROM value")).toBe(0);
    });

    it("refuses a read-only token on PATCH before it reads the body, and lets it read", async () => {
      const h = harness(db());
      await expectError(await h.call("PATCH", USER, { token: tokens.RO_TOKEN, body: { set: { theme: "dark" } } }), 403, "token_read_only");
      // The scope check comes before the content type and the body.
      await expectError(await h.call("PATCH", USER, { token: tokens.RO_TOKEN, rawBody: "x", headers: { "content-type": "text/plain" } }), 403, "token_read_only");
      expect((await h.call("GET", USER, { token: tokens.RO_TOKEN })).status).toBe(200);
      expect((await h.call("GET", `${USER}/explain/theme`, { token: tokens.RO_TOKEN })).status).toBe(200);
      expect(await count(db(), "SELECT COUNT(*) AS n FROM value")).toBe(0);
    });

    it("moves a token's last_used_at forward at most once a minute", async () => {
      const h = harness(db());
      const lastUsed = async () =>
        (await db().query<{ last_used_at: number | null }>("SELECT last_used_at FROM token WHERE name = 'demo-app'"))[0]?.last_used_at;
      expect(await lastUsed()).toBeNull();
      await h.call("GET", USER, { token: tokens.TOKEN });
      expect(await lastUsed()).toBe(T0);
      h.clock.t = T0 + 59_999;
      await h.call("GET", USER, { token: tokens.TOKEN });
      expect(await lastUsed()).toBe(T0);
      h.clock.t = T0 + 60_000;
      await h.call("GET", USER, { token: tokens.TOKEN });
      expect(await lastUsed()).toBe(T0 + 60_000);
    });

    it("registers a user on a segment GET and a PATCH, never on explain, on definitions or on an admin read", async () => {
      const h = harness(db());
      const cookie = await setUp(h);
      const users = async () => (await db().query<{ user_id: string }>("SELECT user_id FROM app_user ORDER BY user_id")).map((r) => r.user_id);

      for (const path of ["/api/admin/projects/demo", "/api/admin/projects/demo/users", "/api/admin/projects/demo/definitions"]) {
        expect((await h.call("GET", path, { cookie })).status).toBe(200);
      }
      expect((await h.call("GET", `${USER}/explain/theme`, { token: tokens.TOKEN })).status).toBe(200);
      expect((await h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN })).status).toBe(200);
      expect((await h.call("GET", `${SITE}/explain/motd`, { token: tokens.TOKEN })).status).toBe(200);
      expect(await users()).toEqual([]);

      expect((await h.call("GET", USER, { token: tokens.TOKEN })).status).toBe(200);
      expect((await h.call("PATCH", "/api/v1/projects/demo/users/bob/segments/prefs", { token: tokens.TOKEN, body: { set: { theme: "dark" } } })).status).toBe(200);
      expect(await users()).toEqual(["alice", "bob"]);
      expect(await json(await h.call("GET", "/api/admin/projects/demo/users", { cookie }))).toMatchObject({ users: [{ userId: "alice" }, { userId: "bob" }] });
    });

    it("loses no write when PATCHes on different keys of one new user run at the same time", async () => {
      const ctx = { actor: "admin:test", now: () => T0 };
      await createSegment(db(), { project: "demo", key: "slots", scope: "user" }, ctx);
      const keys = Array.from({ length: 8 }, (_, i) => `slot${i}`);
      for (const key of keys) {
        await createPreference(db(), { project: "demo", segment: "slots", key, definition: { type: "int", default: -1 } }, ctx);
        await publishPreference(db(), { project: "demo", segment: "slots", key }, ctx);
      }
      const h = harness(db());
      for (let round = 0; round < 5; round++) {
        const path = `/api/v1/projects/demo/users/racer-${round}/segments/slots`;
        const answers = await Promise.all(keys.map((key, i) => h.call("PATCH", path, { token: tokens.TOKEN, body: { set: { [key]: round * 100 + i } } })));
        expect(answers.map((r) => r.status)).toEqual(keys.map(() => 200));
        const read = await json<SegmentBody>(await h.call("GET", path, { token: tokens.TOKEN }));
        expect(read.values).toEqual(Object.fromEntries(keys.map((key, i) => [key, round * 100 + i])));
        expect(read.revision).toBe(keys.length);
      }
    });

    it("ends with one of the written values and a revision equal to the number of PATCHes when PATCHes on one key race", async () => {
      const h = harness(db());
      for (let round = 0; round < 5; round++) {
        const path = `/api/v1/projects/demo/users/racer-${round}/segments/prefs`;
        const sizes = Array.from({ length: 10 }, (_, i) => 8 + i);
        const answers = await Promise.all(sizes.map((size) => h.call("PATCH", path, { token: tokens.TOKEN, body: { set: { font_size: size } } })));
        expect(answers.map((r) => r.status)).toEqual(sizes.map(() => 200));
        const read = await json<SegmentBody>(await h.call("GET", path, { token: tokens.TOKEN }));
        expect(sizes).toContain(read.values.font_size);
        expect(read.revision).toBe(sizes.length);
      }
    });

    it("refuses a malformed If-Match, a body that does not parse, an unknown body field and a body over 1 MB", async () => {
      const h = harness(db());
      const patch = (headers: Record<string, string>, rawBody = '{"set":{"theme":"dark"}}') =>
        h.call("PATCH", USER, { token: tokens.TOKEN, rawBody, headers: { "content-type": "application/json", ...headers } });
      for (const ifMatch of ["0", 'W/"0"', '"-1"', '"1.5"', '"0", "1"', '"', '"abcdefghijklmnopqrstuv"']) {
        const body = await expectError(await patch({ "if-match": ifMatch }), 400, "invalid_request");
        expect(body.hint).toBe("send the body's revision in If-Match, not the ETag");
      }
      expect((await patch({ "if-match": "*" })).status).toBe(200);
      expect((await patch({ "if-match": ' "1" ' })).status).toBe(200);
      await expectError(await patch({}, "{not json"), 400, "invalid_request");
      await expectError(await patch({}, '{"set":{"theme":"dark"},"extra":1}'), 400, "invalid_request");
      await expectError(await patch({}, '{"set":{"theme":"dark"},"unset":"theme"}'), 400, "invalid_request");
      await expectError(await patch({}, "x".repeat(1024 * 1024 + 1)), 413, "payload_too_large");
      await expectError(await patch({ "content-type": "application/x-www-form-urlencoded" }, "set=1"), 415, "unsupported_media_type");
      await expectError(await h.call("PATCH", USER, { token: tokens.TOKEN }), 415, "unsupported_media_type");
    });

    it("gives a client with a stale revision the new revision in a 200, never a 304, after a write and its undo", async () => {
      // The ETag hashes the whole body, the revision included (the upstream design notes, "The /api/v1 headers").
      const h = harness(db());
      const first = await h.call("GET", USER, { token: tokens.TOKEN });
      const etag = first.headers.get("etag") ?? "";
      const body = await json<SegmentBody>(first);
      expect(body.revision).toBe(0);
      expect(etag).toBe(etagOfJson(body));

      // Another device writes and then undoes the write: the same values, revision 2.
      await h.call("PATCH", USER, { token: tokens.TOKEN, body: { set: { theme: "dark" } } });
      const undone = await h.call("PATCH", USER, { token: tokens.TOKEN, body: { unset: ["theme"] } });
      const undoneBody = await json<SegmentBody>(undone);
      expect(undoneBody).toEqual({ ...body, revision: 2 });
      expect(undone.headers.get("etag")).toBe(etagOfJson(undoneBody));
      expect(undone.headers.get("etag")).not.toBe(etag);

      // The first client asks again with its old ETag and gets the new revision, not a 304.
      const again = await h.call("GET", USER, { token: tokens.TOKEN, headers: { "if-none-match": etag } });
      expect(again.status).toBe(200);
      expect((await json<SegmentBody>(again)).revision).toBe(2);
      const etag2 = again.headers.get("etag") ?? "";
      expect(etag2).toBe(undone.headers.get("etag"));
      expect((await h.call("GET", USER, { token: tokens.TOKEN, headers: { "if-none-match": etag2 } })).status).toBe(304);

      // A write with the old revision fails. The next conditional read with the old ETag gets revision 2 again.
      await expectError(await h.call("PATCH", USER, { token: tokens.TOKEN, headers: { "if-match": '"0"' }, body: { set: { theme: "system" } } }), 412, "revision_mismatch");
      expect((await h.call("GET", USER, { token: tokens.TOKEN, headers: { "if-none-match": etag } })).status).toBe(200);
      const written = await h.call("PATCH", USER, { token: tokens.TOKEN, headers: { "if-match": '"2"' }, body: { set: { theme: "system" } } });
      expect(written.status).toBe(200);
      expect((await json<SegmentBody>(written)).revision).toBe(3);
    });

    it("decodes a URL-encoded user id, and refuses one that is too long", async () => {
      const h = harness(db());
      const userId = "a/b c@é?#%";
      const path = `/api/v1/projects/demo/users/${encodeURIComponent(userId)}/segments/prefs`;
      expect((await h.call("PATCH", path, { token: tokens.TOKEN, body: { set: { font_size: 20 } } })).status).toBe(200);
      expect(await db().query("SELECT user_id FROM app_user")).toEqual([{ user_id: userId }]);
      expect(await json(await h.call("GET", `${path}/explain/font_size`, { token: tokens.TOKEN }))).toMatchObject({ stored: 20, source: "user" });
      await expectError(await h.call("GET", `/api/v1/projects/demo/users/${"x".repeat(257)}/segments/prefs`, { token: tokens.TOKEN }), 422, "invalid_user_id");
      expect((await h.call("GET", `/api/v1/projects/demo/users/${"x".repeat(256)}/segments/prefs`, { token: tokens.TOKEN })).status).toBe(200);
      // Postgres cannot store a NUL character in text, so both databases refuse it the same way.
      await expectError(await h.call("GET", "/api/v1/projects/demo/users/a%00b/segments/prefs", { token: tokens.TOKEN }), 422, "invalid_user_id");
    });

    it("answers a generic 500, and the log has the real error but no token", async () => {
      const real = db();
      const broken: Db = {
        ...real,
        query: (sql, params) => (sql.includes("FROM segment_revision") ? Promise.reject(new Error("disk on fire at /secret/path")) : real.query(sql, params)),
      };
      const h = harness(broken);
      const res = await h.call("GET", USER, { token: tokens.TOKEN });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal error", code: "internal" });
      const log = h.lines.join("\n");
      expect(log).toContain("disk on fire");
      expect(log).not.toContain(tokens.TOKEN);
    });

    it("never writes a token or a stored value to the log", async () => {
      const h = harness(db());
      const markers = ["marker-tag-71c2", "marker-motd-9a4e", "marker-bad-3d1f"];
      await h.call("PATCH", USER, { token: tokens.TOKEN, body: { set: { tags: [markers[0]] } } });
      await h.call("PATCH", SITE, { token: tokens.TOKEN, body: { set: { motd: markers[1] } } });
      await expectError(await h.call("PATCH", USER, { token: tokens.TOKEN, body: { set: { theme: markers[2] } } }), 422, "not_in_enum");
      await h.call("GET", USER, { token: tokens.TOKEN });
      await h.call("GET", `${SITE}/explain/motd`, { token: tokens.RO_TOKEN });
      await h.call("GET", "/api/v1/projects/demo/definitions", { token: tokens.TOKEN });
      await h.call("GET", USER, { token: tokens.OTHER_TOKEN });
      await h.call("GET", USER, { token: tokens.REVOKED_TOKEN });
      await h.call("PATCH", USER, { token: tokens.RO_TOKEN, body: { set: { tags: [markers[0]] } } });

      expect(h.lines.length).toBeGreaterThanOrEqual(9);
      const log = h.lines.join("\n");
      for (const secret of [tokens.TOKEN, tokens.RO_TOKEN, tokens.OTHER_TOKEN, tokens.REVOKED_TOKEN, ...markers]) {
        expect(log).not.toContain(secret);
        // Not even the random part of a token.
        if (secret.startsWith("pbp_")) expect(log).not.toContain(secret.slice(12));
      }
    });
  });
}

describe("If-None-Match and If-Match", () => {
  const etag = '"abc123"';

  it("matches a strong or weak tag, a tag in a list and *, and nothing else", () => {
    expect(noneMatchHits(undefined, etag)).toBe(false);
    expect(noneMatchHits('"abc123"', etag)).toBe(true);
    expect(noneMatchHits('W/"abc123"', etag)).toBe(true);
    expect(noneMatchHits(' "zzz" , W/"abc123" ', etag)).toBe(true);
    expect(noneMatchHits("*", etag)).toBe(true);
    expect(noneMatchHits('"abc1234"', etag)).toBe(false);
    expect(noneMatchHits("abc123", etag)).toBe(false);
    expect(noneMatchHits("", etag)).toBe(false);
  });

  it("reads a quoted whole revision, treats * as no check and refuses anything else", () => {
    expect(parseIfMatch(undefined)).toBeUndefined();
    expect(parseIfMatch("*")).toBeUndefined();
    expect(parseIfMatch('"0"')).toBe(0);
    expect(parseIfMatch(' "42" ')).toBe(42);
    for (const bad of ["", "3", 'W/"3"', '"3.0"', '"-3"', '"3", "4"', '"1234567890123456"']) {
      expect(() => parseIfMatch(bad), bad).toThrow(expect.objectContaining({ code: "invalid_request", status: 400 }) as Error);
    }
  });
});
