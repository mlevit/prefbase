import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import {
  checkDefaultResult,
  checkOptionsList,
  createPreference,
  createProject,
  createSegment,
  isOffered,
  OPTION_KEY_MAX,
  PrefbaseError,
  publishPreference,
  resolveSegment,
  setValues,
  validateDefinition,
  type OptionItem,
  type PreferenceDefinition,
} from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";

/**
 * Functions on every type (the upstream design notes, "Functions", "What an option is"). One case per type: the definition
 * checks of both functions, the checks of a result, `isOffered`, and the write rule in a user-scope and a project-scope
 * segment. The domain runs no code, so these tests need no runner: the fallback stands in for a result.
 */
interface Case {
  name: string;
  /** The definition without functions. Its default is on offer in `offer`. */
  def: PreferenceDefinition;
  /** The options, as a fallback writes them. */
  offer: unknown[];
  /** A fallback that does not offer the default. */
  noDefault: unknown[];
  /** One option that does not fit the slot, and the code of its refusal. */
  bad: unknown;
  badCode: string;
  /** A value on offer, a value that fits the definition but is not on offer, and a value that does not fit. */
  onOffer: unknown;
  notOffered: unknown;
  wrongType: unknown;
  /** A stored value that the options do not offer, a write that keeps it, and a write that adds what is not on offer. */
  stored: unknown;
  keep: unknown;
  add?: unknown;
}

const OBJECT = { type: "object", fields: { name: { type: "string", required: true }, n: { type: "int" } } } as const;
const SWITCH = { type: "object", fields: { on: { type: "bool", required: true } } } as const;

