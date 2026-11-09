/**
 * A small JavaScript tokenizer for the code boxes (`components/Code.tsx`): keywords, strings, template strings,
 * comments, numbers, function names and punctuation. It only colours the text and never changes it: the tokens joined
 * give back the input, so the coloured layer lines up with the text area above it. It does not know regular expression
 * literals. A quoted string ends at the end of its line, so a quote in a regex colours one line at most.
 */

export type TokenKind = "keyword" | "string" | "comment" | "number" | "function" | "punctuation" | "plain";

export interface Token {
  kind: TokenKind;
  text: string;
}

const KEYWORDS = new Set(
  (
    "async await break case catch class const continue debugger default delete do else export extends false finally for " +
    "function if import in instanceof let new null of return static super switch this throw true try typeof undefined var " +
    "void while with yield"
  ).split(" "),
);

const SPACE = /\s+/y;
const NAME = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
const NUMBER = /(?:0[xXoObB][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y;
const CALL = /\s*\(/y;

/** The end of a quoted string: after its closing quote, or at the end of its line when it has none. */
function quoteEnd(src: string, from: number, quote: string): number {
  let i = from + 1;
  while (i < src.length && src[i] !== "\n") {
    if (src[i] === quote) return i + 1;
    i += src[i] === "\\" ? 2 : 1;
  }
  return Math.min(i, src.length);
}

/** The end of a template's text: after its closing backtick, or after a `${` that opens an expression. */
function templateEnd(src: string, from: number): { end: number; opens: boolean } {
  let i = from;
  while (i < src.length) {
    if (src[i] === "`") return { end: i + 1, opens: false };
    if (src[i] === "$" && src[i + 1] === "{") return { end: i + 2, opens: true };
    i += src[i] === "\\" ? 2 : 1;
  }
  return { end: src.length, opens: false };
}

/** The source as tokens, in order. Next tokens of the same kind are one token. */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  /** One entry per open `${` of a template: how many `{` are open inside it. */
  const depth: number[] = [];
  let i = 0;
  const push = (kind: TokenKind, end: number) => {
    const text = src.slice(i, end);
    const last = out[out.length - 1];
    if (last?.kind === kind) last.text += text;
    else out.push({ kind, text });
    i = end;
  };
  /** The end of a match of `re` at `i`, or 0 for none. */
  const match = (re: RegExp) => {
    re.lastIndex = i;
    return re.test(src) ? re.lastIndex : 0;
  };
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    let end: number;
    if (c === "/" && next === "/") {
      const nl = src.indexOf("\n", i);
      push("comment", nl === -1 ? src.length : nl);
    } else if (c === "/" && next === "*") {
      const close = src.indexOf("*/", i + 2);
      push("comment", close === -1 ? src.length : close + 2);
    } else if (c === '"' || c === "'") {
      push("string", quoteEnd(src, i, c));
    } else if (c === "`" || (c === "}" && depth.at(-1) === 0)) {
      // A backtick starts a template. A `}` that closes a template's `${` goes back to its text.
      if (c === "}") depth.pop();
      const t = templateEnd(src, i + 1);
      if (t.opens) depth.push(0);
      push("string", t.end);
    } else if ((end = match(SPACE)) > 0) {
      push("plain", end);
    } else if ((end = match(NUMBER)) > 0) {
      push("number", end);
    } else if ((end = match(NAME)) > 0) {
      CALL.lastIndex = end;
      push(KEYWORDS.has(src.slice(i, end)) ? "keyword" : CALL.test(src) ? "function" : "plain", end);
    } else {
      const top = depth.length - 1;
      if (top >= 0 && (c === "{" || c === "}")) depth[top] = (depth[top] ?? 0) + (c === "{" ? 1 : -1);
      push("punctuation", i + 1);
    }
  }
  return out;
}

/** The tokens line by line, for a view with a number per line. A token that spans lines is cut at each line break. */
export function tokenLines(src: string): Token[][] {
  let line: Token[] = [];
  const lines = [line];
  for (const t of tokenize(src)) {
    t.text.split("\n").forEach((text, n) => {
      if (n > 0) {
        line = [];
        lines.push(line);
      }
      if (text !== "") line.push({ kind: t.kind, text });
    });
  }
  return lines;
}
