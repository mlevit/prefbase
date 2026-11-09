import { describe, expect, it } from "vitest";
import {
  hasNestedQuantifier,
  MAX_VALUE_BYTES,
  PATTERN_INPUT_CAP,
  validateDefinition,
  validateKey,
  validateValue,
  type ErrorCode,
  type PreferenceDefinition,
} from "../src/domain/index.js";

/** The error code of a definition check, or null when it passes. */
function defCode(def: unknown): ErrorCode | null {
  return validateDefinition(def as PreferenceDefinition, "k")?.code ?? null;
}

/** The error code of a value check, or null when it passes. */
function valueCode(def: PreferenceDefinition, value: unknown): ErrorCode | null {
  return validateValue(def, value, "k")?.code ?? null;
}

describe("validateKey", () => {
  it("accepts lowercase keys of 1 to 64 characters that start with a letter", () => {
    for (const key of ["a", "theme", "font.size", "a_b-c.9", "x".repeat(64)]) expect(validateKey(key, "preference")).toBeNull();
  });

  it("refuses everything else with invalid_key, 422 and a hint", () => {
    for (const key of ["", "Theme", "9lives", "_x", ".x", "a b", "a/b", "x".repeat(65), "ü", 7, null]) {
      const err = validateKey(key, "preference");
      expect(err?.code).toBe("invalid_key");
      expect(err?.status).toBe(422);
      expect(err?.hint).toMatch(/lowercase letters/);
    }
  });
});