const CASES: Case[] = [
  {
    name: "int",
    def: { type: "int", default: 1, constraints: { min: 0, max: 9 } },
    offer: [1, 2, { value: 3, label: "three" }],
    noDefault: [2],
    bad: 10,
    badCode: "out_of_range",
    onOffer: 3,
    notOffered: 4,
    wrongType: "x",
    stored: 5,
    keep: 5,
    add: 6,
  },
  { name: "double", def: { type: "double", default: 0.5 }, offer: [0.5, 1.5], noDefault: [1.5], bad: "x", badCode: "invalid_type", onOffer: 1.5, notOffered: 2.5, wrongType: true, stored: 9.5, keep: 9.5, add: 3.5 },
  {
    name: "string",
    def: { type: "string", default: "a", constraints: { pattern: "^[a-z]+$" } },
    offer: ["a", { value: "b", label: "Bee" }],
    noDefault: ["b"],
    bad: "B",
    badCode: "pattern_mismatch",
    onOffer: "b",
    notOffered: "c",
    wrongType: 1,
    stored: "z",
    keep: "z",
    add: "y",
  },
  // A bool has two values, so with true stored and false on offer, no write can add a value that is not on offer.
  { name: "bool", def: { type: "bool", default: false }, offer: [false], noDefault: [true], bad: "yes", badCode: "invalid_type", onOffer: false, notOffered: true, wrongType: 0, stored: true, keep: true },
  {
    name: "list of int",
    def: { type: "list", element: { type: "int" }, default: [1], constraints: { max: 9 } },
    offer: [1, 2],
    noDefault: [2],
    bad: 10,
    badCode: "out_of_range",
    onOffer: [2, 1],
    notOffered: [1, 3],
    wrongType: [1, "x"],
    stored: [7, 1],
    keep: [7, 1, 2],
    add: [7, 8],
  },
  {
    name: "list of double",
    def: { type: "list", element: { type: "double" }, default: [0.5] },
    offer: [0.5, 1.5],
    noDefault: [1.5],
    bad: "x",
    badCode: "invalid_type",
    onOffer: [1.5],
    notOffered: [2.5],
    wrongType: ["x"],
    stored: [9.5],
    keep: [9.5, 0.5],
    add: [9.5, 3.5],
  },
  {
    name: "list of string",
    def: { type: "list", element: { type: "string" }, default: ["a"], constraints: { maxLength: 3 } },
    offer: ["a", "b"],
    noDefault: ["b"],
    bad: "long",
    badCode: "too_long",
    onOffer: ["b", "a"],
    notOffered: ["c"],
    wrongType: [1],
    stored: ["z", "a"],
    keep: ["z", "a", "b"],
    add: ["z", "y"],
  },
  {
    name: "list of bool",
    def: { type: "list", element: { type: "bool" }, default: [true] },
    offer: [true],
    noDefault: [false],
    bad: "x",
    badCode: "invalid_type",
    onOffer: [true, true],
    notOffered: [false],
    wrongType: [0],
    stored: [false],
    keep: [false, true],
  },
  {
    name: "list of objects",
    def: { type: "list", element: OBJECT, default: [{ name: "a" }] },
    offer: [{ value: { name: "a" }, label: "A" }, { value: { name: "b", n: 1 } }],
    noDefault: [{ value: { name: "b", n: 1 } }],
    bad: { value: { n: 1 } },
    badCode: "missing_field",
    // The fields in another order: the same item by canonical JSON.
    onOffer: [{ n: 1, name: "b" }],
    notOffered: [{ name: "b" }],
    wrongType: [{ name: 1 }],
    stored: [{ name: "z" }],
    keep: [{ name: "z" }, { name: "a" }],
    add: [{ name: "z" }, { name: "y" }],
  },
  {
    name: "map of string",
    // The enum constrains the values. The options constrain the keys.
    def: { type: "map", element: { type: "string" }, default: { a: "x" }, constraints: { enum: ["x", "y"] } },
    offer: ["a", { value: "b", label: "Bee" }],
    noDefault: ["b"],
    bad: "",
    badCode: "invalid_type",
    onOffer: { b: "y", a: "x" },
    notOffered: { c: "x" },
    wrongType: { a: "q" },
    stored: { z: "x", a: "y" },
    // A key that the stored map holds passes with a new value.
    keep: { z: "y" },
    add: { z: "x", c: "x" },
  },
  {
    name: "map of objects",
    def: { type: "map", element: SWITCH, default: { x: { on: true } } },
    offer: ["x", "w"],
    noDefault: ["w"],
    bad: 1,
    badCode: "invalid_type",
    onOffer: { x: { on: false }, w: { on: true } },
    notOffered: { y: { on: true } },
    wrongType: { x: {} },
    stored: { z: { on: false } },
    keep: { z: { on: true }, x: { on: false } },
    add: { q: { on: true } },
  },
];

const SOURCE = "async function run(ctx) { return null }";
const withOptions = (c: Case, fallback: unknown[]): PreferenceDefinition => ({ ...c.def, functions: { options: { source: SOURCE, fallback: fallback as OptionItem[] } } });
const items = (c: Case): OptionItem[] => {
  const checked = checkOptionsList(c.def, c.offer, "k");
  if (checked instanceof PrefbaseError) throw checked;
  return checked;
};
const values = (c: Case) => items(c).map((i) => i.value);
const codeOf = (err: PrefbaseError | OptionItem[] | null) => (err instanceof PrefbaseError ? err.code : err === null ? null : "ok");

