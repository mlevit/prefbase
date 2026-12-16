import { adminPath } from "../client.js";
import { arg, parseJson, str, timeFlag, type Command, type Context } from "../command.js";
import { CliError, EXIT, refused, usage } from "../errors.js";
import { describeFunction, holdsFunction, KINDS, statusLines, type FunctionStatus, type Kind } from "../functions.js";
import { compact, table, time } from "../output.js";

type Address = { segment: string; key: string };
interface Impact {
  stored: { users: number; project: number };
  failing: number;
  followingDefault: number;
  readers: string[];
}
interface Pending {
  key: string;
  version: number;
  changes: { field: string; before?: unknown; after?: unknown }[];
  class: string;
  reasons: string[];
  impact: Impact;
  /** A migrating change: the converter kinds that fit. */
  converters?: string[];
}
/** A draft after an edit in place: its version 1, changed. */
interface DraftEdited {
  key: string;
  state: string;
  version: number;
  changes: { field: string; before?: unknown; after?: unknown }[];
}
interface Discarded {
  segment: string;
  key: string;
  type: string;
  versions: number;
}
interface Detail {
  segment: string;
  scope: string;
  key: string;
  state: string;
  version: number;
  definition: Record<string, unknown>;
  deprecated: { since: number | null; sunset: number | null; replacedBy: Address | null } | null;
  retiredAt: number | null;
  pending: Pending | null;
  versions: { version: number; publishedAt: number | null; publishedBy: string | null; note: string | null }[];
  aliases: { key: string; endsAt: number | null }[];
  usage: { lastReadAt: number | null };
  /** The status of each function of the current version. Null without functions. */
  functions: Partial<Record<Kind, FunctionStatus>> | null;
}
interface Refreshed {
  kind: Kind;
  ok: boolean;
  error: { code: string } | null;
  durationMs: number;
  status: FunctionStatus;
}
/** The answer of a test run (`POST .../functions/test`). */
interface Tested {
  kind: Kind;
  ok: boolean;
  result?: unknown;
  error: { code: string; message: string; hint?: string } | null;
  logs: string[];
  fetches: { method: string; host: string; path: string; status: number | null; ms: number; bytes: number; error?: string; refused?: true }[];
  durationMs: number;
  cpuMs: number;
  sourceHash: string;
}

/** The console lines and the fetches of a test run, one per line. The server has replaced each env value already. */
function runLines(r: Tested): string[] {
  return [
    ...r.logs.map((l) => `  console: ${l}`),
    ...r.fetches.map(
      (f) => `  fetch: ${f.method} ${f.host}${f.path} ${f.refused === true ? "refused" : String(f.status ?? "no answer")} in ${f.ms} ms, ${f.bytes} bytes${f.error !== undefined ? `, ${f.error}` : ""}`,
    ),
  ];
}
interface Moved {
  key: string;
  state: string;
  definitionVersion: number;
}

const ADDRESS = ["project", "segment", "key"];

/** The admin path of one preference, from the arguments. */
export function prefPath(c: Context, ...more: string[]): string {
  return adminPath("projects", arg(c, "project"), "segments", arg(c, "segment"), "preferences", arg(c, "key"), ...more);
}

/** The lines of a preference's functions: each one's source hash, TTL and fallback, and what reads serve now. */
function functionLines(d: Detail): string[] {
  const defined = d.definition.functions;
  if (!holdsFunction(d.definition)) return [];
  const lines = ["  functions:"];
  for (const kind of KINDS) {
    const spec = (defined as Record<string, unknown>)[kind];
    if (spec === undefined || spec === null) continue;
    lines.push(`    ${kind}: ${describeFunction(spec, d.definition)}`);
    const status = d.functions?.[kind];
    if (status !== undefined) lines.push(...statusLines(status, "      "));
  }
  // Only a read starts a run, and reads serve public and deprecated preferences only.
  if (d.state === "draft" || d.state === "retired") lines.push(`    no run starts: reads do not serve a ${d.state} preference`);
  return lines;
}

