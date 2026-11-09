import { createHash } from "node:crypto";
import { compact, time } from "./output.js";

/**
 * Options and default functions in the CLI. The CLI signs in with an admin token. The server lets a token stage, test
 * and publish function source only when the token has the functions scope. The CLI sends function source as it is and
 * leaves that check to the server, which answers 403 `function_needs_session` for a token without the scope.
 */

export const KINDS = ["options", "default"] as const;
export type Kind = (typeof KINDS)[number];

/** How long a result stays fresh when the definition does not say: the server's default. */
const TTL_DEFAULT_SECONDS = 3600;

/** The status of one function, as the preference detail and a refresh show it. */
export interface FunctionStatus {
  source: "function" | "fallback" | "function_error";
  fetchedAt: number | null;
  stale: boolean;
  error: string | null;
  sourceHash: string;
  ttlSeconds: number;
  lastRunAt: number | null;
  durationMs: number | null;
  errorCount: number;
  nextRunAt: number | null;
}

/**
 * Removes the blank lines at the start of function source and the whitespace at its end. The indentation of the first
 * code line and every line between stay as written. The server stores, tests and hashes the source in this form: keep
 * this function equal to `trimSource` in `server/src/domain/functions.ts`.
 */
export function trimSource(source: string): string {
  return source.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
}

/** SHA-256 (hex) of a function's source with its blank lines trimmed: what the server's audit log and status show in place of the code. */
export function sourceHash(source: string): string {
  return createHash("sha256").update(trimSource(source), "utf8").digest("hex");
}

/** True when a definition holds an options or a default function. */
export function holdsFunction(definition: unknown): boolean {
  if (!isObject(definition) || !isObject(definition.functions)) return false;
  return KINDS.some((k) => (definition.functions as Record<string, unknown>)[k] !== undefined && (definition.functions as Record<string, unknown>)[k] !== null);
}

/**
 * One function on one line: its source hash, TTL and fallback. Never the source itself. The fallback lists the values
 * of its options as JSON, without the labels. `definition` is the preference's definition (its `type` and `element`),
 * when the caller has it: the fallback of a map then says `keys`, and the fallback of a list of objects says `objects`.
 */
export function describeFunction(spec: unknown, definition?: unknown): string {
  if (!isObject(spec)) return "-";
  const parts = [typeof spec.source === "string" ? `source sha256 ${sourceHash(spec.source).slice(0, 12)}` : "no source"];
  parts.push(`ttl ${typeof spec.ttlSeconds === "number" ? spec.ttlSeconds : TTL_DEFAULT_SECONDS} s`);
  if (Array.isArray(spec.fallback)) {
    const values: unknown[] = spec.fallback.map((i: unknown) => (isObject(i) ? i.value : i));
    parts.push(`fallback ${slotOf(definition, values)}${compact(values)}`);
  }
  return parts.join(", ");
}

/** What one option of a fallback is, as a word and a space: `keys ` for a map, `objects ` for a list of objects, else nothing. */
function slotOf(definition: unknown, values: unknown[]): string {
  if (isObject(definition) && definition.type === "map") return "keys ";
  const element = isObject(definition) ? definition.element : undefined;
  if ((isObject(element) && element.type === "object") || (values.length > 0 && values.every(isObject))) return "objects ";
  return "";
}

/** The lines of a function's status: what reads serve now, and the last run. */
export function statusLines(s: FunctionStatus, indent: string): string[] {
  const result = s.fetchedAt === null ? "the fallback" : `the result made ${time(s.fetchedAt)}`;
  const why = s.source === "fallback" ? " (no run has finished yet)" : s.source === "function_error" ? " (the last run failed)" : "";
  return [
    `${indent}serving: ${result}${why}, stale: ${s.stale ? "yes" : "no"}`,
    `${indent}last run: ${time(s.lastRunAt)}${s.durationMs !== null ? ` in ${s.durationMs} ms` : ""}, error: ${s.error ?? "none"}${s.errorCount > 0 ? ` (${s.errorCount} in a row)` : ""}, next run due: ${time(s.nextRunAt)}`,
  ];
}

// ---- Function source in a definition file -------------------------------------------------------------------------

interface FileSegment {
  key?: unknown;
  preferences?: unknown;
}

/**
 * Each preference of a definition file by its `segment/key`: the plan lines read from it whether a preference holds a
 * function (`holdsFunction`), and its type for the fallback (`describeFunction`).
 */
export function filePreferences(file: { segments?: unknown }): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const s of Array.isArray(file.segments) ? (file.segments as FileSegment[]) : []) {
    if (!isObject(s) || typeof s.key !== "string" || !Array.isArray(s.preferences)) continue;
    for (const p of s.preferences as unknown[]) if (isObject(p) && typeof p.key === "string") out.set(`${s.key}/${p.key}`, p);
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
