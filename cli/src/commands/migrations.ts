import { arg, parseJson, str, timeFlag, type Command, type Context } from "../command.js";
import { usage } from "../errors.js";
import { compact, table, time } from "../output.js";
import { prefPath } from "./prefs.js";

export interface Counts {
  total: number;
  converted: number;
  unchanged: number;
  defaulted: number;
  dropped: number;
  failed: number;
  skipped?: number;
}
export interface Sample {
  before: string;
  after: string;
  outcome: string;
}
interface Plan {
  dryRun: boolean;
  key: string;
  fromVersion: number;
  toVersion: number;
  converter: Record<string, unknown>;
  counts: Counts;
  samples: Sample[];
  planHash: string;
  runId?: string;
  definitionVersion?: number;
}
interface Undo {
  dryRun: boolean;
  key: string;
  runId: string;
  fromVersion: number;
  toVersion: number;
  restoresVersion: number;
  counts: { restored: number; kept: number };
  expiresAt: number;
  planHash: string;
  definitionVersion?: number;
}
interface Replaced {
  dryRun: boolean;
  from: { segment: string; key: string };
  to: { segment: string; key: string };
  converter: Record<string, unknown>;
  sunsetAt: number;
  counts: Counts;
  samples: Sample[];
  planHash: string;
  runId?: string;
  definitionVersion?: number;
}
interface Run {
  id: string;
  kind: string;
  state: string;
  fromVersion: number;
  toVersion: number;
  counts: { converted: number; defaulted: number; dropped: number; failed: number };
  replacedBy: { segment: string; key: string } | null;
  startedAt: number;
  undoUntil: number | null;
}

const ADDRESS = ["project", "segment", "key"];
const CONFIRM = { type: "string", value: "<hash>", help: "The plan hash of the dry run. Without it, nothing changes." } as const;
const CONVERTER = {
  type: "string",
  value: "<json|@file>",
  help: 'The converter, as a JSON object such as \'{"kind":"parse","onFail":"default"}\', or @file to read it from a file. The kinds are parse, format, wrap, first, map, clamp, truncate and default.',
} as const;

/** The counts of a dry run or a run, in one line. */
export function countsText(n: Counts): string {
  const skipped = n.skipped !== undefined ? `, ${n.skipped} skipped` : "";
  return `${n.total} stored value${n.total === 1 ? "" : "s"}: ${n.converted} converted, ${n.unchanged} unchanged, ${n.defaulted} defaulted, ${n.dropped} dropped, ${n.failed} failed${skipped}`;
}

/** The samples of a dry run, one line each. The server sends the stored value and what a reader gets, never a user id. */
export function sampleLines(samples: Sample[], indent: string): string[] {
  return samples.map((s) => `${indent}${s.outcome}: ${s.before} -> ${s.after}`);
}

