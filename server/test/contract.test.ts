import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import type { Db } from "../src/db/types.js";
import { createPreference, loadVersion, publishPreference, renamePreference, sourceHash, validateDefinition, type FunctionKind, type JsonValue, type PreferenceDefinition } from "../src/domain/index.js";
import { freshDb, TARGETS } from "./helpers.js";
import { harness, ORIGIN, T0, type Harness } from "./http-helpers.js";
import { seedDemo } from "./v1-seed.js";

/**
 * Replays the golden contract files (the upstream design notes, "Golden contract files") against `createApp` on a fresh,
 * seeded database, on each dialect, and fails on any difference. `PREFBASE_WRITE_GOLDEN=1` rewrites each file from
 * what the server answers on SQLite. Postgres still compares, so the same run also checks that both agree.
 */

const DIR = new URL("./fixtures/contract/", import.meta.url);
const FILE = /^\d{2}-[a-z0-9-]+\.json$/;
const WRITE = process.env.PREFBASE_WRITE_GOLDEN === "1";

/** A change the server test makes before a step, in place of an admin. A fake server ignores it. Always on `demo`. */
type Action =
  /** Publishes a new version of a public preference with this definition: a stand-in for slice 4's in-place change. */
  | { action: "publish_version"; segment: string; key: string; definition: PreferenceDefinition }
  | { action: "deprecate"; segment: string; key: string; since: number; sunset: number | null; replacedBy: { segment: string; key: string } | null }
  /** Renames a preference through the domain (`renamePreference`). The old key stays as a live alias that never ends. */
  | { action: "rename"; segment: string; key: string; newKey: string }
  /** Creates and publishes a new preference as a signed-in admin, so its definition may hold functions. */
  | { action: "create_preference"; segment: string; key: string; definition: PreferenceDefinition }
  /**
   * Writes the stored result of a function of the preference's current version, as a run would have left it.
   * `value` null is a run that never succeeded. `error` is the code of the last failed run, or null after a success.
   */
  | { action: "function_result"; segment: string; key: string; kind: FunctionKind; value: JsonValue | null; fetchedAt: number | null; expiresAt: number; error: string | null };

interface Step {
  before?: Action[];
  request: { method: string; path: string; headers?: Record<string, string>; body?: unknown };
  /** `headers` lists the only headers compared. null means the answer must not have it. No `body`: an empty body. */
  response: { status: number; headers?: Record<string, string | null>; body?: unknown };
  /** `headers.<name>` or `body.<path>`. */
  capture?: Record<string, string>;
}

interface Golden {
  name: string;
  steps: Step[];
}

const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .sort();