/** The lines that describe a pending revision: its changes, class, reasons and impact. */
export function pendingLines(p: Pending, where: string): string[] {
  const i = p.impact;
  return [
    `Pending revision of ${where}: version ${p.version}, class ${p.class}.`,
    ...p.changes.map((ch) => `  ${ch.field}: ${compact(ch.before)} -> ${compact(ch.after)}`),
    ...p.reasons.map((r) => `  ${r}`),
    ...(p.converters !== undefined && p.converters.length > 0 ? [`  converters that fit: ${p.converters.join(", ")}`] : []),
    `  impact: ${i.stored.users + i.stored.project} stored values, ${i.failing} fail the new definition, ${i.followingDefault} follow the default.`,
    `  readers in the last 30 days: ${i.readers.length === 0 ? "none" : i.readers.join(", ")}`,
  ];
}

/** What to do next with a pending revision. A migrating one cannot publish: it migrates the stored values, or it is discarded. */
function nextSteps(c: Context, p: Pending): string[] {
  const at = `${arg(c, "project")} ${arg(c, "segment")} ${arg(c, "key")}`;
  if (p.class === "migrating") {
    return [
      `A migrating change cannot publish. Migrate the stored values: prefbase migrate ${at} --converter '{"kind":"${p.converters?.[0] ?? "default"}"}'. Without --confirm it is a dry run.`,
      `The pending revision blocks other edits and applies of this preference. Discard it: prefbase revision discard ${at}`,
    ];
  }
  return [`Publish it: prefbase revision publish ${at}`, `Or discard it: prefbase revision discard ${at}`];
}

const DEFINITION_FLAGS = {
  type: { type: "string", value: "<type>", help: "int, double, string, bool, list or map." },
  default: { type: "string", value: "<json>", help: "The default as JSON, such as 14, true or '\"light\"'." },
  element: { type: "string", value: "<json>", help: 'list and map: the item type as JSON, such as \'{"type":"string"}\'.' },
  constraints: { type: "string", value: "<json>", help: 'enum, min, max, pattern, maxLength and maxItems as JSON, such as \'{"min":8,"max":40}\'.' },
  description: { type: "string", value: "<text>", help: "What the preference is for." },
  note: { type: "string", value: "<text>", help: "A note for the version history." },
} as const;

/** An object from a JSON flag, or a usage error. */
function objectFlag(c: Context, name: string, allowNull: boolean): Record<string, unknown> | null | undefined {
  const text = str(c, name);
  if (text === undefined) return undefined;
  const v = parseJson(text, `--${name}`);
  if (v === null && allowNull) return null;
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw usage(`--${name} must be a JSON object${allowNull ? " or null" : ""}`, `for example --${name} '{"type":"string"}'`);
  return v as Record<string, unknown>;
}

