/**
 * The refresh engine: it runs published functions and stores their results, and runs test runs.
 * - A read never waits for it. A read lists the functions whose refresh is due, and `kick` starts each in the
 *   background, once (single flight: a run that is in progress is not started again).
 * - A failed run keeps the last good result, records the error code, logs it and, when the error changes, audits it.
 *   It never changes a stored value and never answers a read with an error.
 */
import type { Config } from "../config.js";
import type { Db } from "../db/types.js";
import {
  assertActive,
  checkDefaultResult,
  checkOptionsList,
  checkTestRun,
  getPreferenceRow,
  getProject,
  getSegment,
  itemsOf,
  loadFunctionStates,
  loadVersion,
  NULL_RESULT_REFUSED,
  PrefbaseError,
  saveFunctionFailure,
  saveFunctionSuccess,
  sourceHash,
  trimSource,
  validateDefinition,
  validateKey,
  writeAudit,
  FUNCTION_TTL_DEFAULT_SECONDS,
  type FunctionKind,
  type FunctionRef,
  type JsonValue,
  type OptionItem,
  type PreferenceDefinition,
} from "../domain/index.js";
import type { Logger } from "../logger.js";
import type { FetchSummary } from "./fetch.js";
import type { RunErrorCode } from "./limits.js";
import { runFunction, type RunReport, type RunSettings } from "./runner.js";

export interface EngineDeps {
  db: Db;
  logger: Logger;
  now: () => number;
  config: Config["functions"];
  /** Gets each background refresh, so a test can wait for it. */
  onBackground?: (task: Promise<void>) => void;
  /** Tests only: smaller limits, or a resolver. */
  settings?: Pick<RunSettings, "limits" | "resolve" | "send">;
  /** Tests only: counts or replaces runs. */
  run?: typeof runFunction;
}

/** The outcome of a refresh or a test run. Env values are scrubbed from every text. */
export interface RunResult {
  kind: FunctionKind;
  ok: boolean;
  /** The checked result: options as `{ value, label? }`, or the default value. Absent on a failure. */
  result?: JsonValue;
  /** `hint` is there only where the server knows what to do about the error (a null result that the preference refuses). */
  error: { code: RunErrorCode; message: string; hint?: string } | null;
  logs: string[];
  fetches: FetchSummary[];
  durationMs: number;
  cpuMs: number;
  sourceHash: string;
}

/** A preference located by its ids, for a refresh. */
interface Located {
  projectId: string;
  project: string;
  segment: string;
  key: string;
  definition: PreferenceDefinition;
}

export class FunctionEngine {
  private readonly inflight = new Map<string, Promise<RunResult | null>>();

  constructor(private readonly deps: EngineDeps) {}

  /**
   * Starts a background refresh of each function, unless one is running for it already. When a preference's options
   * function and default function are both due, one task runs the options first and the default after it, so the
   * default's result is checked against the fresh options. The default runs also when the options run fails.
   */
  kick(due: readonly FunctionRef[]): void {
    const same = (a: FunctionRef, b: FunctionRef) => a.preferenceId === b.preferenceId && a.version === b.version;
    for (const ref of due) {
      // This default runs in the task of its options function, below.
      if (ref.kind === "default" && due.some((d) => d.kind === "options" && same(d, ref))) continue;
      const then = ref.kind === "options" ? due.find((d) => d.kind === "default" && same(d, ref)) : undefined;
      const chain = then === undefined ? [ref] : [ref, then];
      if (chain.every((r) => this.inflight.has(keyOf(r)))) continue;
      const task = (async () => {
        // A refresh that is running already is joined (single flight), so each function still runs once at a time.
        for (const r of chain) {
          await this.refresh(r, { background: true }).catch((err: unknown) => {
            this.deps.logger.error({ err: err instanceof Error ? err.message : String(err), kind: r.kind }, "a function refresh failed outside the function");
          });
        }
      })();
      this.deps.onBackground?.(task);
    }
  }

