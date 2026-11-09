import { describe, expect, it } from "vitest";
import { useWorld } from "./helpers.js";

// The fake server is the SDK's only counterpart in these tests, so it gets its own checks against the /api/v1 contract.
const world = useWorld();

async function ask(
  server: { url: string; token: string },
  path: string,
  init: RequestInit & { token?: string | null } = {},
) {
  const { token = server.token, headers, ...rest } = init;
  const response = await fetch(`${server.url}${path}`, {
    ...rest,
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...(headers as Record<string, string> | undefined) },
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

const SEGMENT = "/api/v1/projects/demo/users/u1/segments/settings";
const JSON_HEADERS = { "Content-Type": "application/json" };

describe("the fake server", () => {
  it("answers 401 for a missing or wrong token, with the error body shape", async () => {
    const server = await world.server();
    for (const token of [null, "pbp_wrong"]) {
      const response = await ask(server, SEGMENT, { token });
      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: "unauthorized" });
      expect(typeof response.body?.hint).toBe("string");
    }
  });

  it("ignores identity headers", async () => {
    const server = await world.server();
    const response = await ask(server, SEGMENT, { token: null, headers: { "X-Forwarded-User": "admin" } });
    expect(response.status).toBe(401);
  });

  it("answers 403 for another project and for a read-only token on a write", async () => {
    const server = await world.server({ readOnly: true });
    expect((await ask(server, "/api/v1/projects/other/users/u1/segments/settings")).body).toMatchObject({ code: "forbidden_project" });
    const write = await ask(server, SEGMENT, { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ set: { fontSize: 20 } }) });
    expect(write.status).toBe(403);
    expect(write.body).toMatchObject({ code: "token_read_only" });
  });

  it("answers 400 when the user and the scope disagree", async () => {
    const server = await world.server();
    expect((await ask(server, "/api/v1/projects/demo/users/u1/segments/global")).body).toMatchObject({ code: "user_not_allowed" });
    expect((await ask(server, "/api/v1/projects/demo/segments/settings")).body).toMatchObject({ code: "user_required" });
  });

  it("sends an ETag that covers the whole body, the revision included, and answers 304", async () => {
    const server = await world.server();
    const first = await ask(server, SEGMENT);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    expect(first.headers.get("cache-control")).toBe("no-cache");

    const same = await ask(server, SEGMENT, { headers: { "If-None-Match": etag ?? "" } });
    expect(same.status).toBe(304);
    expect(same.body).toBeUndefined();

    // A write that sets the value the default already has: a new revision, and a new source, so a new ETag.
    const write = { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ set: { fontSize: 14 } }) };
    const written = await ask(server, SEGMENT, write);
    const after = await ask(server, SEGMENT, { headers: { "If-None-Match": etag ?? "" } });
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ revision: 1 });

    // The same write again changes nothing but the revision, and that changes the ETag too.
    const again = await ask(server, SEGMENT, write);
    expect(again.body).toMatchObject({ revision: 2, values: written.body?.values });
    expect(again.headers.get("etag")).not.toBe(written.headers.get("etag"));
    expect((await ask(server, SEGMENT, { headers: { "If-None-Match": written.headers.get("etag") ?? "" } })).status).toBe(200);

    // A changed default changes the ETag for a user who never wrote anything.
    const other = "/api/v1/projects/demo/users/u2/segments/settings";
    const before = (await ask(server, other)).headers.get("etag");
    server.setDefault("settings", "fontSize", 20);
    expect((await ask(server, other)).headers.get("etag")).not.toBe(before);
  });

  it("checks a write: 415, 412, 422 with the domain code, key and expected", async () => {
    const server = await world.server();
    const patch = (body: unknown, headers: Record<string, string> = JSON_HEADERS) =>
      ask(server, SEGMENT, { method: "PATCH", headers, body: JSON.stringify(body) });

    expect((await patch({ set: { fontSize: 20 } }, { "Content-Type": "text/plain" })).status).toBe(415);

    const bad = await patch({ set: { fontSize: 2.5 } });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: "invalid_type", key: "fontSize", expected: "int, from 8 to 40" });
    expect(typeof bad.body?.hint).toBe("string");
    expect((await patch({ set: { theme: "neon" } })).body).toMatchObject({ code: "not_in_enum", key: "theme" });
    expect((await patch({ set: { nope: 1 } })).body).toMatchObject({ code: "unknown_preference", key: "nope" });
    expect((await patch({})).body).toMatchObject({ code: "invalid_request" });

    const ok = await patch({ set: { fontSize: 20 } }, { ...JSON_HEADERS, "If-Match": '"0"' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ revision: 1, values: { fontSize: 20 }, sources: { fontSize: "user" } });
    expect(ok.headers.get("etag")).toMatch(/^"/);

    const stale = await patch({ set: { fontSize: 21 } }, { ...JSON_HEADERS, "If-Match": '"0"' });
    expect(stale.status).toBe(412);
    expect(stale.body).toMatchObject({ code: "revision_mismatch" });
  });

  it("reads If-None-Match as the contract says: a weak tag matches, so do a list and *", async () => {
    const server = await world.server();
    const etag = (await ask(server, SEGMENT)).headers.get("etag") ?? "";
    for (const header of [`W/${etag}`, `"no-such-tag", ${etag}`, "*"]) {
      expect((await ask(server, SEGMENT, { headers: { "If-None-Match": header } })).status, header).toBe(304);
    }
    expect((await ask(server, SEGMENT, { headers: { "If-None-Match": '"no-such-tag"' } })).status).toBe(200);
  });

  it("reads If-Match as the contract says: a quoted revision, or * for no check, or 400", async () => {
    const server = await world.server();
    const patch = (ifMatch: string, value: number) =>
      ask(server, SEGMENT, { method: "PATCH", headers: { ...JSON_HEADERS, "If-Match": ifMatch }, body: JSON.stringify({ set: { fontSize: value } }) });
    expect((await patch('"0"', 20)).status).toBe(200);
    expect((await patch("*", 21)).status).toBe(200);
    expect((await patch('"0"', 22)).status).toBe(412);
    const bare = await patch("2", 22);
    expect(bare.status).toBe(400);
    expect(bare.body).toMatchObject({ code: "invalid_request" });
  });

  it("ignores a stored value that no longer fits, and says so in meta", async () => {
    const server = await world.server();
    server.setStored("settings", "u1", "fontSize", 99);
    const response = await ask(server, SEGMENT);
    expect(response.body).toMatchObject({
      values: { fontSize: 14 },
      sources: { fontSize: "default" },
      meta: { fontSize: { invalid_override: true } },
    });
  });

  it("lists the definitions with an ETag, and explains a key", async () => {
    const server = await world.server();
    const defs = await ask(server, "/api/v1/projects/demo/definitions");
    expect(defs.status).toBe(200);
    expect(defs.body).toMatchObject({ definition_version: 1 });
    const etag = defs.headers.get("etag") ?? "";
    expect((await ask(server, "/api/v1/projects/demo/definitions", { headers: { "If-None-Match": etag } })).status).toBe(304);

    const explained = await ask(server, `${SEGMENT}/explain/fontSize`);
    expect(explained.body).toMatchObject({ key: "fontSize", state: "public", type: "int", default: 14, stored: null, stored_valid: null, value: 14, source: "default" });
  });

  it("can fail on purpose: a status, a dropped socket, a hang and a stop", async () => {
    const server = await world.server();
    server.script({ kind: "status", status: 503, body: { error: "unavailable", code: "unavailable", hint: "retry" } });
    expect((await ask(server, SEGMENT)).status).toBe(503);
    expect((await ask(server, SEGMENT)).status).toBe(200);

    server.script({ kind: "drop" });
    await expect(ask(server, SEGMENT)).rejects.toThrow();

    await server.stop();
    await expect(ask(server, SEGMENT)).rejects.toThrow();
    await server.restart();
    expect((await ask(server, SEGMENT)).status).toBe(200);
  });
});
