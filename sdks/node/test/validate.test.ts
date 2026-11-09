import { describe, expect, it } from "vitest";
// The server's validator, for the parity test. Test code only.
import type { PreferenceDefinition } from "../../../server/src/domain/types.js";
import { validateValue as serverValidateValue } from "../../../server/src/domain/validate.js";
import type { ShippedPreference } from "../src/types.js";
import { checkValue } from "../src/validate.js";

// The cases have no functions. The server's option values are wider than the SDK's until the SDK takes them.
type Def = Omit<PreferenceDefinition, "functions">;
const person: Def["element"] = { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } };

/** [name, definition, value, does it fit]. The server's validator must give the same answer for every row. */
const cases: [string, Def, unknown, boolean][] = [
  ["int: a whole number", { type: "int", default: 1 }, 5, true],
  ["int: 2.5", { type: "int", default: 1 }, 2.5, false],
  ["int: a string", { type: "int", default: 1 }, "5", false],
  ["int: a boolean", { type: "int", default: 1 }, true, false],
  ["int: past the safe range", { type: "int", default: 1 }, 1e20, false],
  ["int: null when not nullable", { type: "int", default: 1 }, null, false],
  ["int: null when nullable", { type: "int", nullable: true, default: null }, null, true],
  ["int: below min", { type: "int", default: 8, constraints: { min: 8, max: 40 } }, 7, false],
  ["int: at min", { type: "int", default: 8, constraints: { min: 8, max: 40 } }, 8, true],
  ["int: at max", { type: "int", default: 8, constraints: { min: 8, max: 40 } }, 40, true],
  ["int: above max", { type: "int", default: 8, constraints: { min: 8, max: 40 } }, 41, false],
  ["int: enum member", { type: "int", default: 1, constraints: { enum: [1, 2, 3] } }, 2, true],
  ["int: not in enum", { type: "int", default: 1, constraints: { enum: [1, 2, 3] } }, 4, false],
  ["double: a fraction", { type: "double", default: 1 }, 2.5, true],
  ["double: a whole number", { type: "double", default: 1 }, 3, true],
  ["double: a string", { type: "double", default: 1 }, "2.5", false],
  ["double: NaN", { type: "double", default: 1 }, Number.NaN, false],
  ["double: Infinity", { type: "double", default: 1 }, Number.POSITIVE_INFINITY, false],
  ["double: above max", { type: "double", default: 0, constraints: { max: 1.5 } }, 1.6, false],
  ["double: enum member", { type: "double", default: 0.5, constraints: { enum: [0.5, 1] } }, 0.5, true],
  ["bool: true", { type: "bool", default: true }, false, true],
  ["bool: 0", { type: "bool", default: true }, 0, false],
  ["bool: 1", { type: "bool", default: true }, 1, false],
  ["bool: a string", { type: "bool", default: true }, "true", false],
  ["string: a string", { type: "string", default: "" }, "a", true],
  ["string: a number", { type: "string", default: "" }, 1, false],
  ["string: null when not nullable", { type: "string", default: "" }, null, false],
  ["string: enum member", { type: "string", default: "light", constraints: { enum: ["light", "dark"] } }, "dark", true],
  ["string: a new enum member", { type: "string", default: "light", constraints: { enum: ["light", "dark"] } }, "system", false],
  ["string: at maxLength", { type: "string", default: "", constraints: { maxLength: 3 } }, "abc", true],
  ["string: over maxLength", { type: "string", default: "", constraints: { maxLength: 3 } }, "abcd", false],
  ["string: maxLength counts code points", { type: "string", default: "", constraints: { maxLength: 1 } }, "\u{1F600}", true],
  ["string: two code points over maxLength 1", { type: "string", default: "", constraints: { maxLength: 1 } }, "\u{1F600}\u{1F600}", false],
  ["string: pattern match", { type: "string", default: "", constraints: { pattern: "^[0-2][0-9]:[0-5][0-9]$" } }, "08:30", true],
  ["string: pattern mismatch", { type: "string", default: "", constraints: { pattern: "^[0-2][0-9]:[0-5][0-9]$" } }, "8:30", false],
  ["string: a pattern is not anchored", { type: "string", default: "", constraints: { pattern: "b" } }, "abc", true],
  ["string: pattern without maxLength caps the input", { type: "string", default: "", constraints: { pattern: "^a+$" } }, "a".repeat(1025), false],
  ["string: pattern at the cap", { type: "string", default: "", constraints: { pattern: "^a+$" } }, "a".repeat(1024), true],
  ["string: maxLength raises the pattern cap", { type: "string", default: "", constraints: { pattern: "^a+$", maxLength: 2000 } }, "a".repeat(1025), true],
  ["string: over the size cap", { type: "string", default: "" }, "a".repeat(65 * 1024), false],
  ["list: empty", { type: "list", element: { type: "string" }, default: [] }, [], true],
  ["list: a string", { type: "list", element: { type: "string" }, default: [] }, "a", false],
  ["list: a wrong item", { type: "list", element: { type: "string" }, default: [] }, ["a", 1], false],
  ["list: null item", { type: "list", element: { type: "string" }, default: [] }, ["a", null], false],
  ["list: null when not nullable", { type: "list", element: { type: "string" }, default: [] }, null, false],
  ["list: null when nullable", { type: "list", element: { type: "string" }, nullable: true, default: null }, null, true],
  ["list: at maxItems", { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 2 } }, ["a", "b"], true],
  ["list: over maxItems", { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 2 } }, ["a", "b", "c"], false],
  ["list: item enum", { type: "list", element: { type: "string" }, default: [], constraints: { enum: ["a", "b"] } }, ["a", "c"], false],
  ["list: item range", { type: "list", element: { type: "int" }, default: [], constraints: { min: 1 } }, [1, 0], false],
  ["list of objects: a valid item", { type: "list", element: person, default: [] }, [{ name: "a" }, { name: "b", age: 3 }], true],
  ["list of objects: a missing required field", { type: "list", element: person, default: [] }, [{ age: 3 }], false],
  ["list of objects: an unknown field", { type: "list", element: person, default: [] }, [{ name: "a", extra: 1 }], false],
  ["list of objects: a null optional field", { type: "list", element: person, default: [] }, [{ name: "a", age: null }], false],
  ["list of objects: a wrong field type", { type: "list", element: person, default: [] }, [{ name: "a", age: 2.5 }], false],
  ["list of objects: a scalar item", { type: "list", element: person, default: [] }, ["a"], false],
  ["list of objects: an array item", { type: "list", element: person, default: [] }, [[]], false],
  ["map: empty", { type: "map", element: { type: "int" }, default: {} }, {}, true],
  ["map: valid entries", { type: "map", element: { type: "int" }, default: {} }, { a: 1, b: 2 }, true],
  ["map: a wrong entry", { type: "map", element: { type: "int" }, default: {} }, { a: "x" }, false],
  ["map: a list", { type: "map", element: { type: "int" }, default: {} }, [], false],
  ["map: over maxItems", { type: "map", element: { type: "int" }, default: {}, constraints: { maxItems: 1 } }, { a: 1, b: 2 }, false],
  ["map of objects: a valid entry", { type: "map", element: person, default: {} }, { x: { name: "a" } }, true],
  ["map of objects: a bad entry", { type: "map", element: person, default: {} }, { x: { age: 1 } }, false],
];

