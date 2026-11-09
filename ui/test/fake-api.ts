import { vi } from "vitest";

export type Handler = (body: unknown) => [number, unknown?];

/**
 * Replaces fetch with a table of answers, keyed "METHOD /path?query". An unknown request fails the test with a 599,
 * so a missing route shows up. `calls` lists each request in order.
 */
export function fakeApi(routes: Record<string, Handler>) {
  const calls: { key: string; body: unknown }[] = [];
  const fetchMock = vi.fn((input: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${input}`;
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ key, body });
    const handler = routes[key];
    const [status, json] = handler ? handler(body) : [599, { error: `no fake route for ${key}`, code: "test" }];
    const text = json === undefined ? "" : JSON.stringify(json);
    return Promise.resolve(new Response(status === 204 ? null : text, { status, headers: { "Content-Type": "application/json" } }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

export const ME = { method: "session", name: "admin", actor: "admin:admin" };

export function error(code: string, message: string, hint: string, extra: Record<string, string> = {}) {
  return { error: message, code, hint, ...extra };
}
