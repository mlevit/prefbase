import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api.js";
import type { PreferenceDefinition } from "../src/api.js";
import {
  buildDefinition,
  diffDefinitions,
  emptyForm,
  endOfDay,
  entriesValue,
  entryRows,
  errorLines,
  fieldOfError,
  formFromDefinition,
  holdsFunction,
  optionKind,
  optionRows,
  parseValueText,
  patchOf,
  retype,
  ruleTarget,
  sameOptions,
  switchDefaultMode,
  switchOptionsMode,
  trimSource,
  valueText,
  type PreferenceForm,
} from "../src/definition.js";
import { optionPreview } from "../src/format.js";
import { s } from "../src/strings.js";
// The server's own table, so the UI and the server trim the same way.
import trimCases from "../../server/test/fixtures/trim-source.json?raw";

const form = (patch: Partial<PreferenceForm>): PreferenceForm => ({ ...emptyForm("display"), key: "k", ...patch });

describe("trimSource", () => {
  it.each(JSON.parse(trimCases) as { name: string; input: string; expected: string }[])("$name", ({ input, expected }) => {
    expect(trimSource(input)).toBe(expected);
  });
});

describe("formFromDefinition", () => {
  // Each definition goes into the Edit form and comes out unchanged, so an untouched form makes an empty patch.
  const cases: PreferenceDefinition[] = [
    { type: "int", default: 16, constraints: { min: 8, max: 40, enum: [8, 16, 24] }, description: "Size." },
    { type: "double", default: 1.5, constraints: { min: 0.5 } },
    { type: "string", default: "dark", constraints: { enum: ["light", "dark"], pattern: "^[a-z]+$", maxLength: 10 } },
    { type: "string", nullable: true, default: null, constraints: { maxLength: 64 } },
    { type: "bool", default: true },
    { type: "list", element: { type: "string" }, default: ["a"], constraints: { maxItems: 5 } },
    { type: "map", element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } }, default: {} },
    { type: "list", element: { type: "int" }, nullable: true, default: null },
    // Functions in the server's own shape: ttlSeconds filled in, each fallback item as { value, label? }.
    {
      type: "list",
      element: { type: "int" },
      default: [28],
      functions: {
        options: { source: "async function run(ctx) {\n  return [];\n}", ttlSeconds: 3600, fallback: [{ value: 28, label: "Action" }, { value: 35 }] },
        default: { source: "async function run(ctx) { return [28]; }", ttlSeconds: 60 },
      },
    },
    { type: "bool", default: false, functions: { default: { source: "async function run() { return true; }", ttlSeconds: 3600 } } },
    // Options on every type: a bool's values, map keys beside an enum of values, and whole objects.
    { type: "bool", default: true, functions: { options: { source: "x", ttlSeconds: 3600, fallback: [{ value: true, label: "Yes" }] } } },
    { type: "map", element: { type: "string" }, default: { news: "a" }, constraints: { enum: ["a", "b"] }, functions: { options: { source: "x", ttlSeconds: 60, fallback: [{ value: "news", label: "News" }, { value: "sport" }] } } },
    {
      type: "list",
      element: { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } },
      default: [{ name: "Ann", age: 4 }],
      functions: { options: { source: "x", ttlSeconds: 3600, fallback: [{ value: { name: "Ann", age: 4 }, label: "Ann" }, { value: { name: "Bo" } }] }, default: { source: "y", ttlSeconds: 60 } },
    },
    { type: "list", element: { type: "bool" }, default: [], functions: { options: { source: "x", ttlSeconds: 3600, fallback: [{ value: true }, { value: false, label: "No" }] } } },
  ];
  it.each(cases)("round-trips %j", (def) => {
    const { definition, errors } = buildDefinition(formFromDefinition(def, "display", "k"));
    expect(errors).toEqual({});
    expect(definition).toEqual(def);
    expect(patchOf(def, definition as PreferenceDefinition)).toEqual({});
  });
});

