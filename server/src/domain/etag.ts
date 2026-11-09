import { createHash } from "node:crypto";
import type { ResolvedSegment } from "./values.js";

/**
 * A strong ETag for a resolved segment, with its quotes: the SHA-256 of the canonical JSON of
 * `{ values, sources, meta }`, as base64url, cut to 22 characters (132 bits).
 * It is a hash of what the reader gets, not of the revision: a changed default changes it for every user who
 * never wrote that preference, while the revision stays the same.
 */
export function etagOf(resolved: Pick<ResolvedSegment, "values" | "sources" | "meta">): string {
  return etagOfJson({ values: resolved.values, sources: resolved.sources, meta: resolved.meta });
}

/** The same strong ETag for any JSON value: the SHA-256 of its canonical JSON, as base64url, cut to 22 characters. */
export function etagOfJson(value: unknown): string {
  return `"${createHash("sha256").update(canonicalJson(value)).digest("base64url").slice(0, 22)}"`;
}

/**
 * JSON with the keys of every object sorted, so equal content gives equal text. Arrays keep their order.
 * It reads each object's own keys and never rebuilds the object, so a key such as `__proto__` is kept.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