  /**
   * Runs one published function now and stores the result. One run per function at a time: a second call while one
   * runs gets the same outcome. Null when the version no longer has this function, or when a background refresh finds
   * the result fresh already. A background refresh audits a failure when its error code changes (actor `system`). The
   * caller of a manual refresh writes its own audit row.
   */
  refresh(ref: FunctionRef, options: { background: boolean }): Promise<RunResult | null> {
    const key = keyOf(ref);
    const running = this.inflight.get(key);
    if (running !== undefined) return running;
    const task = this.refreshOnce(ref, options).finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  private async refreshOnce(ref: FunctionRef, options: { background: boolean }): Promise<RunResult | null> {
    const { db, logger, now } = this.deps;
    const at = await this.locate(ref);
    const spec = at?.definition.functions?.[ref.kind];
    if (at === null || spec === undefined) return null;
    // A read that found the function due may reach here after another run stored a fresh result: skip it then.
    if (options.background) {
      const { due } = await loadFunctionStates(db, [{ id: ref.preferenceId, version: ref.version, definition: at.definition }], now());
      if (!due.some((d) => d.kind === ref.kind)) return null;
    }
    const offered = ref.kind === "default" ? await this.offeredFor(ref.preferenceId, ref.version, at.definition) : null;
    const outcome = await this.execute(at, ref.kind, spec.source, offered);
    const t = now();
    const hash = outcome.sourceHash;
    let changed = true;
    if (outcome.ok && outcome.result !== undefined) {
      await saveFunctionSuccess(db, ref, { sourceHash: hash, value: outcome.result, ttlSeconds: spec.ttlSeconds ?? FUNCTION_TTL_DEFAULT_SECONDS, durationMs: outcome.durationMs, now: t });
    } else {
      const code = outcome.error?.code ?? "worker_failed";
      const { previousError } = await saveFunctionFailure(db, ref, { sourceHash: hash, code, durationMs: outcome.durationMs, now: t });
      changed = previousError !== code;
    }
    const where = { project: at.project, segment: at.segment, key: at.key, kind: ref.kind, version: ref.version };
    if (outcome.ok) logger.info({ ...where, ms: outcome.durationMs, fetches: outcome.fetches.length }, "a function ran");
    else logger.warn({ ...where, code: outcome.error?.code, ms: outcome.durationMs }, "a function failed: reads keep the last good result or the fallback");
    if (options.background && !outcome.ok && changed) {
      await writeAudit(db, {
        actor: "system",
        action: "preference.function.refresh_failed",
        projectId: at.projectId,
        targetKind: "preference",
        targetId: ref.preferenceId,
        after: { segment: at.segment, key: at.key, kind: ref.kind, version: ref.version, sourceHash: hash, ok: outcome.ok, code: outcome.error?.code ?? null, durationMs: outcome.durationMs },
        at: t,
      });
    }
    return outcome;
  }

  /**
   * Runs `source` without saving anything and checks the result against a definition: the one in `input.definition`
   * (the values in a form that is not saved yet), else the preference's newest saved definition (its pending revision,
   * else its current version, or a draft's version). It writes one audit row with the source hash.
   */
  async test(input: { project: string; segment: string; key: string; kind: FunctionKind; source: string; definition?: PreferenceDefinition }, actor: string): Promise<RunResult> {
    const { db } = this.deps;
    const project = await getProject(db, input.project);
    const segment = await getSegment(db, project.id, input.segment);
    const pref = await getPreferenceRow(db, segment.id, input.key);
    // A draft has only version 1. A published preference has its current version, and maybe a pending one after it.
    const current = pref.current_version ?? 1;
    const pending = pref.current_version === null ? null : await loadVersion(db, pref.id, current + 1);
    const version = pending !== null && pending.publishedAt === null ? current + 1 : current;
    const target = await loadVersion(db, pref.id, version);
    if (target === null) throw new Error("the version to test is missing");
    if (input.definition !== undefined) {
      const invalid = validateDefinition(input.definition, input.key);
      if (invalid !== null) throw invalid;
    }
    const at = { projectId: project.id, project: project.key, segment: segment.key, key: pref.key, definition: input.definition ?? target.definition };
    return this.runTest(at, input, (definition) => this.offeredFor(pref.id, version, definition), { actor, targetKind: "preference", targetId: pref.id, version });
  }

  /**
   * A test run for a preference that does not exist yet (the New sheet of the admin UI): `test` with the definition in
   * the body and no preference row. The project and the segment must exist and be active. A default function gets the
   * definition's own fallback as the options on offer, because no result exists. It stores nothing but one audit row,
   * on the segment.
   */
  async testNew(input: { project: string; segment: string; key: string; kind: FunctionKind; source: string; definition: PreferenceDefinition }, actor: string): Promise<RunResult> {
    const { db } = this.deps;
    const project = await getProject(db, input.project);
    const segment = await getSegment(db, project.id, input.segment);
    assertActive(project, segment);
    const badKey = validateKey(input.key, "preference");
    if (badKey !== null) throw badKey;
    const invalid = validateDefinition(input.definition, input.key);
    if (invalid !== null) throw invalid;
    const at = { projectId: project.id, project: project.key, segment: segment.key, key: input.key, definition: input.definition };
    const fallback = (definition: PreferenceDefinition) => Promise.resolve(definition.functions?.options === undefined ? null : itemsOf(definition.functions.options.fallback));
    return this.runTest(at, input, fallback, { actor, targetKind: "segment", targetId: segment.id });
  }

  /**
   * The part that both test runs share: the check of the source, the options on offer for a default function, the run,
   * the result check and one audit row with the source hash. The row holds no definition and no result.
   */
  private async runTest(
    at: Located,
    input: { kind: FunctionKind; source: string },
    offeredFor: (definition: PreferenceDefinition) => Promise<OptionItem[] | null>,
    audit: { actor: string; targetKind: "preference" | "segment"; targetId: string; version?: number },
  ): Promise<RunResult> {
    const { db, now } = this.deps;
    // The checks and the run see the text that a save would store: no blank lines at its ends.
    const source = trimSource(input.source);
    const problem = checkTestRun(source, at.key);
    if (problem !== null) throw problem;
    const offered = input.kind === "default" ? await offeredFor(at.definition) : null;
    const outcome = await this.execute(at, input.kind, source, offered);
    await writeAudit(db, {
      actor: audit.actor,
      action: "preference.function.test",
      projectId: at.projectId,
      targetKind: audit.targetKind,
      targetId: audit.targetId,
      after: {
        segment: at.segment,
        key: at.key,
        kind: input.kind,
        ...(audit.version !== undefined ? { version: audit.version } : {}),
        sourceHash: outcome.sourceHash,
        ok: outcome.ok,
        code: outcome.error?.code ?? null,
        durationMs: outcome.durationMs,
      },
      at: now(),
    });
    return outcome;
  }

  /** One run, its result checked against the definition, and its fetches logged. */
  private async execute(at: Located, kind: FunctionKind, source: string, offered: OptionItem[] | null): Promise<RunResult> {
    const { config, logger, now } = this.deps;
    const run = this.deps.run ?? runFunction;
    const report: RunReport = await run(
      { source, preference: { key: at.key, type: at.definition.type }, options: offered, now: now() },
      { allowed: config.allowedHosts, env: config.env, ...this.deps.settings },
    );
    for (const f of report.fetches) {
      // Never the path, the query, a header or a body.
      logger.info({ host: f.host, method: f.method, status: f.status, ms: f.ms, ...(f.refused === true ? { refused: true } : {}) }, "a function fetched");
    }
    const base = { kind, logs: report.logs, fetches: report.fetches, durationMs: report.wallMs, cpuMs: report.cpuMs, sourceHash: sourceHash(source) };
    if (!report.outcome.ok) return { ...base, ok: false, error: { code: report.outcome.code, message: report.outcome.message } };
    // The one refusal with advice: the value API's own message would say "null is not allowed", with a hint for a client that writes.
    if (kind === "default" && report.outcome.value === null && at.definition.nullable !== true) {
      return { ...base, ok: false, error: { code: "invalid_result", ...NULL_RESULT_REFUSED } };
    }
    const checked = this.check(at, kind, report.outcome.value, offered);
    if (checked instanceof PrefbaseError) return { ...base, ok: false, error: { code: "invalid_result", message: checked.message } };
    return { ...base, ok: true, result: checked, error: null };
  }

  /** The result checked against the definition: options as `{ value, label? }`, or the default value. */
  private check(at: Located, kind: FunctionKind, value: JsonValue, offered: OptionItem[] | null): JsonValue | PrefbaseError {
    if (kind === "options") {
      const items = checkOptionsList(at.definition, value, at.key);
      return items instanceof PrefbaseError ? items : (items as unknown as JsonValue);
    }
    const err = checkDefaultResult(at.definition, value, offered === null ? null : offered.map((i) => i.value), at.key);
    return err ?? value;
  }

  /** The options on offer for a default function's `ctx.options`: the stored result or the fallback, or null without options. */
  private async offeredFor(preferenceId: string, version: number, definition: PreferenceDefinition): Promise<OptionItem[] | null> {
    if (definition.functions?.options === undefined) return null;
    const { states } = await loadFunctionStates(this.deps.db, [{ id: preferenceId, version, definition }], this.deps.now());
    return states.get(preferenceId)?.options?.items ?? null;
  }

  /** The preference of a function, while the version is its current published one. Null otherwise. */
  private async locate(ref: FunctionRef): Promise<Located | null> {
    const [row] = await this.deps.db.query<{ project_id: string; project: string; segment: string; key: string; state: string; current_version: number | null }>(
      `SELECT s.project_id, j.key AS project, s.key AS segment, p.key, p.state, p.current_version
         FROM preference p JOIN segment s ON s.id = p.segment_id JOIN project j ON j.id = s.project_id WHERE p.id = ?`,
      [ref.preferenceId],
    );
    if (row === undefined || row.current_version !== ref.version || (row.state !== "public" && row.state !== "deprecated")) return null;
    const version = await loadVersion(this.deps.db, ref.preferenceId, ref.version);
    if (version === null) return null;
    return { projectId: row.project_id, project: row.project, segment: row.segment, key: row.key, definition: version.definition };
  }
}

function keyOf(ref: FunctionRef): string {
  return `${ref.preferenceId}:${ref.version}:${ref.kind}`;
}