describe("validateDefinition", () => {
  it("accepts each type with a default that fits", () => {
    expect(defCode({ type: "int", default: 3, constraints: { min: 1, max: 10 } })).toBeNull();
    expect(defCode({ type: "double", default: 0.5, constraints: { min: 0, max: 1 } })).toBeNull();
    expect(defCode({ type: "string", default: "light", constraints: { enum: ["light", "dark"] } })).toBeNull();
    expect(defCode({ type: "string", default: "07:30", constraints: { pattern: "^\\d{2}:\\d{2}$", maxLength: 5 } })).toBeNull();
    expect(defCode({ type: "bool", default: true, description: "on or off" })).toBeNull();
    expect(defCode({ type: "string", nullable: true, default: null })).toBeNull();
    expect(defCode({ type: "list", element: { type: "string" }, default: ["a"], constraints: { maxItems: 3, enum: ["a", "b"] } })).toBeNull();
    expect(defCode({ type: "map", element: { type: "int" }, default: { a: 1 }, constraints: { min: 0 } })).toBeNull();
    expect(
      defCode({
        type: "list",
        element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } },
        default: [{ name: "Ann" }],
        constraints: { maxItems: 10 },
      }),
    ).toBeNull();
  });

  it("refuses the function type with function_not_available and a hint that points to options and default functions", () => {
    const err = validateDefinition({ type: "function", default: 1 }, "k");
    expect(err?.code).toBe("function_not_available");
    expect(err?.status).toBe(422);
    expect(err?.hint).toMatch(/options function or a default function/);
  });

  it("refuses a malformed definition with invalid_definition", () => {
    const cases: unknown[] = [
      null,
      [],
      { type: "float", default: 1 },
      { type: "int", default: 1, colour: "red" },
      { type: "int", default: 1, nullable: "yes" },
      { type: "int", default: 1, description: 5 },
      { type: "int" },
      { type: "list", default: [] },
      { type: "map", default: {} },
      { type: "int", element: { type: "int" }, default: 1 },
      { type: "list", element: "string", default: [] },
      { type: "list", element: { type: "date" }, default: [] },
      { type: "list", element: { type: "string", size: 3 }, default: [] },
      { type: "list", element: { type: "object" }, default: [] },
      { type: "list", element: { type: "object", fields: {} }, default: [] },
      { type: "list", element: { type: "object", fields: { "9a": { type: "int" } } }, default: [] },
      { type: "list", element: { type: "object", fields: { a: { type: "list" } } }, default: [] },
      { type: "list", element: { type: "object", fields: { a: { type: "int", required: "yes" } } }, default: [] },
      { type: "list", element: { type: "object", fields: { a: { type: "int", min: 1 } } }, default: [] },
      { type: "list", element: { type: "object", fields: { a: { type: "int" } }, extra: 1 }, default: [] },
    ];
    for (const def of cases) expect(defCode(def), JSON.stringify(def)).toBe("invalid_definition");
  });

  it("refuses an unknown constraint and a constraint that does not apply to the type", () => {
    const cases: unknown[] = [
      { type: "int", default: 1, constraints: { minimum: 0 } },
      { type: "int", default: 1, constraints: [] },
      { type: "int", default: 1, constraints: { maxLength: 3 } },
      { type: "int", default: 1, constraints: { pattern: "a" } },
      { type: "int", default: 1, constraints: { maxItems: 3 } },
      { type: "string", default: "a", constraints: { min: 0 } },
      { type: "bool", default: true, constraints: { enum: [true] } },
      { type: "bool", default: true, constraints: { max: 1 } },
      { type: "list", element: { type: "object", fields: { a: { type: "int" } } }, default: [], constraints: { min: 0 } },
      { type: "list", element: { type: "object", fields: { a: { type: "string" } } }, default: [], constraints: { maxLength: 3 } },
    ];
    for (const def of cases) expect(defCode(def), JSON.stringify(def)).toBe("invalid_definition");
  });

  it("checks each constraint's own shape", () => {
    expect(defCode({ type: "string", default: "a", constraints: { enum: [] } })).toBe("invalid_definition");
    expect(defCode({ type: "string", default: "a", constraints: { enum: "a" } })).toBe("invalid_definition");
    expect(defCode({ type: "string", default: "a", constraints: { enum: ["a", 1] } })).toBe("invalid_definition");
    expect(defCode({ type: "string", default: "a", constraints: { enum: ["a", "a"] } })).toBe("invalid_definition");
    expect(defCode({ type: "int", default: 1, constraints: { enum: [1, 2.5] } })).toBe("invalid_definition");
    expect(defCode({ type: "double", default: 1, constraints: { enum: [1, 2.5] } })).toBeNull();
    expect(defCode({ type: "int", default: 1, constraints: { min: "0" } })).toBe("invalid_definition");
    expect(defCode({ type: "int", default: 5, constraints: { min: 10, max: 1 } })).toBe("invalid_definition");
    expect(defCode({ type: "int", default: 5, constraints: { min: 5, max: 5 } })).toBeNull();
    expect(defCode({ type: "string", default: "", constraints: { maxLength: -1 } })).toBe("invalid_definition");
    expect(defCode({ type: "string", default: "", constraints: { maxLength: 1.5 } })).toBe("invalid_definition");
    expect(defCode({ type: "list", element: { type: "int" }, default: [], constraints: { maxItems: -1 } })).toBe("invalid_definition");
  });

  it("refuses a pattern that does not compile, is too long or repeats a repeating group", () => {
    expect(defCode({ type: "string", default: "a", constraints: { pattern: "(" } })).toBe("invalid_pattern");
    expect(defCode({ type: "string", default: "a", constraints: { pattern: "" } })).toBe("invalid_pattern");
    expect(defCode({ type: "string", default: "a", constraints: { pattern: "a".repeat(257) } })).toBe("invalid_pattern");
    expect(defCode({ type: "string", default: "a", constraints: { pattern: "a".repeat(256) } })).toBe("invalid_default");
    expect(defCode({ type: "string", default: "aa", constraints: { pattern: "(a+)+" } })).toBe("invalid_pattern");
  });

  it("refuses a default that does not fit, with the reason", () => {
    const cases: [unknown, string][] = [
      [{ type: "int", default: 2.5 }, "invalid_type"],
      [{ type: "int", default: 50, constraints: { max: 10 } }, "out_of_range"],
      [{ type: "string", default: "blue", constraints: { enum: ["light", "dark"] } }, "not_in_enum"],
      [{ type: "string", default: null }, "invalid_type"],
      [{ type: "list", element: { type: "int" }, default: [1, 2, 3], constraints: { maxItems: 2 } }, "too_many_items"],
    ];
    for (const [def, reason] of cases) {
      const err = validateDefinition(def as PreferenceDefinition, "k");
      expect(err?.code).toBe("invalid_default");
      expect(err?.message).toContain(reason);
      expect(err?.expected).toBeTruthy();
    }
  });
});

describe("hasNestedQuantifier", () => {
  it("finds a repeated group that itself repeats", () => {
    for (const p of ["(a+)+", "(a*)*", "(a+){2,}", "((ab)+)+", "(?:a+)+", "(?<n>\\d+)*", "((a+)b)+", "(x(a*))+"]) {
      expect(hasNestedQuantifier(p), p).toBe(true);
    }
  });

  it("passes patterns without one, including escaped and bracketed look-alikes", () => {
    for (const p of ["(ab)+", "\\(a+\\)+", "[(a+)]+", "a+b+", "^\\d{2}:\\d{2}$", "(a+)?", "(a|b)+", "(?=a+)b", "[\\]+]+", "(a+?)b"]) {
      expect(hasNestedQuantifier(p), p).toBe(false);
    }
  });
});