describe("functions on every type: the definition and result checks", () => {
  it.each(CASES)("$name: takes a default function and an options function whose fallback offers the default", (c) => {
    expect(validateDefinition({ ...c.def, functions: { default: { source: SOURCE } } }, "k")).toBeNull();
    expect(validateDefinition(withOptions(c, c.offer), "k")).toBeNull();
    expect(validateDefinition({ ...withOptions(c, c.offer), functions: { options: { source: SOURCE, fallback: c.offer as OptionItem[] }, default: { source: SOURCE } } }, "k")).toBeNull();
    expect(codeOf(validateDefinition(withOptions(c, c.noDefault), "k"))).toBe("invalid_default");
    const refused = validateDefinition(withOptions(c, [...c.offer, c.bad]), "k");
    expect([codeOf(refused), refused?.message]).toEqual(["invalid_definition", expect.stringContaining(`functions.options.fallback: option ${c.offer.length}`)]);
  });

  it.each(CASES)("$name: checks an options result against the slot, and a default result against the definition and the options", (c) => {
    expect(values(c)).toEqual(c.offer.map((o) => (typeof o === "object" && o !== null && "value" in o ? o.value : o)));
    expect(codeOf(checkOptionsList(c.def, [c.bad], "k"))).toBe(c.badCode);
    expect(codeOf(checkOptionsList(c.def, "not a list", "k"))).toBe("invalid_type");
    expect(codeOf(checkOptionsList(c.def, [c.offer[0], c.offer[0]], "k"))).toBe("invalid_type");
    expect(codeOf(checkOptionsList(c.def, [null], "k"))).toBe("invalid_type");

    expect(checkDefaultResult(c.def, c.onOffer, values(c), "k")).toBeNull();
    expect(codeOf(checkDefaultResult(c.def, c.notOffered, values(c), "k"))).toBe("not_offered");
    expect(codeOf(checkDefaultResult(c.def, c.wrongType, values(c), "k"))).not.toBe("not_offered");
    expect(checkDefaultResult(c.def, c.wrongType, values(c), "k")).not.toBeNull();
    // Without options, any value that fits is a good default.
    expect(checkDefaultResult(c.def, c.notOffered, null, "k")).toBeNull();

    expect(isOffered(c.def, c.onOffer, values(c))).toBe(true);
    expect(isOffered(c.def, c.def.default, values(c))).toBe(true);
    expect(isOffered(c.def, c.notOffered, values(c))).toBe(false);
    expect(isOffered(c.def, c.stored, values(c))).toBe(false);
  });

  it("refuses enum next to options on a scalar and a list of scalars, and keeps it on a map", () => {
    const fn = { options: { source: SOURCE, fallback: ["a"] } };
    expect(codeOf(validateDefinition({ type: "string", default: "a", constraints: { enum: ["a"] }, functions: fn }))).toBe("invalid_definition");
    expect(codeOf(validateDefinition({ type: "list", element: { type: "string" }, default: [], constraints: { enum: ["a"] }, functions: fn }))).toBe("invalid_definition");
    expect(validateDefinition({ type: "map", element: { type: "string" }, default: {}, constraints: { enum: ["a"] }, functions: fn })).toBeNull();
  });

  it("writes an object option as { value, label }, compares objects by canonical JSON, and checks map keys", () => {
    const list: PreferenceDefinition = { type: "list", element: OBJECT, default: [] };
    // A bare object is not an option: an object in a list of options is always { value, label }.
    const bare = checkOptionsList(list, [{ name: "a" }], "k");
    expect([codeOf(bare), (bare as PrefbaseError).hint]).toEqual(["invalid_type", expect.stringContaining("{ value: <the object>, label }")]);
    expect(codeOf(checkOptionsList(list, [{ value: { name: "a", n: 1 } }, { value: { n: 1, name: "a" } }], "k"))).toBe("invalid_type");
    expect(codeOf(checkOptionsList(list, [{ value: { name: "a", extra: 1 } }], "k"))).toBe("unknown_field");

    const map: PreferenceDefinition = { type: "map", element: { type: "int" }, default: {} };
    expect(codeOf(checkOptionsList(map, ["k".repeat(OPTION_KEY_MAX)], "k"))).toBe("ok");
    expect(codeOf(checkOptionsList(map, ["k".repeat(OPTION_KEY_MAX + 1)], "k"))).toBe("invalid_type");
    expect(codeOf(checkOptionsList(map, [1], "k"))).toBe("invalid_type");
    expect((checkOptionsList(map, "x", "k") as PrefbaseError).expected).toBe("a list of map keys");
    // A nullable map: null is on offer, as for every type.
    expect(isOffered({ ...map, nullable: true }, null, [])).toBe(true);
  });

  it("refuses an empty list of options for a bool, and keeps the messages of a scalar", () => {
    const flag: PreferenceDefinition = { type: "bool", nullable: true, default: null };
    expect(codeOf(checkOptionsList(flag, [], "k"))).toBe("invalid_type");
    expect(codeOf(checkOptionsList(flag, [true], "k"))).toBe("ok");
    // A list of bools, like every list, may offer nothing.
    expect(codeOf(checkOptionsList({ type: "list", element: { type: "bool" }, default: [] }, [], "k"))).toBe("ok");
    // The scalar messages are as before this change.
    const notList = checkOptionsList({ type: "string", default: "a" }, "x", "k") as PrefbaseError;
    expect([notList.message, notList.hint, notList.expected]).toEqual(["the options are not a list", "return a list of string values, or of { value, label }", "a list of string"]);
    expect((checkOptionsList({ type: "string", default: "a" }, [1], "k") as PrefbaseError).message).toBe("option 0: k: the value is not a string");
  });
});

