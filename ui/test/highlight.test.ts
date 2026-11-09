import { describe, expect, it } from "vitest";
import { tokenize, tokenLines, type TokenKind } from "../src/highlight.js";

const SAMPLE = [
  "// Genres from the catalogue.",
  "async function run(ctx) {",
  '  const r = await ctx.fetch("http://api.test/genres?x=\\"1\\"");',
  "  /* 0x1F, 1_000n and 2.5e3 */ const n = [0x1f, 1_000n, 2.5e3, .5];",
  "  return `${r.status}: ${n.map((v) => `#${v}`).join(', ')}`;",
  "}",
].join("\n");

/** The text of each token of one kind, in order. */
const of = (src: string, kind: TokenKind) => tokenize(src).filter((t) => t.kind === kind).map((t) => t.text);

describe("tokenize", () => {
  // One lost or added character moves every character after it away from the text area above.
  it.each([SAMPLE, "", "\r\n\r\nx\r\n", "'open string\nnext();", "`open template ${a", "/* open comment", "é = ü('😀');", "a / b / c; x = /\"/;"])("gives back the input: %j", (src) => {
    expect(tokenize(src).map((t) => t.text).join("")).toBe(src);
    expect(tokenLines(src).map((line) => line.map((t) => t.text).join("")).join("\n")).toBe(src);
  });

  it("names keywords, strings, comments, numbers and function names", () => {
    expect(of(SAMPLE, "keyword")).toEqual(["async", "function", "const", "await", "const", "return"]);
    expect(of(SAMPLE, "function")).toEqual(["run", "fetch", "map", "join"]);
    expect(of(SAMPLE, "comment")).toEqual(["// Genres from the catalogue.", "/* 0x1F, 1_000n and 2.5e3 */"]);
    expect(of(SAMPLE, "number")).toEqual(["0x1f", "1_000n", "2.5e3", ".5"]);
    // A template's expressions are code: `r.status` and the inner call are not part of the string.
    expect(of(SAMPLE, "string")).toEqual(['"http://api.test/genres?x=\\"1\\""', "`${", "}: ${", "`#${", "}`", "', '", "}`"]);
  });

  it("ends a quoted string at the end of its line, so a quote in a regex colours one line at most", () => {
    expect(of('x = /"/;\nnext();', "function")).toEqual(["next"]);
  });

  it("cuts a token that spans lines at each line break", () => {
    expect(tokenLines("/* a\nb */ x")).toEqual([[{ kind: "comment", text: "/* a" }], [{ kind: "comment", text: "b */" }, { kind: "plain", text: " x" }]]);
  });
});
