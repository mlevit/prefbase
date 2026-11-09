import type { Definitions, Json, PreferenceMeta } from "./types.js";

/** A segment as the server sent it, before the SDK checks it against the app's `prefbase.json`. */
export interface RawState {
  values: Record<string, Json>;
  sources: Record<string, string>;
  meta: Record<string, PreferenceMeta>;
  revision: number;
}

/** Returns the body as a `RawState` when it has the shape of a segment, and null otherwise (an HTML page, an error body). */
export function parseState(body: unknown): RawState | null {
  if (!isObject(body)) return null;
  const { values, sources, meta, revision } = body;
  if (!isObject(values) || !isObject(sources) || !isObject(meta)) return null;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision)) return null;
  if (!Object.values(sources).every((s) => typeof s === "string")) return null;
  return { values, sources, meta, revision } as RawState;
}

/** Returns the body as `Definitions` when it has their shape (a version and a list of segments), and null otherwise. */
export function parseDefinitions(body: unknown): Definitions | null {
  if (!isObject(body) || typeof body.definition_version !== "number" || !Array.isArray(body.segments)) return null;
  return body as unknown as Definitions;
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