describe("patchOf", () => {
  const current: PreferenceDefinition = { type: "int", default: 1, nullable: true, constraints: { enum: [1, 2] }, description: "Old" };

  it("sends only the changed fields", () => {
    expect(patchOf(current, { ...current, default: 2 })).toEqual({ default: 2 });
    expect(patchOf(current, { ...current, type: "double" })).toEqual({ type: "double" });
  });

  it("sends null to remove the rules or the description, and false to turn nullable off", () => {
    expect(patchOf(current, { type: "int", default: 1 })).toEqual({ nullable: false, constraints: null, description: null });
  });

  it("compares objects by value, not by key order", () => {
    expect(patchOf({ type: "int", default: 1, constraints: { min: 1, max: 2 } }, { type: "int", default: 1, constraints: { max: 2, min: 1 } })).toEqual({});
  });

  it("sends both functions when one changes, and null to remove them", () => {
    const fn: PreferenceDefinition = { type: "string", default: "a", functions: { options: { source: "x", ttlSeconds: 3600, fallback: [{ value: "a" }] }, default: { source: "y", ttlSeconds: 60 } } };
    const changed = { ...fn, functions: { ...fn.functions, default: { source: "z", ttlSeconds: 60 } } };
    expect(patchOf(fn, changed)).toEqual({ functions: changed.functions });
    expect(patchOf(fn, { type: "string", default: "a" })).toEqual({ functions: null });
  });

  it("sees no change in blank lines at the ends of function source, on either side", () => {
    const stored: PreferenceDefinition = { type: "bool", default: true, functions: { default: { source: "\n\nasync function run() {\n  return true;\n}\n\n", ttlSeconds: 60 } } };
    const typed = buildDefinition({ ...formFromDefinition(stored, "display", "k"), defaultSource: "  \nasync function run() {\n  return true;\n}\n  \n" }).definition as PreferenceDefinition;
    expect(typed.functions?.default?.source).toBe("async function run() {\n  return true;\n}");
    expect(patchOf(stored, typed)).toEqual({});
    expect(diffDefinitions(stored, typed)).toEqual([]);
    // A change between the ends is a change, and the diff shows both sides as stored.
    const changed: PreferenceDefinition = { ...typed, functions: { default: { source: "async function run() {\n  return false;\n}", ttlSeconds: 60 } } };
    expect(patchOf(stored, changed)).toEqual({ functions: changed.functions });
    expect(diffDefinitions(stored, changed)).toEqual([{ field: "functions.default", before: stored.functions?.default, after: changed.functions?.default }]);
  });
});

