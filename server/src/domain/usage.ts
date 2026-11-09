import type { Queryable } from "../db/types.js";
import { PrefbaseError } from "./errors.js";
import { DAY_MS, type PreferenceAddress } from "./lifecycle.js";
import { getPreferenceRow, getProject, getSegment } from "./lookup.js";

/** A (preference, token) pair is written at most once in this many milliseconds. */
export const READ_INTERVAL_MS = 3_600_000;

/**
 * The pairs this process wrote, per database handle, and when. A pair written less than an hour ago costs no
 * statement. A WeakMap, so each handle (each test's database) has its own and nothing outlives the handle.
 */
const written = new WeakMap<object, Map<string, number>>();

/**
 * Records that a token read these preferences: `preference_read` and `preference.last_read_at`. Each pair is written
 * at most once an hour. A pair this process wrote within the hour costs nothing. Otherwise it costs one conditional
 * upsert, plus one update of the preference when the upsert wrote. Returns how many pairs were written.
 */
export async function recordRead(q: Queryable, input: { preferenceIds: readonly string[]; tokenId: string; now?: () => number }): Promise<number> {
  const now = (input.now ?? Date.now)();
  const stale = now - READ_INTERVAL_MS;
  let seen = written.get(q);
  if (seen === undefined) {
    seen = new Map();
    written.set(q, seen);
  }
  let count = 0;
  for (const preferenceId of new Set(input.preferenceIds)) {
    const pair = `${preferenceId} ${input.tokenId}`;
    const last = seen.get(pair);
    if (last !== undefined && last > stale) continue;
    // The WHERE makes the upsert write nothing when another process wrote the pair within the hour.
    const { changes } = await q.run(
      `INSERT INTO preference_read (preference_id, token_id, last_read_at) VALUES (?, ?, ?)
       ON CONFLICT (preference_id, token_id) DO UPDATE SET last_read_at = excluded.last_read_at WHERE preference_read.last_read_at <= ?`,
      [preferenceId, input.tokenId, now, stale],
    );
    seen.set(pair, now);
    if (changes === 0) continue;
    count += 1;
    await q.run("UPDATE preference SET last_read_at = ? WHERE id = ? AND (last_read_at IS NULL OR last_read_at <= ?)", [now, preferenceId, stale]);
  }
  return count;
}

export interface Usage {
  key: string;
  /** The last read by any token, to the hour. Null when no read was recorded. */
  lastReadAt: number | null;
  /** Each token that read the preference, the latest first. */
  readers: { name: string; lastReadAt: number }[];
}

/** When a preference was last read, and by which tokens. */
export async function usageOf(q: Queryable, input: PreferenceAddress): Promise<Usage> {
  const project = await getProject(q, input.project);
  const segment = await getSegment(q, project.id, input.segment);
  const pref = await getPreferenceRow(q, segment.id, input.key);
  const readers = await q.query<{ name: string; last_read_at: number }>(
    "SELECT t.name, r.last_read_at FROM preference_read r JOIN token t ON t.id = r.token_id WHERE r.preference_id = ? ORDER BY r.last_read_at DESC, t.name",
    [pref.id],
  );
  return { key: input.key, lastReadAt: pref.last_read_at, readers: readers.map((r) => ({ name: r.name, lastReadAt: r.last_read_at })) };
}

export interface RetireCandidate {
  segment: string;
  key: string;
  deprecatedAt: number | null;
  lastReadAt: number | null;
}

/**
 * The deprecated preferences of a project that nobody read for `quietDays` days. The quiet time counts from the
 * later of the deprecation and the last read, so a preference deprecated today is not ready today.
 */
export async function readyToRetire(q: Queryable, input: { project: string; quietDays: number; now?: () => number }): Promise<RetireCandidate[]> {
  if (!Number.isSafeInteger(input.quietDays) || input.quietDays < 1) {
    throw new PrefbaseError({
      code: "invalid_request",
      status: 400,
      message: "quietDays is a whole number of 1 or more",
      hint: "send the number of days without a read",
      expected: "a whole number of 1 or more",
    });
  }
  const cutoff = (input.now ?? Date.now)() - input.quietDays * DAY_MS;
  const project = await getProject(q, input.project);
  const rows = await q.query<{ segment: string; key: string; deprecated_at: number | null; last_read_at: number | null }>(
    `SELECT s.key AS segment, p.key, p.deprecated_at, p.last_read_at
       FROM preference p JOIN segment s ON s.id = p.segment_id
      WHERE s.project_id = ? AND p.state = 'deprecated'
      ORDER BY s.position, s.key, p.key`,
    [project.id],
  );
  return rows
    .filter((r) => Math.max(r.deprecated_at ?? 0, r.last_read_at ?? 0) <= cutoff)
    .map((r) => ({ segment: r.segment, key: r.key, deprecatedAt: r.deprecated_at, lastReadAt: r.last_read_at }));
}
