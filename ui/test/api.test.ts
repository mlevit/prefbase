import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, call, onUnauthorized } from "../src/api.js";
import { error, fakeApi } from "./fake-api.js";

afterEach(() => {
  vi.unstubAllGlobals();
  onUnauthorized(() => undefined);
});

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("the call did not fail");
}

describe("call", () => {
  it("turns an error body into an ApiError, as sentences, without the key prefix", async () => {
    fakeApi({ "POST /x": () => [422, error("invalid_default", "theme: the default does not fit", "change the default", { key: "theme", expected: "one of a, b" })] });
    const err = await failure(call("POST", "/x", { a: 1 }));
    expect(err).toMatchObject({ status: 422, code: "invalid_default", message: "The default does not fit.", hint: "Change the default.", key: "theme", expected: "one of a, b" });
  });

  it("sends JSON with the content type, and no content type without a body", async () => {
    const api = fakeApi({ "POST /x": () => [204], "GET /y": () => [200, { ok: true }] });
    await call("POST", "/x", { a: 1 });
    expect(await call("GET", "/y")).toEqual({ ok: true });
    const init = vi.mocked(fetch).mock.calls[0]?.[1] ?? {};
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(init.credentials).toBe("same-origin");
    const get = vi.mocked(fetch).mock.calls[1]?.[1] ?? {};
    expect(get.headers).not.toHaveProperty("Content-Type");
    expect(api.calls[0]?.body).toEqual({ a: 1 });
  });

  it("reports a 401 to the app, unless the caller handles it", async () => {
    const handler = vi.fn();
    onUnauthorized(handler);
    fakeApi({ "GET /x": () => [401, error("unauthorized", "no", "sign in")] });
    await failure(call("GET", "/x"));
    expect(handler).toHaveBeenCalledTimes(1);
    await failure(call("GET", "/x", undefined, { quiet401: true }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("never shows a 5xx body, and names a network failure", async () => {
    fakeApi({ "GET /x": () => [500, { error: "internal error", code: "internal" }] });
    expect(await failure(call("GET", "/x"))).toMatchObject({ status: 500, code: "internal", message: "The server hit an error." });

    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await failure(call("GET", "/x"))).toMatchObject({ status: 0, code: "network", message: "Prefbase did not answer." });
  });
});