describe("functions in the form", () => {
  const withOptions = (patch: Partial<PreferenceForm>) =>
    form({ type: "int", defaultText: "1", optionsOn: true, optionsSource: "async function run() { return [1]; }", fallback: [{ id: 1, value: "1", label: "One" }], ...patch });

  it("drops the allowed values while an options function is on, and skips empty fallback rows", () => {
    const built = buildDefinition(withOptions({ enumText: "1\n2", fallback: [{ id: 1, value: "1", label: "One" }, { id: 2, value: "", label: "" }, { id: 3, value: "2", label: " " }] }));
    expect(built.errors).toEqual({});
    expect(built.definition).toEqual({ type: "int", default: 1, functions: { options: { source: "async function run() { return [1]; }", fallback: [{ value: 1, label: "One" }, { value: 2 }] } } });
  });

  it("names a fallback value or a TTL that does not parse", () => {
    expect(buildDefinition(withOptions({ fallback: [{ id: 1, value: "x", label: "" }] })).errors).toEqual({ fallback: "Enter a whole number." });
    expect(buildDefinition(withOptions({ fallback: [{ id: 1, value: "", label: "Only a label" }] })).errors).toEqual({ fallback: "Give each option a value, or remove its row." });
    expect(buildDefinition(withOptions({ optionsTtl: "1.5" })).errors).toEqual({ optionsTtl: "Enter a whole number." });
    expect(buildDefinition(withOptions({ defaultFnOn: true, defaultSource: "x", defaultTtl: "soon" })).errors).toEqual({ defaultTtl: "Enter a whole number." });
  });

  it("builds both functions on every type, each fallback row in the type of its option", () => {
    const fn = (patch: Partial<PreferenceForm>) => buildDefinition(form({ optionsOn: true, optionsSource: "x", defaultFnOn: true, defaultSource: "y", ...patch }));
    expect(optionKind({ type: "list", element: "double" })).toBe("text");
    // A bool: the rows of its toggles.
    expect(fn({ type: "bool", defaultBool: true, fallback: [{ id: 1, value: "true", label: "Yes" }] }).definition?.functions).toEqual({
      options: { source: "x", fallback: [{ value: true, label: "Yes" }] },
      default: { source: "y" },
    });
    // A map: each row is a key, and the map keeps its enum, which constrains the values.
    const map = fn({ type: "map", element: "int", enumText: "1\n2", defaultText: "{}", fallback: [{ id: 1, value: "news", label: "" }, { id: 2, value: " ", label: "Blank" }] });
    expect(map.errors).toEqual({ fallback: "Give each option a value, or remove its row." });
    const keys = fn({ type: "map", element: "int", enumText: "1\n2", defaultText: "{}", fallback: [{ id: 1, value: "news", label: "News" }] });
    expect(keys.definition).toEqual({ type: "map", element: { type: "int" }, default: {}, constraints: { enum: [1, 2] }, functions: { options: { source: "x", fallback: [{ value: "news", label: "News" }] }, default: { source: "y" } } });
    // A list of objects: each row is a JSON object.
    const objects = { type: "list" as const, element: "object" as const, fields: [{ id: 1, name: "name", type: "string" as const, required: true }], defaultText: "[]" };
    expect(fn({ ...objects, fallback: [{ id: 1, value: '{"name": "Ann"}', label: "Ann" }] }).definition?.functions?.options?.fallback).toEqual([{ value: { name: "Ann" }, label: "Ann" }]);
    expect(fn({ ...objects, fallback: [{ id: 1, value: '["Ann"]', label: "" }] }).errors).toEqual({ fallback: 'Enter a JSON object, such as {"name": "Ann"}.' });
    expect(fn({ ...objects, fallback: [{ id: 1, value: "{name", label: "" }] }).errors).toEqual({ fallback: 'Enter a JSON object, such as {"name": "Ann"}.' });
  });

  it("asks for a fallback on every type, and a bool with both toggles off has none", () => {
    expect(buildDefinition(form({ type: "bool", optionsOn: true, optionsSource: "x", fallback: [] }), "edit").errors).toEqual({ fallback: "Run Test first: a passing test fills in this list. Or add the options by hand." });
    expect(buildDefinition(form({ type: "map", element: "string", defaultText: "{}", optionsOn: true, optionsSource: "x" }), "edit").errors).toEqual({
      fallback: "Run Test first: a passing test fills in this list. Or add the options by hand.",
    });
    expect(buildDefinition(form({ type: "list", element: "object", defaultText: "[]", optionsOn: true, optionsSource: "x" }), "test").definition?.functions).toBeUndefined();
  });

  it("starts a bool's toggles on, moves no map value into its keys, and resets rows that another type cannot read", () => {
    const bool = switchOptionsMode(form({ type: "bool" }), true);
    expect(bool.fallback.map((r) => r.value)).toEqual(["true", "false"]);
    expect(bool.optionsSource).toBe(s.functions.template.options("bool"));
    // A map's enum is its values: switching its keys to a function and back leaves the enum alone.
    const map = switchOptionsMode(form({ type: "map", element: "string", enumText: "a\nb" }), true);
    expect(map.fallback).toEqual([{ id: 1, value: "", label: "" }]);
    expect(map.optionsSource).toBe(s.functions.template.options("key"));
    expect(switchOptionsMode({ ...map, fallback: [{ id: 1, value: "news", label: "" }] }, false).enumText).toBe("a\nb");
    // Text rows stay for a map's keys, and start again for objects or a bool.
    const typed = form({ optionsOn: true, fallback: [{ id: 1, value: "a", label: "" }] });
    expect(retype(typed, { type: "map" }).fallback).toEqual(typed.fallback);
    expect(retype(typed, { type: "list", element: "object" }).fallback).toEqual([{ id: 1, value: "", label: "" }]);
    expect(retype(typed, { type: "bool" }).fallback.map((r) => r.value)).toEqual(["true", "false"]);
  });

  it("writes and compares each option's row: an object by canonical JSON, not by its text", () => {
    const items = [{ value: { name: "Ann", age: 4 }, label: "Ann" }, { value: { name: "Bo" } }];
    const rows = optionRows(items);
    expect(rows.map((r) => r.value)).toEqual(['{"name":"Ann","age":4}', '{"name":"Bo"}']);
    expect(sameOptions("object", rows, items)).toBe(true);
    // The same object typed with its fields in another order, and with spaces, is the same option.
    expect(sameOptions("object", [{ id: 1, value: '{ "age": 4, "name": "Ann" }', label: "Ann" }, { id: 2, value: '{"name":"Bo"}', label: "" }], items)).toBe(true);
    expect(sameOptions("object", [{ id: 1, value: '{"name":"Ann","age":5}', label: "Ann" }, { id: 2, value: '{"name":"Bo"}', label: "" }], items)).toBe(false);
    expect(sameOptions("bool", optionRows([{ value: true }]), [{ value: true }])).toBe(true);
    expect(optionPreview({ age: 4, name: "Ann", note: "x" }, ["name", "age"])).toBe("name: Ann, age: 4, note: x");
  });

  it("turns a map's rows into the map a save sends, and names each row that does not parse", () => {
    const rows = entryRows({ type: "int" }, { a: 1, b: 2 });
    expect(rows).toEqual([
      { id: 1, key: "a", text: "1", bool: false },
      { id: 2, key: "b", text: "2", bool: false },
    ]);
    expect(entriesValue({ type: "int" }, rows)).toEqual({ value: { a: 1, b: 2 } });
    expect(entriesValue({ type: "int" }, [{ id: 7, key: "a", text: "1.5", bool: false }])).toEqual({ errors: { 7: "Enter a whole number." } });
    expect(entriesValue({ type: "bool" }, entryRows({ type: "bool" }, { news: true, sport: false }))).toEqual({ value: { news: true, sport: false } });
    const objects = { type: "object" as const, fields: { n: { type: "int" as const } } };
    expect(entriesValue(objects, entryRows(objects, { a: { n: 1 } }))).toEqual({ value: { a: { n: 1 } } });
    expect(entriesValue(objects, [{ id: 1, key: "a", text: "[1]", bool: false }])).toEqual({ errors: { 1: 'Enter a JSON object, such as {"name": "Ann"}.' } });
  });

  it("starts the fallback from the fixed list, and the fixed list from the fallback", () => {
    const fn = switchOptionsMode(form({ enumText: "calm\nbusy" }), true);
    expect(fn.optionsOn).toBe(true);
    expect(fn.optionsSource).toBe(s.functions.template.options("text"));
    expect(fn.fallback.map((r) => r.value)).toEqual(["calm", "busy"]);
    // The way back loses the labels. A fallback that still holds the same values keeps them on the next switch.
    const labelled = { ...fn, fallback: [{ id: 1, value: "calm", label: "Calm" }, { id: 2, value: "busy", label: "" }] };
    const back = switchOptionsMode(labelled, false);
    expect(back.enumText).toBe("calm\nbusy");
    expect(switchOptionsMode(back, true).fallback).toEqual(labelled.fallback);
    // An empty fixed list keeps the fallback, and an empty fallback keeps the fixed list.
    expect(switchOptionsMode(form({ fallback: [{ id: 1, value: "a", label: "" }] }), true).fallback).toEqual([{ id: 1, value: "a", label: "" }]);
    expect(switchOptionsMode(form({ enumText: "x", optionsOn: true }), false).enumText).toBe("x");
  });

  it("builds only the chosen mode: no enum with an options function, no options function with a fixed list", () => {
    const fn = switchOptionsMode(form({ enumText: "calm\nbusy", defaultText: "calm" }), true);
    expect(buildDefinition(fn).definition).toEqual({ type: "string", default: "calm", functions: { options: { source: s.functions.template.options("text"), fallback: [{ value: "calm" }, { value: "busy" }] } } });
    expect(buildDefinition(switchOptionsMode(fn, false)).definition).toEqual({ type: "string", default: "calm", constraints: { enum: ["calm", "busy"] } });
  });

  it("keeps the fixed default as the fallback of a default function, and keeps the code when it is switched off", () => {
    const fn = switchDefaultMode(form({ type: "bool", defaultBool: true }), true);
    expect(buildDefinition(fn).definition).toEqual({ type: "bool", default: true, functions: { default: { source: s.functions.template.default } } });
    const off = switchDefaultMode({ ...fn, defaultSource: "x" }, false);
    expect(off.defaultSource).toBe("x");
    expect(buildDefinition(off).definition).toEqual({ type: "bool", default: true });
    expect(switchDefaultMode(off, true).defaultSource).toBe("x");
  });

  it("asks for a fallback on save, and leaves the options function out of its test until it has one", () => {
    const empty = form({ defaultText: "calm", optionsOn: true, optionsSource: "x" });
    expect(buildDefinition(empty, "edit").errors).toEqual({ fallback: "Run Test first: a passing test fills in this list. Or add the options by hand." });
    expect(buildDefinition(empty, "test")).toEqual({ definition: { type: "string", default: "calm" }, errors: {} });
  });

  it("knows when a definition holds function code", () => {
    expect(holdsFunction({ type: "int", default: 1 })).toBe(false);
    expect(holdsFunction({ type: "int", default: 1, functions: { default: { source: "x" } } })).toBe(true);
    expect(holdsFunction(undefined)).toBe(false);
  });
});

