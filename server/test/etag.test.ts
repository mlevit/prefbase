import { describe, expect, it } from "vitest";
import { canonicalJson, etagOf, etagOfJson } from "../src/domain/index.js";

describe("canonicalJson", () => {
  it("sorts object keys at every level and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
  });

  it("keeps a __proto__ key that came from JSON", () => {
    const parsed: unknown = JSON.parse('{"__proto__":{"x":1},"a":2}');
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"x":1},"a":2}');
  });
});

describe("etagOf", () => {
  const resolved = {
    values: { limits: { b: { max: 2, min: 1 }, a: { min: 0, max: 9 } }, theme: "dark" },
    sources: { limits: "user" as const, theme: "default" as const },
    meta: {},
  };

  it("is a quoted 22-character base64url hash", () => {
    expect(etagOf(resolved)).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
  });

  it("is the same for the same content in another key order, also inside a map of objects", () => {
    const reordered = {
      meta: {},
      sources: { theme: "default" as const, limits: "user" as const },
      values: { theme: "dark", limits: { a: { max: 9, min: 0 }, b: { min: 1, max: 2 } } },
    };
    expect(etagOf(reordered)).toBe(etagOf(resolved));
  });

  it("changes when a value, a source or the meta changes", () => {
    const base = etagOf(resolved);
    expect(etagOf({ ...resolved, values: { ...resolved.values, theme: "light" } })).not.toBe(base);
    expect(etagOf({ ...resolved, sources: { ...resolved.sources, theme: "user" } })).not.toBe(base);
    expect(etagOf({ ...resolved, meta: { theme: { invalid_override: true } } })).not.toBe(base);
  });

  it("ignores the revision", () => {
    expect(etagOf({ ...resolved, revision: 1 } as typeof resolved)).toBe(etagOf({ ...resolved, revision: 99 } as typeof resolved));
  });

  it("is etagOfJson of values, sources and meta", () => {
    expect(etagOfJson({ meta: resolved.meta, values: resolved.values, sources: resolved.sources })).toBe(etagOf(resolved));
    expect(etagOfJson({ a: 1 })).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    expect(etagOfJson({ a: 1, b: [1, 2] })).toBe(etagOfJson({ b: [1, 2], a: 1 }));
  });
});