describe("checkValue", () => {
  it.each(cases)("%s", (_name, def, value, ok) => {
    const pref: ShippedPreference = { key: "k", nullable: def.nullable === true, ...(def as Omit<Def, "nullable">) };
    expect(checkValue(pref, value) === null).toBe(ok);
  });

  it("never repeats the value in its reason", () => {
    const pref: ShippedPreference = { key: "k", type: "string", nullable: false, default: "", constraints: { enum: ["a"] } };
    expect(checkValue(pref, "a-secret-value")).not.toContain("a-secret-value");
  });

  it("names no map key and no unknown field, because they are data of the user and a reason goes to a log", () => {
    const map: ShippedPreference = { key: "k", type: "map", nullable: false, default: {}, element: { type: "int" } };
    expect(checkValue(map, { "alice@example.com": "x" })).not.toContain("alice");
    const list: ShippedPreference = { key: "k", type: "list", nullable: false, default: [], element: person };
    expect(checkValue(list, [{ name: "a", "bob@example.com": 1 }])).not.toContain("bob");
  });

  it("says there is no value for undefined", () => {
    const pref: ShippedPreference = { key: "k", type: "int", nullable: false, default: 1 };
    expect(checkValue(pref, undefined)).not.toBeNull();
  });

  it("passes a function preference and a type it does not know", () => {
    expect(checkValue({ key: "k", type: "function", nullable: false, default: null }, 42)).toBeNull();
    expect(checkValue({ key: "k", type: "color", nullable: false, default: "" }, { any: "thing" })).toBeNull();
  });

  it("passes a list whose element it cannot read, but still needs a list", () => {
    const pref: ShippedPreference = { key: "k", type: "list", nullable: false, default: [], element: { type: "quaternion" } };
    expect(checkValue(pref, [1, "a"])).toBeNull();
    expect(checkValue(pref, "a")).not.toBeNull();
  });

  it("skips a pattern that does not compile", () => {
    const pref: ShippedPreference = { key: "k", type: "string", nullable: false, default: "", constraints: { pattern: "(" } };
    expect(checkValue(pref, "anything")).toBeNull();
  });
});

describe("parity with the server's validator", () => {
  it.each(cases)("%s", (_name, def, value) => {
    const pref: ShippedPreference = { key: "k", nullable: def.nullable === true, ...(def as Omit<Def, "nullable">) };
    const server = serverValidateValue(def, value, "k");
    const sdk = checkValue(pref, value);
    expect(sdk === null, `server said ${server?.code ?? "ok"}, SDK said ${sdk ?? "ok"}`).toBe(server === null);
  });
});
