import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sourceHash, trimSource } from "../src/functions.js";
import { cli, json, publishAsPerson, scratch, type Scratch } from "./harness.js";

// The cases are shared with the server test (server/test/functions-trim.test.ts): the two `trimSource` functions must agree.
const CASES = JSON.parse(readFileSync(new URL("../../server/test/fixtures/trim-source.json", import.meta.url), "utf8")) as { name: string; input: string; expected: string }[];
/** The SHA-256 of a text. The tests do not use the CLI's `sourceHash` for an expected value: it trims. */
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("trimSource in the CLI", () => {
  it.each(CASES)("$name", ({ input, expected }) => {
    expect(trimSource(input)).toBe(expected);
    expect(trimSource(expected)).toBe(expected);
  });

  it("hashes the trimmed text", () => {
    expect(sourceHash("\n\n  code();\n\n")).toBe(sha("  code();"));
  });
});

describe("the CLI and the server trim function source the same way", () => {
  let s: Scratch;
  beforeAll(async () => {
    s = await scratch();
    for (const args of [
      ["projects", "create", "trim"],
      ["segments", "create", "trim", "prefs", "--scope", "user"],
    ]) {
      const r = await cli(s, args);
      expect(r.code, `${args.join(" ")}: ${r.stderr}`).toBe(0);
    }
  });
  afterAll(async () => {
    await s.stop();
  });

  it("stores what the CLI trims to, and shows the hash that the CLI computes", async () => {
    for (const [i, c] of CASES.entries()) {
      const key = `case_${i}`;
      const definition = { type: "string", default: "a", functions: { options: { source: c.input, fallback: ["a"] } } };
      if (c.expected === "") {
        // A source of blank lines only is refused, as it was before the trim.
        const refused = await s.raw("POST", "/api/admin/projects/trim/segments/prefs/preferences", { key, definition });
        expect({ case: c.name, status: refused.status, code: ((await refused.json()) as { code: string }).code }).toEqual({ case: c.name, status: 422, code: "invalid_definition" });
        continue;
      }
      await publishAsPerson(s, "trim", "prefs", key, definition);
      const shown = json<{ definition: { functions: { options: { source: string } } }; functions: { options: { sourceHash: string } } }>(await cli(s, ["prefs", "show", "trim", "prefs", key, "--json"]));
      expect({ case: c.name, source: shown.definition.functions.options.source }).toEqual({ case: c.name, source: trimSource(c.input) });
      expect({ case: c.name, hash: shown.functions.options.sourceHash }).toEqual({ case: c.name, hash: sourceHash(c.input) });
      expect((await cli(s, ["prefs", "show", "trim", "prefs", key])).stdout).toContain(`source sha256 ${sha(c.expected).slice(0, 12)}`);
    }
  });

  it("plans a file with padded function source as unchanged", async () => {
    const out = join(s.dir, "trim.json");
    expect((await cli(s, ["export", "trim", "--out", out])).code).toBe(0);
    const file = JSON.parse(await readFile(out, "utf8")) as { segments: { preferences: { key: string; functions?: { options: { source: string } } }[] }[] };
    const padded = file.segments.flatMap((x) => x.preferences).filter((p) => p.functions !== undefined);
    expect(padded.length).toBeGreaterThan(0);
    for (const p of padded) if (p.functions !== undefined) p.functions.options.source = `\n\n${p.functions.options.source}\n\n`;
    await writeFile(out, JSON.stringify(file));
    const diff = await cli(s, ["diff", out]);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toContain("Summary: 0 create, 0 revise");
  });
});
