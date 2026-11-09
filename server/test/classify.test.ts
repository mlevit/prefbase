import { describe, expect, it } from "vitest";
import { classifyChange, convertersFor, validateValue, type ChangeClass, type PreferenceDefinition, type PreferenceType } from "../src/domain/index.js";

const TYPES: PreferenceType[] = ["int", "double", "string", "bool", "list", "map", "function"];

const BASE: Record<PreferenceType, PreferenceDefinition> = {
  int: { type: "int", nullable: false, default: 0 },
  double: { type: "double", nullable: false, default: 0 },
  string: { type: "string", nullable: false, default: "" },
  bool: { type: "bool", nullable: false, default: false },
  list: { type: "list", element: { type: "string" }, nullable: false, default: [] },
  map: { type: "map", element: { type: "string" }, nullable: false, default: {} },
  function: { type: "function", nullable: false, default: null },
};

// Rows: from. Columns: to, in the order of TYPES. s safe, w widening, m migrating.
const MATRIX: Record<PreferenceType, string> = {
  int: "s w m m m m m",
  double: "m s m m m m m",
  string: "m m s m m m m",
  bool: "m m m s m m m",
  list: "m m m m s m m",
  map: "m m m m m s m",
  function: "m m m m m m s",
};
const CLASS: Record<string, ChangeClass> = { s: "safe", w: "widening", m: "migrating" };

describe("classifyChange: every pair of the seven types", () => {
  for (const from of TYPES) {
    const row = MATRIX[from].split(" ");
    TYPES.forEach((to, i) => {
      const expected = CLASS[row[i] ?? ""];
      it(`${from} to ${to} is ${expected}`, () => {
        const result = classifyChange(BASE[from], BASE[to]);
        expect(result.class).toBe(expected);
        if (from === to) expect(result.reasons).toEqual([]);
        else expect(result.reasons).toContain(`${expected}: type ${from} to ${to}`);
      });
    });
  }
});

const int = (constraints?: PreferenceDefinition["constraints"], extra: Partial<PreferenceDefinition> = {}): PreferenceDefinition => ({
  type: "int",
  nullable: false,
  default: 10,
  ...(constraints ? { constraints } : {}),
  ...extra,
});
const str = (constraints?: PreferenceDefinition["constraints"], extra: Partial<PreferenceDefinition> = {}): PreferenceDefinition => ({
  type: "string",
  nullable: false,
  default: "a",
  ...(constraints ? { constraints } : {}),
  ...extra,
});
const list = (constraints?: PreferenceDefinition["constraints"], element: PreferenceDefinition["element"] = { type: "string" }): PreferenceDefinition => ({
  type: "list",
  element,
  nullable: false,
  default: [],
  ...(constraints ? { constraints } : {}),
});
const people = (fields: Record<string, { type: "string" | "int" | "double" | "bool"; required?: boolean }>): PreferenceDefinition => ({
  type: "list",
  element: { type: "object", fields },
  nullable: false,
  default: [],
});

