import { describe, expect, it } from "vitest";
import { classifyChange, convertersFor, convertValue, parseConverter, validateValue, type Converter, type JsonValue, type PreferenceDefinition, type ScalarType } from "../src/domain/index.js";

type Real = "int" | "double" | "string" | "bool" | "list" | "map";
const TYPES: Real[] = ["int", "double", "string", "bool", "list", "map"];
const VALUE: Record<ScalarType, JsonValue> = { int: 42, double: 2.5, string: "a", bool: true };
/** What a string holds when it parses to the other type. */
const PARSED: Record<ScalarType, string> = { int: "42", double: "2.5", string: "a", bool: "true" };
const isScalar = (t: Real): t is ScalarType => t !== "list" && t !== "map";

/** A definition of `type`. A list or map holds the scalar on the other side of the change, so wrap and first can fit. */
function def(type: Real, other: Real): PreferenceDefinition {
  const element = { type: isScalar(other) ? other : "string" } as const;
  if (type === "list") return { type, element, nullable: false, default: [] };
  if (type === "map") return { type, element, nullable: false, default: {} };
  return { type, nullable: false, default: VALUE[type] };
}

/** A stored value of `from` that a converter can carry to `to`. */
function sample(from: Real, to: Real): JsonValue {
  const item = isScalar(to) ? VALUE[to] : "a";
  if (from === "list") return [item];
  if (from === "map") return { k: item };
  return from === "string" && isScalar(to) ? PARSED[to] : VALUE[from];
}

const text = (v: JsonValue) => (typeof v === "string" ? v : JSON.stringify(v));

describe("every pair of types: each converter that convertersFor names makes a value that fits", () => {
  for (const from of TYPES) {
    for (const to of TYPES) {
      if (from === to) continue;
      const oldDef = def(from, to);
      const newDef = def(to, from);
      if (classifyChange(oldDef, newDef).class !== "migrating") continue;
      it(`${from} to ${to}: ${convertersFor(oldDef, newDef).join(", ")}`, () => {
        const old = sample(from, to);
        expect(validateValue(oldDef, old)).toBeNull();
        for (const kind of convertersFor(oldDef, newDef)) {
          const raw = kind === "map" ? { kind, table: { [text(old)]: sample(to, to) } } : { kind };
          const c = parseConverter(raw, oldDef, newDef, "k");
          const out = convertValue(c, JSON.stringify(old), newDef);
          if (kind === "default") {
            // Identity: a value of the old type does not fit, so it goes to onFail (default: the reader gets the new default).
            expect(out).toEqual({ outcome: "defaulted" });
          } else {
            expect(out.outcome, kind).toBe("converted");
            expect(validateValue(newDef, out.value), kind).toBeNull();
          }
        }
      });
    }
  }
});

const STR: PreferenceDefinition = { type: "string", nullable: false, default: "light" };
const INT: PreferenceDefinition = { type: "int", nullable: false, default: 14 };
const run = (c: Converter, value: unknown, to: PreferenceDefinition) => convertValue(c, JSON.stringify(value), to);