const prefs: Command[] = [
  {
    name: "prefs list",
    summary: "List a project's preferences, drafts and retired ones included.",
    args: ["project"],
    help: ["List the preferences of a project in every state, with their type and default. --json prints the preferences array of the project's definitions."],
    flags: { segment: { type: "string", value: "<segment>", help: "Only the preferences of this segment." } },
    async run(c) {
      const defs = await c.api().get<{ preferences: { segment: string; key: string; state: string; version: number; definition: Record<string, unknown> }[] }>(
        adminPath("projects", arg(c, "project"), "definitions"),
      );
      const seg = str(c, "segment");
      const rows = seg === undefined ? defs.preferences : defs.preferences.filter((p) => p.segment === seg);
      c.out.result(rows, () =>
        rows.length === 0
          ? "No preferences."
          : table(["PREFERENCE", "STATE", "VERSION", "TYPE", "DEFAULT"], rows.map((p) => [`${p.segment}/${p.key}`, p.state, String(p.version), String(p.definition.type), compact(p.definition.default)])),
      );
    },
  },
  {
    name: "prefs show",
    summary: "Show one preference: definition, state, versions, aliases and usage.",
    args: ADDRESS,
    help: [
      "Show one preference: its definition and state, the pending revision, the published versions, the live aliases and the last read.",
      "For an options or a default function it shows the source's SHA-256 (not the code), the TTL, the fallback, what reads serve now (the function's result or the fallback, and whether it is stale), the last run with its error, and when the next run is due. --json prints the server's answer, the source included.",
    ],
    async run(c) {
      const d = await c.api().get<Detail>(prefPath(c));
      c.out.result(d, () => {
        const def = d.definition;
        const lines = [`${d.segment}/${d.key}: ${d.state}, version ${d.version}, segment scope ${d.scope}`, `  type: ${String(def.type)}`];
        if (def.element !== undefined) lines.push(`  element: ${compact(def.element)}`);
        lines.push(`  nullable: ${def.nullable === true}`, `  default: ${compact(def.default)}`);
        if (def.constraints !== undefined) lines.push(`  constraints: ${compact(def.constraints)}`);
        if (typeof def.description === "string") lines.push(`  description: ${def.description}`);
        lines.push(...functionLines(d));
        if (d.deprecated !== null) {
          const by = d.deprecated.replacedBy;
          lines.push(`  deprecated: since ${time(d.deprecated.since)}, sunset ${time(d.deprecated.sunset)}, replaced by ${by === null ? "-" : `${by.segment}/${by.key}`}`);
        }
        if (d.retiredAt !== null) lines.push(`  retired: ${time(d.retiredAt)}`);
        if (d.pending !== null) lines.push(`  pending revision: version ${d.pending.version}, class ${d.pending.class}`);
        lines.push(`  versions: ${d.versions.map((v) => `${v.version}${v.publishedAt === null ? " (unpublished)" : ""}`).join(", ")}`);
        lines.push(`  aliases: ${d.aliases.length === 0 ? "none" : d.aliases.map((a) => `${a.key} (ends ${a.endsAt === null ? "never" : time(a.endsAt)})`).join(", ")}`);
        lines.push(`  last read: ${time(d.usage.lastReadAt)}`);
        return lines;
      });
    },
  },
  {
    name: "prefs create",
    summary: "Create a preference as a draft.",
    args: ADDRESS,
    help: [
      "Create a preference as a draft. Nothing serves a draft. Publish it with prefbase publish.",
      "Give --type and --default, or a whole definition with --definition. A flag replaces the same field of --definition. A definition with an options or a default function needs an admin token with the functions scope: the server refuses it for another token (exit 3, function_needs_session).",
    ],
    flags: {
      ...DEFINITION_FLAGS,
      nullable: { type: "boolean", help: "null is a valid value." },
      definition: { type: "string", value: "<json>", help: "The whole definition as a JSON object." },
    },
    write: true,
    async run(c) {
      const def: Record<string, unknown> = { ...(objectFlag(c, "definition", false) ?? {}) };
      if (str(c, "type") !== undefined) def.type = str(c, "type");
      const dflt = str(c, "default");
      if (dflt !== undefined) def.default = parseJson(dflt, "--default");
      if (c.flags.nullable === true) def.nullable = true;
      const element = objectFlag(c, "element", false);
      if (element) def.element = element;
      const constraints = objectFlag(c, "constraints", false);
      if (constraints) def.constraints = constraints;
      if (str(c, "description") !== undefined) def.description = str(c, "description");
      if (def.type === undefined || !("default" in def)) throw usage("a definition needs a type and a default", "give --type and --default, or --definition with both");
      const note = str(c, "note");
      const body = { key: arg(c, "key"), definition: def, ...(note !== undefined ? { note } : {}) };
      const made = await c.api().send<{ key: string; state: string }>("POST", adminPath("projects", arg(c, "project"), "segments", arg(c, "segment"), "preferences"), body);
      c.out.result(made, () => [`Created ${arg(c, "segment")}/${made.key} as a draft.`, `Publish it: prefbase publish ${arg(c, "project")} ${arg(c, "segment")} ${made.key}`]);
    },
  },
  {
    name: "prefs edit",
    summary: "Change a draft in place, or make a pending revision of a public or deprecated preference.",
    args: ADDRESS,
    help: [
      "Change a draft: it changes in place, with no revision and no new version, because nothing reads a draft. definition_version does not change. The answer lists the changed fields.",
      "Change a public or deprecated preference. This makes a pending revision: nothing serves it until you publish it with prefbase revision publish. The answer shows the change class (safe, widening or migrating) and how many stored values it touches.",
      "A flag replaces its field whole. Give every constraint the new version keeps. A migrating change cannot publish. Migrate its stored values with prefbase migrate, or discard it. The pending revision blocks other changes until then.",
      "A revision of a preference with an options or a default function holds the function source too, so it needs an admin token with the functions scope: the server refuses it for another token (exit 3, function_needs_session).",
    ],
    flags: {
      ...DEFINITION_FLAGS,
      element: { ...DEFINITION_FLAGS.element, help: `${DEFINITION_FLAGS.element.help} null removes it.` },
      constraints: { ...DEFINITION_FLAGS.constraints, help: `${DEFINITION_FLAGS.constraints.help} null removes them.` },
      nullable: { type: "string", value: "true|false", help: "Whether null is a valid value." },
      "no-description": { type: "boolean", help: "Remove the description." },
    },
    write: true,
    async run(c) {
      const patch: Record<string, unknown> = {};
      const type = str(c, "type");
      if (type !== undefined) patch.type = type;
      const dflt = str(c, "default");
      if (dflt !== undefined) patch.default = parseJson(dflt, "--default");
      const nullable = str(c, "nullable");
      if (nullable !== undefined) {
        if (nullable !== "true" && nullable !== "false") throw usage("--nullable must be true or false", "for example --nullable true");
        patch.nullable = nullable === "true";
      }
      const element = objectFlag(c, "element", true);
      if (element !== undefined) patch.element = element;
      const constraints = objectFlag(c, "constraints", true);
      if (constraints !== undefined) patch.constraints = constraints;
      if (str(c, "description") !== undefined && c.flags["no-description"] === true) throw usage("--description and --no-description exclude each other", "give one of them");
      if (str(c, "description") !== undefined) patch.description = str(c, "description");
      if (c.flags["no-description"] === true) patch.description = null;
      if (Object.keys(patch).length === 0) throw usage("nothing to change", "give at least one of --type, --default, --nullable, --element, --constraints, --description");
      const note = str(c, "note");
      const where = `${arg(c, "segment")}/${arg(c, "key")}`;
      // A draft is never served and takes no writes, so it changes in place: no revision, no new version. The state is a read,
      // so a dry run reads it too.
      const { state } = await c.api().get<Detail>(prefPath(c));
      if (state === "draft") {
        const d = await c.api().send<DraftEdited>("PATCH", prefPath(c), { patch, ...(note !== undefined ? { note } : {}) });
        c.out.result(d, () => [
          `Changed the draft ${where} in place. Nothing reads a draft yet, and definition_version did not change.`,
          ...d.changes.map((ch) => `  ${ch.field}: ${compact(ch.before)} -> ${compact(ch.after)}`),
          `Publish it: prefbase publish ${arg(c, "project")} ${arg(c, "segment")} ${arg(c, "key")}`,
          `Or discard it: prefbase prefs discard ${arg(c, "project")} ${arg(c, "segment")} ${arg(c, "key")} --confirm ${arg(c, "key")}`,
        ]);
        return;
      }
      const p = await c.api().send<Pending>("POST", prefPath(c, "revision"), { patch, ...(note !== undefined ? { note } : {}) });
      c.out.result(p, () => [...pendingLines(p, `${arg(c, "segment")}/${p.key}`), ...nextSteps(c, p)]);
    },
  },
  {
    name: "prefs discard",
    summary: "Discard a draft preference.",
    usage: "prefs discard <project> <segment> <key> [--confirm <key>]",
    args: ADDRESS,
    help: [
      "Discard a draft: delete it and its version in one transaction. A draft is never served, and it has no stored values, readers or usage, so nothing live changes. The key can be created again. There is no way back.",
      "Without --confirm, it is a preview: it shows the draft and deletes nothing. Run it again with --confirm <key> to delete. The server refuses a --confirm that is not the preference key (confirm_mismatch), a preference that is not a draft (not_draft), and a draft that another row points at (preference_in_use).",
      "To drop a pending revision of a public preference, use prefbase revision discard. To remove a public preference, deprecate and retire it.",
    ],
    flags: { confirm: { type: "string", value: "<key>", help: "The key of the preference, to confirm the discard. Without it, nothing is deleted." } },
    write: true,
    async run(c) {
      const where = `${arg(c, "segment")}/${arg(c, "key")}`;
      const confirm = str(c, "confirm");
      if (confirm !== undefined) {
        const gone = await c.api().send<Discarded>("DELETE", prefPath(c), { confirm });
        c.out.result(gone, () => `Discarded the draft ${gone.segment}/${gone.key} (${gone.type}, ${gone.versions} version row${gone.versions === 1 ? "" : "s"}).`);
        return;
      }
      // The preview is a read, so a dry run reads it too. The server decides what else refuses the delete.
      const d = await c.api().get<Detail>(prefPath(c));
      if (d.state !== "draft") {
        throw refused("not_draft", `${where} is ${d.state}, not a draft`, "only a draft can be discarded: a pending revision goes with prefbase revision discard, and a public preference is deprecated and then retired", { key: arg(c, "key") });
      }
      c.out.result({ segment: d.segment, key: d.key, state: d.state, type: d.definition.type, default: d.definition.default }, () => [
        `The draft ${where} (${String(d.definition.type)}, default ${compact(d.definition.default)}) would be discarded.`,
        "Nothing was discarded. There is no way back.",
        `To discard it, run again with: --confirm ${d.key}`,
      ]);
    },
  },
  {
    name: "prefs refresh",
    summary: "Run a preference's options or default function now.",
    usage: "prefs refresh <project> <segment> <key> --kind options|default [flags]",
    args: ADDRESS,
    help: [
      "Run the published options or default function of a public or deprecated preference now, and store its result. Reads serve the new result at once. It prints what reads serve now and the last run.",
      "A failed run keeps the last good result, or the fallback, and changes no stored value. The command then exits 1 with the code function_failed, and --json prints the error body with the server's answer in refresh.",
      "Any admin token may refresh: the function is code that someone allowed to publish functions published. To run code that is not published yet, use prefbase prefs test.",
    ],
    flags: { kind: { type: "string", value: "options|default", help: "Which function to run. Required." } },
    write: true,
    async run(c) {
      const kind = str(c, "kind");
      if (kind !== "options" && kind !== "default") throw usage("--kind must be options or default", "for example --kind options");
      const where = `${arg(c, "segment")}/${arg(c, "key")}`;
      const r = await c.api().send<Refreshed>("POST", prefPath(c, "functions", kind, "refresh"));
      if (!r.ok) {
        throw new CliError(EXIT.error, {
          error: `the ${kind} function of ${where} failed (${r.error?.code ?? "unknown"}): reads keep the last good result or the fallback`,
          code: "function_failed",
          hint: "test the function with prefbase prefs test, or in the admin UI, to see its error message, its console lines and its fetches",
          key: arg(c, "key"),
          refresh: r,
        });
      }
      c.out.result(r, () => [`Ran the ${kind} function of ${where} in ${r.durationMs} ms.`, ...statusLines(r.status, "  ")]);
    },
  },
  {
    name: "prefs test",
    summary: "Run options or default function code without saving it.",
    usage: "prefs test <project> <segment> <key> --kind options|default --source-file <path> [flags]",
    args: ADDRESS,
    help: [
      "Run function code for a preference without saving it, and check its result against the preference's newest saved definition: its pending revision, else its current version. The code runs on the server, with the server's network and env settings. The server writes an audit row with the code's SHA-256, never the code.",
      "It prints the checked result (the options with their labels, or the default), each console line, each fetch and the times. A run that fails exits 1 with the code function_failed, and --json prints the error body with the server's answer in test. With --json, a run that passes prints the server's answer.",
      "It needs an admin token with the functions scope. The server refuses another token with function_needs_session (exit 3). Make a scoped token in the admin UI, under Admin tokens.",
    ],
    flags: {
      kind: { type: "string", value: "options|default", help: "Which function the code is. Required." },
      "source-file": { type: "string", value: "<path>", help: "The code, which defines async function run(ctx): a file, or - for stdin. Required." },
    },
    write: true,
    async run(c) {
      const kind = str(c, "kind");
      if (kind !== "options" && kind !== "default") throw usage("--kind must be options or default", "for example --kind options");
      const file = str(c, "source-file");
      if (file === undefined) throw usage("--source-file is required", "give the file that holds the code, such as --source-file genres.js");
      const source = await c.readInput(file);
      const where = `${arg(c, "segment")}/${arg(c, "key")}`;
      const r = await c.api().send<Tested>("POST", prefPath(c, "functions", "test"), { kind, source });
      if (!r.ok) {
        if (!c.out.json && (r.logs.length > 0 || r.fetches.length > 0)) c.out.note(runLines(r).join("\n"));
        throw new CliError(EXIT.error, {
          error: `the ${kind} function code for ${where} failed (${r.error?.code ?? "unknown"}): ${r.error?.message ?? "no message"}`,
          code: "function_failed",
          hint: r.error?.hint ?? "read the console lines and the fetches, fix the code, and test it again",
          key: arg(c, "key"),
          test: r,
        });
      }
      c.out.result(r, () => [
        `Tested the ${kind} function code for ${where}: passed in ${r.durationMs} ms (${r.cpuMs} ms of CPU time). Nothing was saved.`,
        `  result: ${compact(r.result)}`,
        ...runLines(r),
        `  source sha256 ${r.sourceHash.slice(0, 12)}`,
      ]);
    },
  },
  {
    name: "revision show",
    summary: "Show the pending revision of a preference.",
    args: ADDRESS,
    help: ["Show the pending revision of a preference: its changes, its class and its impact on stored values."],
    async run(c) {
      const p = await c.api().get<Pending>(prefPath(c, "revision"));
      c.out.result(p, () => [...pendingLines(p, `${arg(c, "segment")}/${p.key}`), ...nextSteps(c, p)]);
    },
  },
  {
    name: "revision publish",
    summary: "Publish the pending revision of a preference.",
    args: ADDRESS,
    help: [
      "Publish the pending revision. A safe or widening change publishes at once, and definition_version goes up by one. The server refuses a migrating change with needs_migration, and its hint names the converters that fit. Migrate it with prefbase migrate instead.",
    ],
    write: true,
    async run(c) {
      const r = await c.api().send<{ key: string; version: number; class: string; definitionVersion: number }>("POST", prefPath(c, "revision", "publish"));
      c.out.result(r, () => `Published version ${r.version} of ${arg(c, "segment")}/${r.key} (${r.class}). definition_version is now ${r.definitionVersion}.`);
    },
  },
  {
    name: "revision discard",
    summary: "Discard the pending revision of a preference.",
    args: ADDRESS,
    help: ["Discard the pending revision. The live definition does not change."],
    write: true,
    async run(c) {
      await c.api().send("DELETE", prefPath(c, "revision"));
      c.out.result({ ok: true }, () => `Discarded the pending revision of ${arg(c, "segment")}/${arg(c, "key")}.`);
    },
  },
];

