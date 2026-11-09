import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { createLogger } from "../src/logger.js";

const db = openDb({ dialect: "sqlite", path: ":memory:" });
const logger = createLogger("silent");
const config = parseConfig({});
afterAll(() => db.close());

describe("GET /health", () => {
  it("answers 200 with a body that says nothing about the server", async () => {
    const res = await createApp({ db, logger, config }).request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("answers 503 when the database does not answer, and still names nothing", async () => {
    const down: Db = { ...db, query: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432 database prefbase")) };
    const res = await createApp({ db: down, logger, config }).request("/health");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });
  });
});

describe("other paths", () => {
  it("answer 404 with a JSON error and a hint", async () => {
    const res = await createApp({ db, logger, config }).request("/api/v1/anything");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found", code: "not_found", hint: "check the method and the path: GET /openapi.json lists every route" });
  });
});
