import { describe, expect, it } from "vitest";
import { toPostgresPlaceholders } from "../src/db/placeholders.js";

describe("toPostgresPlaceholders", () => {
  it("numbers each placeholder in order", () => {
    expect(toPostgresPlaceholders("SELECT * FROM t WHERE a = ? AND b IN (?, ?)")).toBe("SELECT * FROM t WHERE a = $1 AND b IN ($2, $3)");
  });

  it("leaves a ? inside strings, quoted identifiers and comments alone", () => {
    expect(toPostgresPlaceholders("SELECT 'a?b', 'it''s ?', \"col?\" FROM t WHERE x = ?")).toBe(
      "SELECT 'a?b', 'it''s ?', \"col?\" FROM t WHERE x = $1",
    );
    expect(toPostgresPlaceholders("SELECT ? -- why?\n, ? /* and ? here */ , ?")).toBe("SELECT $1 -- why?\n, $2 /* and ? here */ , $3");
  });

  it("returns SQL without placeholders unchanged, including an unclosed quote or comment", () => {
    expect(toPostgresPlaceholders("SELECT 1")).toBe("SELECT 1");
    expect(toPostgresPlaceholders("SELECT 'open ?")).toBe("SELECT 'open ?");
    expect(toPostgresPlaceholders("SELECT 1 /* open ?")).toBe("SELECT 1 /* open ?");
  });
});