describe("golden contract files", () => {
  it("are named NN-name.json, each with its own name and only /api/v1 requests", () => {
    expect(files.length).toBeGreaterThanOrEqual(16);
    for (const file of files) {
      expect(file).toMatch(FILE);
      const golden = JSON.parse(readFileSync(new URL(file, DIR), "utf8")) as Golden;
      expect(golden.name).toBe(file.slice(0, -".json".length));
      expect(golden.steps.length).toBeGreaterThan(0);
      for (const step of golden.steps) expect(step.request.path).toMatch(/^\/api\/v1\//);
    }
  });
});

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} golden contract files`, () => {
    const db = freshDb(target);
    beforeEach(async () => {
      await migrate(db());
    });

    for (const file of files) {
      it(file, async () => {
        const url = new URL(file, DIR);
        const golden = JSON.parse(readFileSync(url, "utf8")) as Golden;
        const vars: Record<string, string> = { ...(await seedDemo(db())) };
        const actual = await replay(harness(db()), golden, vars);
        if (WRITE && target.dialect === "sqlite") writeFileSync(url, `${JSON.stringify(actual, null, 2)}\n`);
        else expect(actual).toEqual(golden);
      });
    }
  });
}

/** Sends each step and records what came back, in the file's own shape, so a difference shows as a plain diff. */
async function replay(h: Harness, golden: Golden, vars: Record<string, string>): Promise<Golden> {
  const fill = (text: string) =>
    text.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_, name: string) => {
      const value = vars[name];
      if (value === undefined) throw new Error(`${golden.name}: {{${name}}} has no value at this step`);
      return value;
    });
  const steps: Step[] = [];
  for (const step of golden.steps) {
    for (const action of step.before ?? []) await act(h.db, action);
    h.clock.t = T0;
    const { method, path, headers = {}, body } = step.request;
    const sent = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, fill(value)]));
    const res = await h.app.request(`${ORIGIN}${fill(path)}`, { method, headers: sent, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    await h.settle();
    const response: Step["response"] = { status: res.status };
    if (step.response.headers !== undefined) {
      response.headers = Object.fromEntries(Object.keys(step.response.headers).map((name) => [name, res.headers.get(name)]));
    }
    if (text !== "") response.body = JSON.parse(text);
    for (const [name, from] of Object.entries(step.capture ?? {})) vars[name] = captured(res, response.body, from);
    steps.push({
      ...(step.before !== undefined ? { before: step.before } : {}),
      request: step.request,
      response,
      ...(step.capture !== undefined ? { capture: step.capture } : {}),
    });
  }
  return { name: golden.name, steps };
}

function captured(res: Response, body: unknown, from: string): string {
  if (from.startsWith("headers.")) {
    const value = res.headers.get(from.slice("headers.".length));
    if (value === null) throw new Error(`capture ${from}: the answer has no such header`);
    return value;
  }
  if (from.startsWith("body.")) {
    let value: unknown = body;
    for (const part of from.slice("body.".length).split(".")) value = (value as Record<string, unknown> | undefined)?.[part];
    if (value === undefined) throw new Error(`capture ${from}: the body has no such path`);
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  throw new Error(`capture ${from}: start it with headers. or body.`);
}

async function act(db: Db, a: Action): Promise<void> {
  if (a.action === "rename") {
    await renamePreference(db, { project: "demo", segment: a.segment, key: a.key, newKey: a.newKey }, { actor: "admin:golden", now: () => T0 });
    return;
  }
  if (a.action === "create_preference") {
    // A person makes it: only a signed-in admin may put function source in service.
    const ctx = { actor: "admin:golden", now: () => T0, interactive: true };
    await createPreference(db, { project: "demo", segment: a.segment, key: a.key, definition: a.definition }, ctx);
    await publishPreference(db, { project: "demo", segment: a.segment, key: a.key }, ctx);
    return;
  }
  const idOf = "SELECT p.id FROM preference p JOIN segment s ON s.id = p.segment_id JOIN project j ON j.id = s.project_id WHERE j.key = 'demo' AND s.key = ? AND p.key = ?";
  const [pref] = await db.query<{ id: string; current_version: number }>(
    "SELECT id, current_version FROM preference WHERE id = (" + idOf + ")",
    [a.segment, a.key],
  );
  if (!pref) throw new Error(`before: demo has no preference ${a.segment}/${a.key}`);
  if (a.action === "function_result") {
    const current = await loadVersion(db, pref.id, pref.current_version);
    const spec = current?.definition.functions?.[a.kind];
    if (spec === undefined) throw new Error(`before: ${a.segment}/${a.key} has no published ${a.kind} function`);
    // An expiresAt after T0 starts no run, so the step reads exactly this row.
    await db.run(
      `INSERT INTO function_result (preference_id, version, kind, source_hash, value_json, fetched_at, expires_at, error_code, error_at, error_count, duration_ms, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (preference_id, version, kind) DO UPDATE SET source_hash = excluded.source_hash, value_json = excluded.value_json,
         fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, error_code = excluded.error_code, error_at = excluded.error_at,
         error_count = excluded.error_count, duration_ms = excluded.duration_ms, updated_at = excluded.updated_at`,
      [
        pref.id,
        pref.current_version,
        a.kind,
        sourceHash(spec.source),
        a.value === null ? null : JSON.stringify(a.value),
        a.fetchedAt,
        a.expiresAt,
        a.error,
        a.error === null ? null : T0,
        a.error === null ? 0 : 1,
        T0,
      ],
    );
    return;
  }
  if (a.action === "deprecate") {
    await db.run(`UPDATE preference SET state = 'deprecated', deprecated_at = ?, sunset_at = ?, replaced_by = (${idOf}) WHERE id = ?`, [
      a.since,
      a.sunset,
      a.replacedBy?.segment ?? null,
      a.replacedBy?.key ?? null,
      pref.id,
    ]);
    return;
  }
  const invalid = validateDefinition(a.definition, a.key);
  if (invalid !== null) throw invalid;
  const d = a.definition;
  const version = pref.current_version + 1;
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO preference_version
         (preference_id, version, type, element_json, nullable, default_json, constraints_json, description, created_by, created_at, published_by, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'admin:golden', ?, 'admin:golden', ?)`,
      [
        pref.id,
        version,
        d.type,
        d.element === undefined ? null : JSON.stringify(d.element),
        d.nullable === true ? 1 : 0,
        JSON.stringify(d.default),
        d.constraints === undefined ? null : JSON.stringify(d.constraints),
        d.description ?? null,
        T0,
        T0,
      ],
    );
    await tx.run("UPDATE preference SET current_version = ? WHERE id = ?", [version, pref.id]);
    await tx.run("UPDATE project SET definition_version = definition_version + 1 WHERE key = 'demo'");
  });
}