/** [name, old, new, class, the reason it must give]. */
const CASES: [string, PreferenceDefinition, PreferenceDefinition, ChangeClass, string][] = [
  ["nothing changes", int({ min: 1 }), int({ min: 1 }), "safe", ""],
  ["default changes", int(), int(undefined, { default: 11 }), "safe", "safe: default changed"],
  ["description added", int(), int(undefined, { description: "Size" }), "safe", "safe: description changed"],
  ["description changed", int(undefined, { description: "a" }), int(undefined, { description: "b" }), "safe", "safe: description changed"],
  ["description removed", int(undefined, { description: "a" }), int(), "safe", "safe: description changed"],
  ["enum added", str(), str({ enum: ["a", "b"] }), "migrating", "migrating: enum added"],
  ["enum removed", str({ enum: ["a", "b"] }), str(), "widening", "widening: enum removed"],
  ["enum widened", str({ enum: ["a", "b"] }), str({ enum: ["a", "b", "c"] }), "widening", 'widening: enum widened: "c" added'],
  ["enum narrowed", str({ enum: ["a", "b"] }), str({ enum: ["a"] }), "migrating", 'migrating: enum narrowed: "b" removed'],
  ["enum member swapped", str({ enum: ["a", "b"] }), str({ enum: ["a", "c"] }), "migrating", 'migrating: enum narrowed: "b" removed'],
  ["enum reordered", str({ enum: ["a", "b"] }), str({ enum: ["b", "a"] }), "safe", ""],
  ["min added", int(), int({ min: 0 }), "migrating", "migrating: min added"],
  ["min removed", int({ min: 0 }), int(), "widening", "widening: min removed"],
  ["min lowered", int({ min: 5 }), int({ min: 1 }), "widening", "widening: min lowered from 5 to 1"],
  ["min raised", int({ min: 1 }), int({ min: 5 }), "migrating", "migrating: min raised from 1 to 5"],
  ["max added", int(), int({ max: 50 }), "migrating", "migrating: max added"],
  ["max removed", int({ max: 50 }), int(), "widening", "widening: max removed"],
  ["max raised", int({ max: 20 }), int({ max: 50 }), "widening", "widening: max raised from 20 to 50"],
  ["max lowered", int({ max: 50 }), int({ max: 20 }), "migrating", "migrating: max lowered from 50 to 20"],
  ["maxLength added", str(), str({ maxLength: 3 }), "migrating", "migrating: maxLength added"],
  ["maxLength removed", str({ maxLength: 3 }), str(), "widening", "widening: maxLength removed"],
  ["maxLength raised", str({ maxLength: 3 }), str({ maxLength: 9 }), "widening", "widening: maxLength raised from 3 to 9"],
  ["maxLength lowered", str({ maxLength: 9 }), str({ maxLength: 3 }), "migrating", "migrating: maxLength lowered from 9 to 3"],
  ["maxItems added", list(), list({ maxItems: 2 }), "migrating", "migrating: maxItems added"],
  ["maxItems removed", list({ maxItems: 2 }), list(), "widening", "widening: maxItems removed"],
  ["maxItems raised", list({ maxItems: 2 }), list({ maxItems: 4 }), "widening", "widening: maxItems raised from 2 to 4"],
  ["maxItems lowered", list({ maxItems: 4 }), list({ maxItems: 2 }), "migrating", "migrating: maxItems lowered from 4 to 2"],
  ["pattern added", str(), str({ pattern: "^[a-c]$" }), "migrating", "migrating: pattern added"],
  ["pattern removed", str({ pattern: "^[a-c]$" }), str(), "widening", "widening: pattern removed"],
  ["pattern changed", str({ pattern: "^[a-c]$" }), str({ pattern: "^[a-d]$" }), "migrating", "migrating: pattern changed"],
  ["non-null to nullable", int(), int(undefined, { nullable: true }), "widening", "widening: nullable: null is now allowed"],
  ["nullable to non-null", int(undefined, { nullable: true }), int(), "migrating", "migrating: nullable: null is no longer allowed"],
  ["int to double keeps the constraints", int({ min: 1, max: 20 }), { ...int({ min: 1, max: 20 }), type: "double" }, "widening", "widening: type int to double"],
  ["double to int", { ...int(), type: "double" }, int(), "migrating", "migrating: type double to int"],
  ["list element type changed", list(), list(undefined, { type: "int" }), "migrating", "migrating: element changed (list item or map value type, or object fields)"],
  ["list element int to double", list(undefined, { type: "int" }), list(undefined, { type: "double" }), "migrating", "migrating: element changed (list item or map value type, or object fields)"],
  ["object field added", people({ name: { type: "string", required: true } }), people({ name: { type: "string", required: true }, age: { type: "int" } }), "migrating", "migrating: element changed (list item or map value type, or object fields)"],
  ["object field made optional", people({ name: { type: "string", required: true } }), people({ name: { type: "string" } }), "migrating", "migrating: element changed (list item or map value type, or object fields)"],
  ["enum of list items narrowed", list({ enum: ["a", "b"] }), list({ enum: ["a"] }), "migrating", 'migrating: enum narrowed: "b" removed'],
  ["safe and widening together", int({ max: 20 }), int({ max: 30 }, { default: 11 }), "widening", "widening: max raised from 20 to 30"],
  ["widening and migrating together", str({ enum: ["a", "b"], maxLength: 5 }), str({ enum: ["a", "b", "c"], maxLength: 2 }), "migrating", "migrating: maxLength lowered from 5 to 2"],
];

// Values of many shapes: every value that fits the old definition of a safe or widening case must fit the new one.
const SCALARS = [-1000, -5, -1, 0, 1, 2, 5, 10, 11, 15, 20, 25, 50, 1000, 0.5, 2.5, "", "a", "b", "c", "d", "ab", "abc", "abcdefgh", "Z9", true, false];
const CANDIDATES: unknown[] = [
  null,
  ...SCALARS,
  [],
  ["a"],
  ["a", "b"],
  ["a", "b", "c"],
  ["a", "b", "c", "d"],
  [1, 2],
  [{ name: "Ann" }],
  [{ name: "Ann", age: 3 }],
  {},
  { x: "a" },
];

describe("classifyChange: each constraint direction", () => {
  for (const [name, oldDef, newDef, expected, reason] of CASES) {
    it(`${name} is ${expected}`, () => {
      const result = classifyChange(oldDef, newDef);
      expect(result.class).toBe(expected);
      if (reason === "") expect(result.reasons).toEqual([]);
      else expect(result.reasons).toContain(reason);
      if (expected !== "migrating") {
        // A safe or widening change fails no value that fit before.
        for (const value of CANDIDATES) {
          if (validateValue(oldDef, value) === null) expect(validateValue(newDef, value), `${JSON.stringify(value)}`).toBeNull();
        }
      }
    });
  }
});

describe("convertersFor", () => {
  it("names the kinds that fit each migrating change, with default always last", () => {
    expect(convertersFor(int(), { ...int(), type: "string", default: "x" })).toEqual(["format", "map", "default"]);
    expect(convertersFor(str(), int())).toEqual(["parse", "map", "default"]);
    expect(convertersFor(str(), list())).toEqual(["wrap", "default"]);
    expect(convertersFor(list(), str())).toEqual(["format", "first", "default"]);
    expect(convertersFor(str({ enum: ["a", "b"] }), str({ enum: ["a"] }))).toEqual(["map", "default"]);
    expect(convertersFor(int({ max: 50 }), int({ max: 20 }))).toEqual(["clamp", "default"]);
    expect(convertersFor(str({ maxLength: 9 }), str({ maxLength: 3 }))).toEqual(["truncate", "default"]);
    expect(convertersFor(int(undefined, { nullable: true }), int())).toEqual(["default"]);
  });

  it("is empty for a safe or widening change", () => {
    expect(convertersFor(int(), int(undefined, { default: 3 }))).toEqual([]);
    expect(convertersFor(int(), { ...int(), type: "double" })).toEqual([]);
  });
});
