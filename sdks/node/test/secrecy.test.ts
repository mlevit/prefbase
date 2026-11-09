import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { createPrefbase } from "../src/index.js";
import type { FetchLike } from "../src/types.js";
import { shippedFrom } from "./fake-server.js";
import { collectLogger, useWorld, type Settings } from "./helpers.js";

const world = useWorld();

/** Everything a caller or a log could show about a value: text, JSON and a deep inspect. */
function everything(value: unknown): string {
  let json = "";
  try {
    json = JSON.stringify(value) ?? "";
  } catch {
    json = "";
  }
  return `${String(value)}\n${json}\n${inspect(value, { depth: 12, showHidden: true })}`;
}

describe("the token", () => {
  it("is sent in the Authorization header and nowhere else", async () => {
    const server = await world.server();
    const segment = world.client(server).user("u1").segment<Settings>("settings");
    await segment.get();
    await segment.set({ fontSize: 20 });
    await segment.explain("fontSize");
    await world.client(server).definitions();

    expect(server.requests.length).toBeGreaterThan(3);
    for (const request of server.requests) {
      expect(request.headers.authorization).toBe(`Bearer ${server.token}`);
      expect(request.path).not.toContain(server.token);
      expect(request.body).not.toContain(server.token);
      for (const [name, value] of Object.entries(request.headers)) {
        if (name !== "authorization") expect(String(value)).not.toContain(server.token);
      }
    }
  });

  it("is in no error and no log line, whatever fails", async () => {
    const server = await world.server();
    const { logger, lines } = collectLogger();
    const token = server.token;
    const definition = shippedFrom(server);
    const seen: unknown[] = [];

    // A server that repeats the token in its error body.
    const echo = world.client(server, { logger, definition, token: "pbp_wrong" });
    server.script(
      { kind: "status", status: 401, body: { error: "bad token pbp_wrong", code: "unauthorized pbp_wrong", hint: "pbp_wrong is not valid" } },
      { kind: "status", status: 403, body: { error: "bad token pbp_wrong", code: "forbidden pbp_wrong", hint: "pbp_wrong" } },
    );
    seen.push(await echo.user("u1").segment("settings").get());
    seen.push(await echo.user("u2").segment<Settings>("settings").set({ fontSize: 20 }).catch((e: unknown) => e));
    expect(everything(seen)).not.toContain("pbp_wrong");
    expect(lines.join("\n")).not.toContain("pbp_wrong");

    // A custom fetch that puts the whole header into its error, and into the error's cause.
    const leaky: FetchLike = (_input, init) => {
      const header = JSON.stringify(init?.headers);
      return Promise.reject(new TypeError(`fetch failed: ${header}`, { cause: new Error(`socket closed, sent ${header}`) }));
    };
    const leaking = world.client(server, { logger, definition, fetch: leaky, ttlMs: 0 });
    seen.push(await leaking.user("u1").segment("settings").get());
    seen.push(await leaking.user("u1").segment<Settings>("settings").set({ fontSize: 20 }).catch((e: unknown) => e));
    seen.push(await leaking.definitions().catch((e: unknown) => e));
    seen.push(await leaking.user("u1").segment("settings").explain("theme").catch((e: unknown) => e));
    const bare = await createPrefbase({ url: server.url, token, project: "demo", fetch: leaky, logger })
      .user("u9")
      .segment("settings")
      .get()
      .catch((e: unknown) => e);
    seen.push(bare);

    // Down, timing out, 5xx, 4xx, and a body that is not a segment.
    const real = world.client(server, { logger, timeoutMs: 80, ttlMs: 0 });
    server.script({ kind: "hang" }, { kind: "hang" });
    seen.push(await real.user("u3").segment("settings").get().catch((e: unknown) => e));
    server.always({ kind: "status", status: 503, body: { error: "unavailable", code: "unavailable" } });
    seen.push(await real.user("u3").segment<Settings>("settings").set({ fontSize: 20 }).catch((e: unknown) => e));
    server.always({ kind: "status", status: 200, body: { nonsense: true } });
    seen.push(await real.user("u3").segment("settings").get().catch((e: unknown) => e));
    server.always(null);
    seen.push(await real.user("u3").segment<Settings>("settings").set({ fontSize: 2.5 }).catch((e: unknown) => e));
    await server.stop();
    seen.push(await real.user("u3").segment<Settings>("settings").set({ fontSize: 20 }).catch((e: unknown) => e));
    seen.push(await real.user("u4").segment("settings").get().catch((e: unknown) => e));

    expect(lines.length).toBeGreaterThan(2);
    expect(everything(seen)).not.toContain(token);
    expect(lines.join("\n")).not.toContain(token);
    // The scrubbed text is what stays.
    expect(everything(seen)).toContain("[token]");
  });

  it("is not in the client object, its handles or what they return", async () => {
    const server = await world.server();
    const cacheDir = await world.dir();
    const client = world.client(server, { cacheDir });
    const segment = client.user("u1").segment<Settings>("settings");
    const state = await segment.set({ fontSize: 20 });
    expect(everything([client, client.user("u1"), segment, state])).not.toContain(server.token);
  });
});