describe("validateValue", () => {
  const int: PreferenceDefinition = { type: "int", default: 0 };
  const double: PreferenceDefinition = { type: "double", default: 0 };
  const str: PreferenceDefinition = { type: "string", default: "" };
  const bool: PreferenceDefinition = { type: "bool", default: false };

  it("checks scalar types exactly", () => {
    expect(valueCode(int, 2)).toBeNull();
    expect(valueCode(int, -7)).toBeNull();
    expect(valueCode(int, 2.5)).toBe("invalid_type");
    expect(valueCode(int, "2")).toBe("invalid_type");
    expect(valueCode(int, true)).toBe("invalid_type");
    expect(valueCode(int, 2 ** 53)).toBe("invalid_type");
    expect(valueCode(double, 2)).toBeNull();
    expect(valueCode(double, 2.5)).toBeNull();
    expect(valueCode(double, "2.5")).toBe("invalid_type");
    expect(valueCode(str, "x")).toBeNull();
    expect(valueCode(str, 1)).toBe("invalid_type");
    expect(valueCode(bool, true)).toBeNull();
    expect(valueCode(bool, 0)).toBe("invalid_type");
    expect(valueCode(bool, 1)).toBe("invalid_type");
    expect(valueCode(bool, "true")).toBe("invalid_type");
    expect(valueCode(int, undefined)).toBe("invalid_type");
    expect(valueCode(int, [])).toBe("invalid_type");
    expect(valueCode(int, {})).toBe("invalid_type");
  });

  it("allows null only when the definition is nullable", () => {
    expect(valueCode(int, null)).toBe("invalid_type");
    expect(valueCode({ ...int, nullable: true }, null)).toBeNull();
  });

  it("checks enum, min, max, maxLength and pattern", () => {
    const theme: PreferenceDefinition = { type: "string", default: "light", constraints: { enum: ["light", "dark"] } };
    expect(valueCode(theme, "dark")).toBeNull();
    expect(valueCode(theme, "blue")).toBe("not_in_enum");
    const size: PreferenceDefinition = { type: "int", default: 12, constraints: { min: 8, max: 40 } };
    expect(valueCode(size, 8)).toBeNull();
    expect(valueCode(size, 40)).toBeNull();
    expect(valueCode(size, 7)).toBe("out_of_range");
    expect(valueCode(size, 41)).toBe("out_of_range");
    const time: PreferenceDefinition = { type: "string", default: "07:30", constraints: { pattern: "^\\d{2}:\\d{2}$", maxLength: 5 } };
    expect(valueCode(time, "23:59")).toBeNull();
    expect(valueCode(time, "7:30")).toBe("pattern_mismatch");
    expect(valueCode(time, "123:45")).toBe("too_long");
    // maxLength counts code points, so one emoji is one character.
    expect(valueCode({ type: "string", default: "", constraints: { maxLength: 1 } }, "😀")).toBeNull();
  });

  it("checks a list: its items, their constraints and maxItems", () => {
    const tags: PreferenceDefinition = { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 2, maxLength: 3 } };
    expect(valueCode(tags, ["a", "b"])).toBeNull();
    expect(valueCode(tags, "a")).toBe("invalid_type");
    expect(valueCode(tags, { 0: "a" })).toBe("invalid_type");
    expect(valueCode(tags, ["a", "b", "c"])).toBe("too_many_items");
    expect(valueCode(tags, ["a", 1])).toBe("invalid_type");
    expect(valueCode(tags, ["a", "long"])).toBe("too_long");
    const err = validateValue(tags, ["a", 1], "tags");
    expect(err?.message).toBe("tags, item 1: the value is not a string");
    expect(err?.key).toBe("tags");
    expect(err?.expected).toBe("string, at most 3 characters");
  });

  it("checks a map: string keys, values that follow the element and maxItems", () => {
    const limits: PreferenceDefinition = { type: "map", element: { type: "int" }, default: {}, constraints: { maxItems: 2, min: 0 } };
    expect(valueCode(limits, { a: 1, b: 2 })).toBeNull();
    expect(valueCode(limits, [1, 2])).toBe("invalid_type");
    expect(valueCode(limits, { a: 1, b: 2, c: 3 })).toBe("too_many_items");
    expect(valueCode(limits, { a: "1" })).toBe("invalid_type");
    expect(valueCode(limits, { a: -1 })).toBe("out_of_range");
    expect(validateValue(limits, { a: -1 }, "limits")?.message).toBe('limits, entry "a": the value is out of range');
  });

  it("checks an object element: unknown fields, missing required fields and field types", () => {
    const children: PreferenceDefinition = {
      type: "list",
      element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } },
      default: [],
    };
    expect(valueCode(children, [{ name: "Ann", age: 4 }, { name: "Bo" }])).toBeNull();
    expect(valueCode(children, [{ name: "Ann", colour: "red" }])).toBe("unknown_field");
    expect(valueCode(children, [{ age: 4 }])).toBe("missing_field");
    expect(valueCode(children, [{ name: "Ann", age: "4" }])).toBe("invalid_type");
    expect(valueCode(children, [{ name: "Ann", age: null }])).toBe("invalid_type");
    expect(valueCode(children, ["Ann"])).toBe("invalid_type");
    const err = validateValue(children, [{ name: "Ann" }, { age: 4 }], "children");
    expect(err?.message).toBe('children, item 1, field "name": a required field is missing');
    expect(err?.expected).toBe("name (string, required)");
  });

  it("caps a string at 1024 characters when a pattern runs and the definition sets no maxLength", () => {
    expect(PATTERN_INPUT_CAP).toBe(1024);
    const word: PreferenceDefinition = { type: "string", default: "a", constraints: { pattern: "^[a-z]+$" } };
    expect(valueCode(word, "a".repeat(PATTERN_INPUT_CAP))).toBeNull();
    const err = validateValue(word, "a".repeat(PATTERN_INPUT_CAP + 1), "word");
    expect(err).toMatchObject({ code: "too_long", status: 422, key: "word", expected: "at most 1024 characters (the cap for a pattern without maxLength)" });
    // The cap counts code points, as maxLength does.
    expect(valueCode({ type: "string", default: "x", constraints: { pattern: "^.+$" } }, "😀".repeat(PATTERN_INPUT_CAP))).toBeNull();
    // It applies to each string item of a list too, because the pattern runs on each item.
    expect(valueCode({ type: "list", element: { type: "string" }, default: [], constraints: { pattern: "^a+$" } }, ["a".repeat(PATTERN_INPUT_CAP + 1)])).toBe(
      "too_long",
    );
    // Without a pattern there is no such cap.
    expect(valueCode({ type: "string", default: "" }, "a".repeat(5000))).toBeNull();
    // A default longer than the cap does not fit.
    expect(defCode({ type: "string", default: "a".repeat(PATTERN_INPUT_CAP + 1), constraints: { pattern: "^a+$" } })).toBe("invalid_default");
  });

  it("lets an explicit maxLength raise the pattern cap", () => {
    const long: PreferenceDefinition = { type: "string", default: "a", constraints: { pattern: "^[a-z]+$", maxLength: 4000 } };
    expect(valueCode(long, "a".repeat(3000))).toBeNull();
    expect(valueCode(long, "a".repeat(4000))).toBeNull();
    expect(validateValue(long, "a".repeat(4001), "long")).toMatchObject({ code: "too_long", expected: "at most 4000 characters" });
    // An explicit maxLength below the cap still wins.
    expect(valueCode({ ...long, constraints: { pattern: "^[a-z]+$", maxLength: 10 } }, "a".repeat(11))).toBe("too_long");
  });

  it("caps a value at 64 KB of UTF-8 JSON", () => {
    const text: PreferenceDefinition = { type: "string", default: "" };
    // JSON adds two quotes.
    expect(valueCode(text, "a".repeat(MAX_VALUE_BYTES - 2))).toBeNull();
    expect(valueCode(text, "a".repeat(MAX_VALUE_BYTES - 1))).toBe("too_large");
    // é is two bytes in UTF-8, so the cap is in bytes, not characters.
    expect(valueCode(text, "é".repeat(MAX_VALUE_BYTES / 2))).toBe("too_large");
  });

  it("returns a structured error: code, 422, key, expected, hint, and a message without the value", () => {
    const theme: PreferenceDefinition = { type: "string", default: "light", constraints: { enum: ["light", "dark"] } };
    const err = validateValue(theme, "secret-blue", "theme");
    expect(err).toMatchObject({ code: "not_in_enum", status: 422, key: "theme", expected: 'one of "light", "dark"' });
    expect(err?.hint).toBe('send one of "light", "dark"');
    expect(err?.message).not.toContain("secret-blue");
  });
});