describe("diffDefinitions", () => {
  it("names each changed field the way the server does", () => {
    const a: PreferenceDefinition = { type: "int", default: 1, constraints: { enum: [1, 2] } };
    const b: PreferenceDefinition = { type: "int", default: 2, constraints: { enum: [1, 2, 3], max: 9 }, description: "New" };
    expect(diffDefinitions(a, b)).toEqual([
      { field: "default", before: 1, after: 2 },
      { field: "constraints.enum", before: [1, 2], after: [1, 2, 3] },
      { field: "constraints.max", after: 9 },
      { field: "description", after: "New" },
    ]);
    expect(diffDefinitions(a, a)).toEqual([]);
  });
});

describe("value text", () => {
  // Each value goes into its control's text and comes back unchanged: what the value editor saves when nothing changed.
  it.each([
    ["int", 5],
    ["double", 0.8],
    ["string", "haiku"],
    ["string", ""],
    ["list", ["p0", "p1"]],
    ["map", { web: "opus" }],
  ] as const)("round-trips a %s", (type, value) => {
    expect(parseValueText(type, valueText(type, value), false)).toEqual({ value });
  });

  it("reads a bool from its switch, and names text that does not parse", () => {
    expect(valueText("bool", true)).toBe("");
    expect(parseValueText("bool", "", true)).toEqual({ value: true });
    expect(valueText("list", null)).toBe("[]");
    expect(parseValueText("int", "2.5", false)).toEqual({ error: "Enter a whole number." });
    expect(parseValueText("map", "{nope", false)).toEqual({ error: "This is not valid JSON." });
  });
});