/** A word of a command line that the shell passes on as it is: quoted when it holds anything but plain characters. */
function shellWord(text: string): string {
  return /^[A-Za-z0-9_./:@=+-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * The converter flag: JSON, or @file for a file (@- for stdin). A converter that does not fit the change is the server's
 * `invalid_converter`, with the kinds that fit in its hint.
 */
async function converterFlag(c: Context): Promise<Record<string, unknown> | undefined> {
  const text = str(c, "converter");
  if (text === undefined) return undefined;
  const fromFile = text.startsWith("@");
  const v = parseJson(fromFile ? await c.readInput(text.slice(1)) : text, fromFile ? `the converter file ${text.slice(1)}` : "--converter");
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw usage("a converter must be a JSON object", `for example --converter '{"kind":"parse","onFail":"default"}'`);
  return v as Record<string, unknown>;
}

/** A hash-gated call. Without --confirm (or with --dry-run) it is the server's own dry run. Otherwise it is the real run. */
async function gated<T>(c: Context, path: string, body: Record<string, unknown>): Promise<T> {
  const confirm = str(c, "confirm");
  return confirm !== undefined && !c.dryRun ? c.api().send<T>("POST", path, { ...body, confirm }) : c.api().preview<T>("POST", path, body);
}

const failedLine = (n: number): string =>
  `Warning: ${n} stored value${n === 1 ? "" : "s"} cannot be converted, and the converter's onFail is abort. The real run refuses with convert_failed. Change the converter first.`;

export const migrationCommands: Command[] = [
  {
    name: "migrate",
    summary: "Migrate stored values to the pending revision: a dry run first, then --confirm.",
    usage: "migrate <project> <segment> <key> [--converter <json|@file>] [--confirm <hash>] [--dry-run]",
    args: ADDRESS,
    help: [
      "Convert the stored values of a preference to its pending revision, then publish the revision. Make the revision first with prefbase prefs edit. A migrating change cannot publish any other way.",
      "Without --confirm, it is a dry run. The server converts every stored value in memory. It prints the converter, the counts (converted, unchanged, defaulted, dropped, failed), up to three samples and the plan hash. Nothing changes.",
      "To migrate, run it again with --confirm <hash> and the same --converter. The server refuses a hash that no longer matches the stored values (plan_changed, exit 3). While the run goes, a write of the preference gets 409 migration_in_progress.",
      "Without --converter, the converter that the pending revision holds is used. If it holds none, the server refuses with invalid_converter and names the kinds that fit. onFail says what happens to a value that cannot convert. With default, the reader gets the new default. With drop, the failing items or the value go. With abort, the real run refuses with convert_failed.",
      "A dry run that counts failed values still exits 0. Read failed in the counts. A preference with function source needs an admin token with the functions scope for the real run, or the admin UI (function_needs_session). The dry run works with any admin token.",
      "After a run, prefbase migration undo puts the old values back within 30 days.",
    ],
    flags: { converter: CONVERTER, confirm: CONFIRM },
    write: true,
    async run(c) {
      const converter = await converterFlag(c);
      const plan = await gated<Plan>(c, prefPath(c, "revision", "migrate"), converter !== undefined ? { converter } : {});
      const where = `${arg(c, "segment")}/${plan.key}`;
      c.out.result(plan, () => {
        const body = [`  converter: ${compact(plan.converter)}`, `  ${countsText(plan.counts)}`, ...(plan.samples.length > 0 ? ["  samples:", ...sampleLines(plan.samples, "    ")] : [])];
        if (!plan.dryRun) {
          return [
            `Migrated ${where} from version ${plan.fromVersion} to ${plan.toVersion}. definition_version is now ${plan.definitionVersion ?? "?"}.`,
            ...body,
            `  run: ${plan.runId ?? "?"}`,
            `Undo it within 30 days: prefbase migration undo ${ADDRESS.map((a) => arg(c, a)).join(" ")}`,
          ];
        }
        const again = ["prefbase migrate", ...ADDRESS.map((a) => arg(c, a)), "--converter", shellWord(JSON.stringify(plan.converter)), "--confirm", plan.planHash].join(" ");
        return [
          `Migration of ${where} from version ${plan.fromVersion} to ${plan.toVersion}. Dry run: nothing changed.`,
          ...body,
          `  plan_hash: ${plan.planHash}`,
          plan.counts.failed > 0 ? failedLine(plan.counts.failed) : `To migrate, run: ${again}`,
        ];
      });
    },
  },
  {
    name: "migrations",
    summary: "List the migration and replace runs of a preference.",
    args: ADDRESS,
    help: ["List the migration and replace runs of a preference, the newest first, with their state and counts. A done in-place run shows until when its undo copies last. --json prints the server's answer."],
    async run(c) {
      const r = await c.api().get<{ migrations: Run[] }>(prefPath(c, "migrations"));
      c.out.result(r, () =>
        r.migrations.length === 0
          ? "No migrations."
          : table(
              ["STARTED", "KIND", "STATE", "VERSIONS", "CONVERTED", "DEFAULTED", "DROPPED", "FAILED", "UNDO UNTIL", "REPLACED BY", "RUN"],
              r.migrations.map((m) => [
                time(m.startedAt),
                m.kind,
                m.state,
                `${m.fromVersion} -> ${m.toVersion}`,
                String(m.counts.converted),
                String(m.counts.defaulted),
                String(m.counts.dropped),
                String(m.counts.failed),
                time(m.undoUntil),
                m.replacedBy === null ? "-" : `${m.replacedBy.segment}/${m.replacedBy.key}`,
                m.id,
              ]),
            ),
      );
    },
  },
  {
    name: "migration undo",
    summary: "Undo the latest migration within 30 days: a dry run first, then --confirm.",
    usage: "migration undo <project> <segment> <key> [--confirm <hash>] [--dry-run]",
    args: ADDRESS,
    help: [
      "Undo the latest done in-place migration of a preference. The old definition is published again as a new version, because versions only go forward. The old values come back.",
      "A value that a write changed after the migration stays as it is. The dry run counts it as kept.",
      "Without --confirm, it is a dry run that prints the counts and the plan hash. Run it again with --confirm <hash> to undo.",
      "The server refuses after 30 days (undo_expired), after a newer publish (migration_not_undoable), while a revision is pending (revision_pending) and when no migration exists (migration_not_found). A replace has no undo. Restore the old preference to public to stop its forward sync.",
    ],
    flags: { confirm: CONFIRM },
    write: true,
    async run(c) {
      const plan = await gated<Undo>(c, prefPath(c, "migration", "undo"), {});
      const where = `${arg(c, "segment")}/${plan.key}`;
      c.out.result(plan, () => {
        const body = [
          `  run: ${plan.runId}`,
          `  version ${plan.fromVersion} serves now. The undo publishes the definition of version ${plan.restoresVersion} again as version ${plan.toVersion}.`,
          `  ${plan.counts.restored} stored value${plan.counts.restored === 1 ? "" : "s"} come back, ${plan.counts.kept} stay because a write changed them after the migration.`,
        ];
        if (!plan.dryRun) return [`Undid the migration of ${where}. definition_version is now ${plan.definitionVersion ?? "?"}.`, ...body];
        return [
          `Undo of the migration of ${where}. Dry run: nothing changed.`,
          ...body,
          `  the undo copies expire ${time(plan.expiresAt)}`,
          `  plan_hash: ${plan.planHash}`,
          `To undo it, run: prefbase migration undo ${ADDRESS.map((a) => arg(c, a)).join(" ")} --confirm ${plan.planHash}`,
        ];
      });
    },
  },
  {
    name: "replace",
    summary: "Replace a preference by another one, with a forward sync: a dry run first, then --confirm.",
    usage: "replace <project> <segment> <key> --by <segment>/<key> --sunset <time> [--converter <json|@file>] [--confirm <hash>] [--dry-run]",
    args: ADDRESS,
    help: [
      "Let another public preference take over from this one. Both must be public and in segments of the same scope. The new one is made first and published, like any preference.",
      "The converter copies each stored value of this preference to the new one, for each owner that has no value of the new one yet. A value that the new one already has is never overwritten. Without --converter, a value that fits is kept and the others are dropped.",
      "This preference is then deprecated with the new one as replacedBy and --sunset as its planned retirement. Until it is retired, each write of its key also writes the new key, converted. The sync never runs backward. A sunset date retires nothing by itself.",
      "Without --confirm, it is a dry run that prints the converter, the counts (skipped are the owners that have a value of the new preference), up to three samples and the plan hash. Run it again with --confirm <hash> and the same --by, --sunset and --converter. The hash covers all three.",
      "--by is <segment>/<key>, or only <key> for the same segment. A replace has no undo.",
    ],
    flags: {
      by: { type: "string", value: "<segment>/<key>", help: "The preference that takes over, in the same project. A bare key means the same segment. Required." },
      sunset: { type: "string", value: "<time>", help: "The planned retirement of this preference: milliseconds, or a time such as 2027-01-31T00:00:00Z. It must be in the future. Required." },
      converter: CONVERTER,
      confirm: CONFIRM,
    },
    write: true,
    async run(c) {
      const by = str(c, "by");
      if (by === undefined || by === "") throw usage("replace needs --by", "name the preference that takes over, such as --by prefs/theme_v2");
      const parts = by.split("/");
      if (parts.length > 2 || parts.some((p) => p === "")) throw usage("--by must be <segment>/<key>, or <key>", "for example --by prefs/theme_v2");
      const to = parts.length === 2 ? { segment: parts[0] ?? "", key: parts[1] ?? "" } : { segment: arg(c, "segment"), key: parts[0] ?? "" };
      const sunsetAt = timeFlag(c, "sunset");
      if (sunsetAt === undefined) throw usage("replace needs --sunset", "give the planned retirement of the old preference, such as --sunset 2027-01-31T00:00:00Z");
      const converter = await converterFlag(c);
      const plan = await gated<Replaced>(c, prefPath(c, "replace"), { by: to, sunsetAt, ...(converter !== undefined ? { converter } : {}) });
      const [from, into] = [`${plan.from.segment}/${plan.from.key}`, `${plan.to.segment}/${plan.to.key}`];
      c.out.result(plan, () => {
        const body = [
          `  converter: ${compact(plan.converter)}`,
          `  sunset of ${from}: ${time(plan.sunsetAt)}`,
          `  ${countsText(plan.counts)}`,
          ...(plan.samples.length > 0 ? ["  samples:", ...sampleLines(plan.samples, "    ")] : []),
        ];
        if (!plan.dryRun) {
          return [`${from} is replaced by ${into}. It is deprecated, and each write of it also writes ${into}. definition_version is now ${plan.definitionVersion ?? "?"}.`, ...body, `  run: ${plan.runId ?? "?"}`];
        }
        const again = ["prefbase replace", ...ADDRESS.map((a) => arg(c, a)), "--by", into, "--sunset", String(plan.sunsetAt), "--converter", shellWord(JSON.stringify(plan.converter)), "--confirm", plan.planHash].join(" ");
        return [
          `Replace ${from} by ${into}. Dry run: nothing changed.`,
          ...body,
          `  plan_hash: ${plan.planHash}`,
          plan.counts.failed > 0 ? failedLine(plan.counts.failed) : `To replace it, run: ${again}`,
        ];
      });
    },
  },
];