const ctx = { actor: "admin:test", now: () => 1_762_400_000_000, interactive: true };

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} functions on every type: the write rule`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
      await createProject(db(), { key: "demo", name: "Demo" }, ctx);
      await createSegment(db(), { project: "demo", key: "u", scope: "user" }, ctx);
      await createSegment(db(), { project: "demo", key: "s", scope: "project" }, ctx);
      for (const [i, c] of CASES.entries()) {
        for (const segment of ["u", "s"]) {
          await createPreference(db(), { project: "demo", segment, key: `p${i}`, definition: withOptions(c, c.offer) }, ctx);
          await publishPreference(db(), { project: "demo", segment, key: `p${i}` }, ctx);
        }
      }
    });

    for (const [segment, userId] of [
      ["u", "alice"],
      ["s", undefined],
    ] as const) {
      it(`${segment === "u" ? "a user-scope" : "a project-scope"} segment: a write must offer only what it adds, and a stored value that is no longer offered stays served`, async () => {
        const at = { project: "demo", segment, ...(userId !== undefined ? { userId } : {}), now: ctx.now };
        const write = (key: string, value: unknown) => setValues(db(), { ...at, set: { [key]: value } });
        const refusal = async (key: string, value: unknown) => {
          try {
            await write(key, value);
            return "ok";
          } catch (err) {
            return err instanceof PrefbaseError ? err.code : String(err);
          }
        };
        // The options do not offer the stored value: it is written past the options, as if they had changed.
        const store = async (key: string, value: unknown) => db().run("UPDATE value SET value_json = ? WHERE preference_id = (SELECT p.id FROM preference p JOIN segment s ON s.id = p.segment_id WHERE s.key = ? AND p.key = ?)", [JSON.stringify(value), segment, key]);
        for (const [i, c] of CASES.entries()) {
          const key = `p${i}`;
          expect([c.name, await refusal(key, c.onOffer)]).toEqual([c.name, "ok"]);
          // The type and the constraints come first.
          const typeCode = await refusal(key, c.wrongType);
          expect([c.name, typeCode === "ok" || typeCode === "not_offered"]).toEqual([c.name, false]);
          await store(key, c.stored);
          const read = await resolveSegment(db(), { ...at, register: false });
          expect([c.name, read.values[key], read.sources[key], read.meta[key]]).toEqual([c.name, c.stored, segment === "u" ? "user" : "project", { not_offered: true }]);
          expect([c.name, await refusal(key, c.keep)]).toEqual([c.name, "ok"]);
          if (c.add !== undefined) {
            await store(key, c.stored);
            expect([c.name, await refusal(key, c.add)]).toEqual([c.name, "not_offered"]);
          }
          // With nothing stored, the write adds the whole value.
          await setValues(db(), { ...at, unset: [key] });
          expect([c.name, await refusal(key, c.notOffered)]).toEqual([c.name, "not_offered"]);
          expect([c.name, await refusal(key, c.stored)]).toEqual([c.name, "not_offered"]);
        }
      });
    }
  });
}