describe("endOfDay", () => {
  it("is the last millisecond of the local day, so today is still in the future", () => {
    expect(endOfDay("2027-03-01")).toBe(new Date(2027, 2, 1, 23, 59, 59, 999).getTime());
    expect(endOfDay("")).toBeUndefined();
  });
});

describe("buildDefinition", () => {
  it("builds an int with a range and allowed values", () => {
    const { definition, errors } = buildDefinition(form({ type: "int", min: "8", max: " 40 ", enumText: "8\n16\n\n24", defaultText: "16", description: "  Size. " }));
    expect(errors).toEqual({});
    expect(definition).toEqual({ type: "int", default: 16, constraints: { min: 8, max: 40, enum: [8, 16, 24] }, description: "Size." });
  });

  it("builds a string with allowed values, a pattern and a longest length, and keeps the default as typed", () => {
    const { definition } = buildDefinition(form({ type: "string", enumText: "light\ndark", pattern: "^[a-z]+$", maxLength: "10", defaultText: "dark" }));
    expect(definition).toEqual({ type: "string", default: "dark", constraints: { enum: ["light", "dark"], pattern: "^[a-z]+$", maxLength: 10 } });
  });

  it("builds a bool from the switch and drops rules that do not apply", () => {
    const { definition } = buildDefinition(form({ type: "bool", defaultBool: true, min: "1", enumText: "x", pattern: "y" }));
    expect(definition).toEqual({ type: "bool", default: true });
  });

  it("builds a list of objects with its fields, most items and a JSON default", () => {
    const { definition, errors } = buildDefinition(
      form({
        type: "list",
        element: "object",
        fields: [
          { id: 1, name: "name", type: "string", required: true },
          { id: 2, name: " url ", type: "string", required: false },
        ],
        maxItems: "20",
        defaultText: '[{"name": "Home"}]',
      }),
    );
    expect(errors).toEqual({});
    expect(definition).toEqual({
      type: "list",
      element: { type: "object", fields: { name: { type: "string", required: true }, url: { type: "string" } } },
      default: [{ name: "Home" }],
      constraints: { maxItems: 20 },
    });
  });

  it("builds a nullable map with a null default", () => {
    const { definition } = buildDefinition(form({ type: "map", element: "double", nullable: true, nullDefault: true, defaultText: "not json" }));
    expect(definition).toEqual({ type: "map", element: { type: "double" }, nullable: true, default: null });
  });

  it("names each field that does not parse, and builds nothing", () => {
    const { definition, errors } = buildDefinition(form({ type: "int", min: "low", enumText: "1\ntwo", defaultText: "2.5" }));
    expect(definition).toBeUndefined();
    expect(Object.keys(errors).sort()).toEqual(["default", "enum", "min"]);

    const list = buildDefinition(form({ type: "list", element: "object", fields: [{ id: 1, name: "", type: "int", required: false }], maxItems: "-1", defaultText: "[" }));
    expect(Object.keys(list.errors).sort()).toEqual(["default", "fields", "maxItems"]);

    const twice = buildDefinition(
      form({
        type: "map",
        element: "object",
        fields: [
          { id: 1, name: "a", type: "int", required: false },
          { id: 2, name: "a", type: "int", required: false },
        ],
        defaultText: "{}",
      }),
    );
    expect(twice.errors.fields).toContain("a");
  });

  it("knows which type the value rules check", () => {
    expect(ruleTarget({ type: "double", element: "string" })).toBe("double");
    expect(ruleTarget({ type: "list", element: "string" })).toBe("string");
    expect(ruleTarget({ type: "map", element: "object" })).toBeNull();
    expect(ruleTarget({ type: "bool", element: "string" })).toBeNull();
  });
});

