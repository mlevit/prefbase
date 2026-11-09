import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";

describe("createLogger", () => {
  it("writes JSON lines and redacts tokens, values, URLs and auth headers", () => {
    const lines: string[] = [];
    const logger = createLogger("info", { write: (line: string) => void lines.push(line) });
    logger.info(
      {
        token: "pb_secret1",
        value: "secret2",
        values: { theme: "secret3" },
        url: "postgres://u:secret4@h/db",
        req: { headers: { authorization: "Bearer secret5", cookie: "s=secret6" } },
        nested: { token: "secret7", value: "secret8" },
        path: "/health",
      },
      "request",
    );
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? "";
    expect(line).not.toMatch(/secret/);
    expect(JSON.parse(line)).toMatchObject({ level: 30, msg: "request", path: "/health", token: "[redacted]" });
  });

  it("drops lines below its level", () => {
    const lines: string[] = [];
    const logger = createLogger("warn", { write: (line: string) => void lines.push(line) });
    logger.info("hidden");
    logger.warn("shown");
    expect(lines.map((l) => (JSON.parse(l) as { msg: string }).msg)).toEqual(["shown"]);
  });
});