describe("convertValue", () => {
  it("parses a string, and sends a string that does not parse to onFail", () => {
    expect(run({ kind: "parse" }, " 12 ", INT)).toEqual({ outcome: "converted", value: 12 });
    expect(run({ kind: "parse" }, "12.5", INT)).toEqual({ outcome: "defaulted" });
    expect(run({ kind: "parse", onFail: "abort" }, "twelve", INT)).toEqual({ outcome: "failed" });
    expect(run({ kind: "parse", onFail: "drop" }, "0x10", INT)).toEqual({ outcome: "dropped" });
    expect(run({ kind: "parse" }, "1e3", { type: "double", default: 0 })).toEqual({ outcome: "converted", value: 1000 });
    expect(run({ kind: "parse" }, "TRUE", { type: "bool", default: false })).toEqual({ outcome: "converted", value: true });
    expect(run({ kind: "parse" }, "yes", { type: "bool", default: false })).toEqual({ outcome: "defaulted" });
  });

  it("formats, wraps and takes the first item", () => {
    expect(run({ kind: "format" }, [1, 2], STR)).toEqual({ outcome: "converted", value: "[1,2]" });
    expect(run({ kind: "wrap" }, "a", { type: "list", element: { type: "string" }, default: [] })).toEqual({ outcome: "converted", value: ["a"] });
    expect(run({ kind: "first", onFail: "drop" }, [], STR)).toEqual({ outcome: "dropped" });
  });

  it("maps old values to new ones, item by item in a list, and keeps an unmapped value that fits", () => {
    const enumOf = (...members: string[]): PreferenceDefinition => ({ ...STR, constraints: { enum: members } });
    const rename: Converter = { kind: "map", table: { sepia: "light" } };
    expect(run(rename, "sepia", enumOf("light", "dark"))).toEqual({ outcome: "converted", value: "light" });
    expect(run(rename, "dark", enumOf("light", "dark"))).toEqual({ outcome: "unchanged", value: "dark" });
    const tags: PreferenceDefinition = { type: "list", element: { type: "string" }, default: [], constraints: { enum: ["light", "dark"] } };
    expect(run(rename, ["sepia", "dark"], tags)).toEqual({ outcome: "converted", value: ["light", "dark"] });
    expect(run({ kind: "map", table: { "50": "fifty" } }, 50, STR)).toEqual({ outcome: "converted", value: "fifty" });
  });

  it("clamps to the new range and truncates to the new lengths, in code points", () => {
    expect(run({ kind: "clamp" }, 60, { ...INT, constraints: { min: 8, max: 40 } })).toEqual({ outcome: "converted", value: 40 });
    const sizes: PreferenceDefinition = { type: "list", element: { type: "int" }, default: [], constraints: { min: 1, max: 9 } };
    expect(run({ kind: "clamp" }, [0, 5, 20], sizes)).toEqual({ outcome: "converted", value: [1, 5, 9] });
    expect(run({ kind: "truncate" }, "héllo", { ...STR, default: "a", constraints: { maxLength: 3 } })).toEqual({ outcome: "converted", value: "hél" });
    const list: PreferenceDefinition = { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 2, maxLength: 2 } };
    expect(run({ kind: "truncate" }, ["abc", "d", "e"], list)).toEqual({ outcome: "converted", value: ["ab", "d"] });
  });

  it("default keeps what fits, and onFail drop removes only the failing items of a list", () => {
    expect(run({ kind: "default" }, 12, INT)).toEqual({ outcome: "unchanged", value: 12 });
    expect(run({ kind: "default" }, null, INT)).toEqual({ outcome: "defaulted" });
    const narrowed: PreferenceDefinition = { type: "list", element: { type: "string" }, default: [], constraints: { enum: ["a", "c"] } };
    expect(run({ kind: "default", onFail: "drop" }, ["a", "b", "c"], narrowed)).toEqual({ outcome: "dropped", value: ["a", "c"] });
    expect(run({ kind: "default", onFail: "default" }, ["a", "b", "c"], narrowed)).toEqual({ outcome: "defaulted" });
    expect(convertValue({ kind: "default" }, "{not json", INT)).toEqual({ outcome: "defaulted" });
  });
});

describe("parseConverter", () => {
  const toStr: PreferenceDefinition = { type: "string", default: "14" };
  it("fills in onFail, and refuses a converter that is malformed or does not fit the change, naming the kinds that fit", () => {
    expect(parseConverter({ kind: "format" }, INT, toStr, "size")).toEqual({ kind: "format", onFail: "default" });
    const refused = (raw: unknown) => {
      try {
        parseConverter(raw, INT, toStr, "size");
      } catch (err) {
        return err;
      }
      throw new Error("not refused");
    };
    for (const raw of [undefined, "format", { kind: "nope" }, { kind: "parse" }, { kind: "map" }, { kind: "format", table: {} }, { kind: "format", onFail: "skip" }, { kind: "format", extra: 1 }]) {
      expect(refused(raw)).toMatchObject({ code: "invalid_converter", status: 422, key: "size", hint: expect.stringContaining("format, map, default") as unknown });
    }
  });
});
