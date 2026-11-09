import type { Queryable } from "../db/types.js";
import { classifyChange, type ChangeClass } from "./classify.js";
import { normalise } from "./definitions.js";
import { DAY_MS, type PreferenceAddress } from "./lifecycle.js";
import { getPreferenceRow, getProject, getSegment, loadVersion } from "./lookup.js";
import type { JsonValue, PreferenceDefinition } from "./types.js";
import { validateDefinition, validateValue } from "./validate.js";

/** The readers of a preference in the impact preview: the tokens that read it in this many days. */
export const READERS_WINDOW_DAYS = 30;
/** The longest sample text, in code points. */
export const SAMPLE_MAX_CHARS = 200;
const MAX_SAMPLES = 3;

export interface ImpactSample {
  /** The stored value, as JSON text, cut to `SAMPLE_MAX_CHARS`. */
  before: string;
  /** What a reader gets under the new definition: the stored value when it fits, else the new default. */
  after: string;
  fits: boolean;
}

export interface ImpactPreview {
  key: string;
  class: ChangeClass;
  reasons: string[];
  /** Stored overrides: one per user in a `user` segment, at most one for the project in a `project` segment. */
  stored: { users: number; project: number };
  /** How many stored values fail the new definition. A reader of one of them gets the new default instead. */
  failing: number;
  /** Who follows the default and so sees a new default at once: users with no stored value, or 1 for a project segment with none. */
  followingDefault: number;
  /** Up to three stored values, failing ones first. No user id. */
  samples: ImpactSample[];
  /** The names of the tokens that read the preference in the last `READERS_WINDOW_DAYS` days. */
  readers: string[];
}

/**
 * What a new definition would do to a preference's stored values and readers. Read-only: it writes nothing.
 * The new definition must be valid (`validateDefinition`).
 */
export async function impactPreview(
  q: Queryable,
  input: PreferenceAddress & { definition: PreferenceDefinition; now?: () => number },
): Promise<ImpactPreview> {
  const err = validateDefinition(input.definition, input.key);
  if (err !== null) throw err;
  const next = normalise(input.definition);
  const now = (input.now ?? Date.now)();
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const pref = await getPreferenceRow(q, segment.id, input.key);
  // A draft has only version 1 and no stored values.
  const current = await loadVersion(q, pref.id, pref.current_version ?? 1);
  if (current === null) throw new Error("current version row missing");
  const change = classifyChange(current.definition, next);

  // The value id orders the samples. The user is never selected, so no user id can reach a sample.
  const rows = await q.query<{ is_project: number; value_json: string }>(
    "SELECT CASE WHEN app_user_id IS NULL THEN 1 ELSE 0 END AS is_project, value_json FROM value WHERE preference_id = ? ORDER BY id",
    [pref.id],
  );
  const stored = { users: 0, project: 0 };
  const failingSamples: ImpactSample[] = [];
  const fittingSamples: ImpactSample[] = [];
  let failing = 0;
  const newDefault = JSON.stringify(next.default);
  for (const row of rows) {
    if (Number(row.is_project) === 1) stored.project += 1;
    else stored.users += 1;
    const parsed = parse(row.value_json);
    const fits = parsed.ok && validateValue(next, parsed.value) === null;
    if (!fits) failing += 1;
    const samples = fits ? fittingSamples : failingSamples;
    if (samples.length < MAX_SAMPLES) samples.push({ before: cut(row.value_json), after: cut(fits ? row.value_json : newDefault), fits });
  }

  let followingDefault: number;
  if (segment.scope === "project") {
    followingDefault = stored.project === 0 ? 1 : 0;
  } else {
    const [count] = await q.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM app_user u WHERE u.project_id = ? AND NOT EXISTS (SELECT 1 FROM value v WHERE v.preference_id = ? AND v.app_user_id = u.id)",
      [project.id, pref.id],
    );
    followingDefault = Number(count?.n ?? 0);
  }

  const readers = await q.query<{ name: string }>(
    `SELECT DISTINCT t.name FROM preference_read r JOIN token t ON t.id = r.token_id
      WHERE r.preference_id = ? AND r.last_read_at >= ? ORDER BY t.name`,
    [pref.id, now - READERS_WINDOW_DAYS * DAY_MS],
  );

  return {
    key: input.key,
    class: change.class,
    reasons: change.reasons,
    stored,
    failing,
    followingDefault,
    samples: [...failingSamples, ...fittingSamples].slice(0, MAX_SAMPLES),
    readers: readers.map((r) => r.name),
  };
}

function parse(json: string): { ok: true; value: JsonValue } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(json) as JsonValue };
  } catch {
    return { ok: false };
  }
}

/** Cuts a text to `SAMPLE_MAX_CHARS` code points, the last one an ellipsis when it was longer. */
export function cut(text: string): string {
  const chars = [...text];
  return chars.length <= SAMPLE_MAX_CHARS ? text : `${chars.slice(0, SAMPLE_MAX_CHARS - 1).join("")}…`;
}