describe("server errors in the form", () => {
  const err = (code: string, message: string, expected?: string) => new ApiError(422, code, message, "Do this.", "k", expected);

  it("puts each error next to its field", () => {
    expect(fieldOfError(err("invalid_key", "The preference key is not valid."))).toBe("key");
    expect(fieldOfError(new ApiError(409, "already_exists", "A preference with this key already exists."))).toBe("key");
    expect(fieldOfError(err("invalid_default", "x"))).toBe("default");
    expect(fieldOfError(err("invalid_pattern", "Pattern is not a valid regular expression."))).toBe("pattern");
    expect(fieldOfError(err("invalid_definition", "Min is greater than max."))).toBe("min");
    expect(fieldOfError(err("invalid_definition", "Every enum member must be a int."))).toBe("enum");
    expect(fieldOfError(err("invalid_definition", "MaxItems does not apply to int."))).toBe("maxItems");
    expect(fieldOfError(err("invalid_definition", 'Field "1x" needs a scalar type: int, double, string or bool.'))).toBe("fields");
    expect(fieldOfError(err("invalid_definition", "A definition is an object."))).toBe("form");
    expect(fieldOfError(err("internal", "x"))).toBe("form");
  });

  it("puts each function error next to its field, before the default value's rule", () => {
    // The server's messages, as call() shows them: the key dropped, a sentence (server/src/domain/functions.ts).
    expect(fieldOfError(err("invalid_definition", "Functions.options.source is the function's code."))).toBe("optionsSource");
    expect(fieldOfError(err("invalid_definition", "Functions.default.source is larger than 16384 bytes."))).toBe("defaultSource");
    expect(fieldOfError(err("invalid_definition", "Functions.options.ttlSeconds is a whole number from 60 to 2592000."))).toBe("optionsTtl");
    expect(fieldOfError(err("invalid_definition", "Functions.default.ttlSeconds is a whole number from 60 to 2592000."))).toBe("defaultTtl");
    expect(fieldOfError(err("invalid_definition", "An options function needs a fallback list."))).toBe("fallback");
    expect(fieldOfError(err("invalid_definition", "Functions.options.fallback: option 1: the value is less than min."))).toBe("fallback");
    expect(fieldOfError(err("invalid_definition", "Functions.options.fallback: option 0 is not a value or { value, label }."))).toBe("fallback");
    expect(fieldOfError(err("invalid_definition", "Options and enum exclude each other."))).toBe("enum");
  });

  it("shows the problem, what fits and the hint, without the default's wrapper text", () => {
    const text = errorLines(err("invalid_default", "The default does not fit the definition (out_of_range): k: the value is out of range.", "int, at most 40"));
    expect(text).toBe("The value is out of range. Expected: int, at most 40. Do this. Code: invalid_default.");
  });
});