/** The answer of a move, in one line. */
function moved(c: Context, verb: string, m: Moved): void {
  c.out.result(m, () => `${verb} ${arg(c, "segment")}/${m.key}: now ${m.state}. definition_version is now ${m.definitionVersion}.`);
}

const moves: Command[] = [
  {
    name: "publish",
    summary: "Publish a draft preference.",
    args: ADDRESS,
    help: ["Publish a draft: it becomes public, apps can read it, and definition_version goes up by one. Only a draft can be published."],
    write: true,
    async run(c) {
      const r = await c.api().send<Moved & { version: number }>("POST", prefPath(c, "publish"));
      moved(c, "Published", r);
    },
  },
  {
    name: "deprecate",
    summary: "Deprecate a public preference.",
    args: ADDRESS,
    help: [
      "Deprecate a public preference. Apps still read and write it, and each read carries the deprecation. A sunset date retires nothing by itself.",
      "--replaced-by names the preference that takes over. This alone copies no value and forwards no write. To copy the values and forward each write of the old key, use prefbase replace.",
    ],
    flags: {
      sunset: { type: "string", value: "<time>", help: "The planned retirement: milliseconds, or a time such as 2027-01-31T00:00:00Z. It must be in the future." },
      "replaced-by": { type: "string", value: "<segment>/<key>", help: "The preference that replaces this one, in the same project." },
    },
    write: true,
    async run(c) {
      const sunset = timeFlag(c, "sunset");
      const by = str(c, "replaced-by");
      let replacedBy: Address | undefined;
      if (by !== undefined) {
        const parts = by.split("/");
        if (parts.length !== 2 || parts[0] === "" || parts[1] === "") throw usage("--replaced-by must be <segment>/<key>", "for example --replaced-by prefs/theme");
        replacedBy = { segment: parts[0] ?? "", key: parts[1] ?? "" };
      }
      const body = { to: "deprecated", ...(sunset !== undefined ? { sunsetAt: sunset } : {}), ...(replacedBy !== undefined ? { replacedBy } : {}) };
      moved(c, "Deprecated", await c.api().send<Moved>("POST", prefPath(c, "move"), body));
    },
  },
  {
    name: "retire",
    summary: "Retire a deprecated preference.",
    args: ADDRESS,
    help: ["Retire a deprecated preference. Apps no longer read it, and a write gets 410. The stored values stay, and a restore within 90 days brings it back."],
    write: true,
    async run(c) {
      moved(c, "Retired", await c.api().send<Moved>("POST", prefPath(c, "move"), { to: "retired" }));
    },
  },
  {
    name: "restore",
    summary: "Restore a deprecated or retired preference.",
    args: ADDRESS,
    help: [
      "Restore a preference one step. A deprecated preference goes back to public. A retired one goes back to deprecated, within 90 days of its retirement. The CLI reads the state first to choose the move.",
    ],
    write: true,
    async run(c) {
      const d = await c.api().get<Detail>(prefPath(c));
      const to = d.state === "retired" ? "deprecated" : d.state === "deprecated" ? "public" : undefined;
      if (to === undefined) {
        throw refused("invalid_transition", `${d.segment}/${d.key} is ${d.state}: only a deprecated or retired preference can be restored`, "restore moves deprecated to public, or retired to deprecated", {
          key: d.key,
        });
      }
      moved(c, "Restored", await c.api().send<Moved>("POST", prefPath(c, "move"), { to }));
    },
  },
  {
    name: "rename",
    summary: "Rename a preference. The old key stays as an alias.",
    args: [...ADDRESS, "new-key"],
    help: ["Rename a preference. The old key stays as an alias for reads and writes, until --ends-at or until you remove it. No stored value moves."],
    flags: { "ends-at": { type: "string", value: "<time>", help: "When the alias ends: milliseconds, or a time such as 2027-01-31T00:00:00Z. Default: never." } },
    write: true,
    async run(c) {
      const endsAt = timeFlag(c, "ends-at");
      const r = await c.api().send<{ key: string; alias: { key: string }; definitionVersion: number }>("POST", prefPath(c, "rename"), {
        newKey: arg(c, "new-key"),
        ...(endsAt !== undefined ? { endsAt } : {}),
      });
      c.out.result(r, () => `Renamed ${arg(c, "segment")}/${r.alias.key} to ${r.key}. The old key stays as an alias. definition_version is now ${r.definitionVersion}.`);
    },
  },
  {
    name: "aliases list",
    summary: "List the live aliases (old keys) of a preference.",
    args: ADDRESS,
    help: ["List the old keys that still reach a preference after a rename. --json prints the aliases array of the preference."],
    async run(c) {
      const d = await c.api().get<Detail>(prefPath(c));
      c.out.result(d.aliases, () => (d.aliases.length === 0 ? "No aliases." : table(["ALIAS", "ENDS"], d.aliases.map((a) => [a.key, a.endsAt === null ? "never" : time(a.endsAt)]))));
    },
  },
  {
    name: "aliases remove",
    summary: "Remove an alias of a preference.",
    args: [...ADDRESS, "old-key"],
    help: ["Remove an old key of a preference. An app that still uses the old key then gets unknown_preference."],
    write: true,
    async run(c) {
      await c.api().send("DELETE", prefPath(c, "aliases", arg(c, "old-key")));
      c.out.result({ ok: true }, () => `Removed the alias ${arg(c, "old-key")} of ${arg(c, "segment")}/${arg(c, "key")}.`);
    },
  },
];

export const prefCommands: Command[] = [...prefs, ...moves];
