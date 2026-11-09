import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { UI_CSP } from "../src/http/static.js";
import { createLogger } from "../src/logger.js";

const db = openDb({ dialect: "sqlite", path: ":memory:" });
const ui = mkdtempSync(join(tmpdir(), "prefbase-ui-"));
const INDEX = '<!doctype html><html><body><div id="root"></div></body></html>';
mkdirSync(join(ui, "assets"));
writeFileSync(join(ui, "index.html"), INDEX);
writeFileSync(join(ui, "assets", "index-AbC123.js"), "console.log(1)");
writeFileSync(join(ui, "favicon.svg"), "<svg/>");
afterAll(async () => {
  rmSync(ui, { recursive: true, force: true });
  await db.close();
});

function app(dir: string) {
  const lines: string[] = [];
  const logger = createLogger("debug", { write: (line: string) => void lines.push(line) });
  return { app: createApp({ db, logger, config: parseConfig({ PREFBASE_UI_DIR: dir }) }), lines };
}

describe("the admin UI", () => {
  const { app: served } = app(ui);

  it("serves index.html at / with the page headers", async () => {
    const res = await served.request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    expect(res.headers.get("content-security-policy")).toBe(UI_CSP);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe(INDEX);
  });

  it("answers a deep link with index.html, so the app can route it", async () => {
    for (const path of ["/projects/web", "/projects/web.app/tokens", "/sign-in", "/index.html"]) {
      const res = await served.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
      expect(await res.text(), path).toBe(INDEX);
    }
  });

  it("serves a hashed bundle file for a year, and other files with no-cache", async () => {
    const js = await served.request("/assets/index-AbC123.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await js.text()).toBe("console.log(1)");

    const icon = await served.request("/favicon.svg");
    expect(icon.headers.get("content-type")).toMatch(/^image\/svg\+xml/);
    expect(icon.headers.get("cache-control")).toBe("no-cache");
  });

  it("answers 404, not the page, for an unknown bundle file", async () => {
    const res = await served.request("/assets/index-old.js");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
  });

  it("never answers under /api/, and leaves the open routes alone", async () => {
    for (const path of ["/api", "/api/", "/api/v1/anything", "/api/admin/nothing-here"]) {
      const res = await served.request(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-type"), path).toMatch(/^application\/json/);
    }
    expect(await (await served.request("/health")).json()).toEqual({ status: "ok" });
    expect((await served.request("/openapi.json")).headers.get("content-type")).toMatch(/^application\/json/);
  });

  it("answers GET and HEAD only", async () => {
    const head = await served.request("/projects/web", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-security-policy")).toBe(UI_CSP);
    const post = await served.request("/projects/web", { method: "POST" });
    expect(post.status).toBe(404);
    expect(post.headers.get("content-type")).toMatch(/^application\/json/);
  });
});

describe("a missing UI directory", () => {
  it("logs one warning, answers 404 for UI paths and leaves the API working", async () => {
    const { app: bare, lines } = app(join(ui, "not-built"));
    const warnings = lines.filter((l) => (JSON.parse(l) as { level: number }).level === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("admin UI");

    const res = await bare.request("/");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
    expect((await bare.request("/health")).status).toBe(200);
  });
});
