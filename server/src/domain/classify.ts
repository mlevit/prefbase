import { canonicalJson } from "./etag.js";
import { comparableFunction } from "./functions.js";
import { SCALAR_TYPES, type Constraints, type PreferenceDefinition, type PreferenceType } from "./types.js";

/**
 * How a change of definition reaches stored values and old apps.
 * - `safe`: no stored value and no reader is affected (a description or a default).
 * - `widening`: every value that fit before still fits, but an old app can now read a value it does not expect.
 * - `migrating`: a value that fit before can fail now, so the stored values need a converter.
 */
export type ChangeClass = "safe" | "widening" | "migrating";

export interface ChangeClassification {
  /** The most severe class among the reasons. `safe` when nothing changed. */
  class: ChangeClass;
  /** One line per change, each starting with its class: "migrating: type int to string". */
  reasons: string[];
}

/** The converter kinds of the plan. Schema migrations build them. Until then a migrating change cannot be published. */
export const CONVERTER_KINDS = ["parse", "format", "wrap", "first", "map", "clamp", "truncate", "default"] as const;
export type ConverterKind = (typeof CONVERTER_KINDS)[number];

interface Change {
  class: ChangeClass;
  text: string;
  /** The converter kinds that fit a migrating change, besides `default`, which always fits. */
  converters: ConverterKind[];
}

const RANK: Record<ChangeClass, number> = { safe: 0, widening: 1, migrating: 2 };

/** Classifies a change of definition. Pure: it reads no stored values. */
export function classifyChange(oldDef: PreferenceDefinition, newDef: PreferenceDefinition): ChangeClassification {
  const changes = findChanges(oldDef, newDef);
  const cls = changes.reduce<ChangeClass>((worst, c) => (RANK[c.class] > RANK[worst] ? c.class : worst), "safe");
  return { class: cls, reasons: changes.map((c) => `${c.class}: ${c.text}`) };
}

/** The converter kinds that fit the migrating parts of a change, in the order of `CONVERTER_KINDS`. Empty when nothing migrates. */
export function convertersFor(oldDef: PreferenceDefinition, newDef: PreferenceDefinition): ConverterKind[] {
  const migrating = findChanges(oldDef, newDef).filter((c) => c.class === "migrating");
  if (migrating.length === 0) return [];
  const kinds = new Set<ConverterKind>(["default"]);
  for (const c of migrating) for (const k of c.converters) kinds.add(k);
  return CONVERTER_KINDS.filter((k) => kinds.has(k));
}

function findChanges(oldDef: PreferenceDefinition, newDef: PreferenceDefinition): Change[] {
  const out: Change[] = [];
  const add = (cls: ChangeClass, text: string, converters: ConverterKind[] = []) => out.push({ class: cls, text, converters });

  let typeMigrates = false;
  if (oldDef.type !== newDef.type) {
    if (oldDef.type === "int" && newDef.type === "double") {
      add("widening", "type int to double");
    } else {
      add("migrating", `type ${oldDef.type} to ${newDef.type}`, typeConverters(oldDef.type, newDef.type));
      typeMigrates = true;
    }
  }
  // After a type change that migrates, the old element and constraints describe another kind of value: comparing them says nothing.
  if (!typeMigrates) {
    if (!same(oldDef.element, newDef.element)) add("migrating", "element changed (list item or map value type, or object fields)");
    compareConstraints(oldDef.constraints ?? {}, newDef.constraints ?? {}, add);
  }
  const wasNullable = oldDef.nullable === true;
  const isNullable = newDef.nullable === true;
  if (!wasNullable && isNullable) add("widening", "nullable: null is now allowed");
  if (wasNullable && !isNullable) add("migrating", "nullable: null is no longer allowed");
  if (!same(oldDef.default, newDef.default)) add("safe", "default changed");
  if ((oldDef.description ?? null) !== (newDef.description ?? null)) add("safe", "description changed");
  // A read never drops a stored value because of a function, so a function change is safe for stored values. A
  // new or changed options function can refuse a later write of a value it does not offer.
  for (const kind of ["options", "default"] as const) {
    // Compared with the blank lines at the ends of the source trimmed: a version saved before the trim is still padded.
    const before = comparableFunction(oldDef.functions?.[kind]);
    const after = comparableFunction(newDef.functions?.[kind]);
    if (before === undefined && after !== undefined) add("safe", `${kind} function added`);
    else if (before !== undefined && after === undefined) add("safe", `${kind} function removed`);
    else if (!same(before, after)) add("safe", `${kind} function changed`);
  }
  return out;
}

function compareConstraints(o: Constraints, n: Constraints, add: (cls: ChangeClass, text: string, converters?: ConverterKind[]) => void): void {
  if (o.enum === undefined && n.enum !== undefined) add("migrating", "enum added", ["map"]);
  else if (o.enum !== undefined && n.enum === undefined) add("widening", "enum removed");
  else if (o.enum !== undefined && n.enum !== undefined) {
    const before = o.enum;
    const after = n.enum;
    const removed = before.filter((m) => !after.includes(m));
    const added = after.filter((m) => !before.includes(m));
    if (removed.length > 0) add("migrating", `enum narrowed: ${list(removed)} removed`, ["map"]);
    if (added.length > 0) add("widening", `enum widened: ${list(added)} added`);
  }
  lowerBound("min", o.min, n.min, add);
  upperBound("max", o.max, n.max, add, "clamp");
  upperBound("maxLength", o.maxLength, n.maxLength, add, "truncate");
  upperBound("maxItems", o.maxItems, n.maxItems, add, "truncate");
  if (o.pattern === undefined && n.pattern !== undefined) add("migrating", "pattern added");
  else if (o.pattern !== undefined && n.pattern === undefined) add("widening", "pattern removed");
  else if (o.pattern !== n.pattern) add("migrating", "pattern changed");
}

/** min: lower is wider. */
function lowerBound(name: string, o: number | undefined, n: number | undefined, add: (cls: ChangeClass, text: string, converters?: ConverterKind[]) => void): void {
  if (o === n) return;
  if (o === undefined) add("migrating", `${name} added`, ["clamp"]);
  else if (n === undefined) add("widening", `${name} removed`);
  else if (n < o) add("widening", `${name} lowered from ${o} to ${n}`);
  else add("migrating", `${name} raised from ${o} to ${n}`, ["clamp"]);
}

/** max, maxLength, maxItems: higher is wider. */
function upperBound(
  name: string,
  o: number | undefined,
  n: number | undefined,
  add: (cls: ChangeClass, text: string, converters?: ConverterKind[]) => void,
  converter: ConverterKind,
): void {
  if (o === n) return;
  if (o === undefined) add("migrating", `${name} added`, [converter]);
  else if (n === undefined) add("widening", `${name} removed`);
  else if (n > o) add("widening", `${name} raised from ${o} to ${n}`);
  else add("migrating", `${name} lowered from ${o} to ${n}`, [converter]);
}

function typeConverters(from: PreferenceType, to: PreferenceType): ConverterKind[] {
  const isScalar = (t: PreferenceType) => (SCALAR_TYPES as readonly string[]).includes(t);
  const kinds: ConverterKind[] = [];
  if (from === "string" && (to === "int" || to === "double" || to === "bool")) kinds.push("parse");
  if (to === "string") kinds.push("format");
  if (isScalar(from) && to === "list") kinds.push("wrap");
  if (from === "list" && isScalar(to)) kinds.push("first");
  if (isScalar(from) && isScalar(to)) kinds.push("map");
  return kinds;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

function list(members: (string | number)[]): string {
  return members.map((m) => JSON.stringify(m)).join(", ");
}
