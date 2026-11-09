import { writeFile } from "node:fs/promises";
import { adminPath } from "../client.js";
import { arg, str, type Command, type Context } from "../command.js";
import { CliError, EXIT, refused } from "../errors.js";
import { describeFunction, filePreferences, holdsFunction } from "../functions.js";
import { compact } from "../output.js";
import { countsText, sampleLines, type Counts, type Sample } from "./migrations.js";

interface PlanItem {
  target: "project" | "segment" | "preference";
  action: string;
  segment?: string;
  key?: string;
  scope?: string;
  state?: string;
  definition?: Record<string, unknown>;
  renamedFrom?: string;
  from?: string;
  to?: string;
  steps?: string[];
  class?: string;
  reasons?: string[];
  changes?: { field: string; before?: unknown; after?: unknown }[];
  impact?: { stored?: { users: number; project: number }; failing?: number; followingDefault?: number; readers?: string[] };
  converters?: string[];
  /** A migrating revise with a `migrate` block in the file: the migration's dry run. The apply runs it. */
  migration?: { fromVersion: number; toVersion: number; converter: Record<string, unknown>; counts: Counts; samples: Sample[] };
  note?: string;
  code?: string;
  error?: string;
  hint?: string;
}
interface Plan {
  project: string;
  definition_version: number;
  expected_definition_version: number;
  items: PlanItem[];
  summary: Record<string, number | boolean> & { changes: number; applicable: boolean };
  blocked: { segment?: string; key?: string; code: string; status: number; error: string; hint: string; expected?: string }[];
  plan_hash: string;
}
interface DefinitionFile {
  project: string;
  definition_version: number;
  segments: { key: string; preferences?: { key: string; type?: unknown }[] }[];
}

const PLAN_FLAGS = {
  prune: { type: "boolean", help: "Retire each published preference that the file leaves out." },
  "create-project": { type: "boolean", help: "Create the project when it does not exist." },
} as const;

/** The file, parsed, with its project. The server checks everything else, function source included. */
async function readDefinition(c: Context): Promise<DefinitionFile> {
  const path = arg(c, "file");
  const text = await c.readInput(path);
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw refused("invalid_file", `${path} is not JSON`, "give a definition file: prefbase export writes one");
  }
  const f = file as Partial<DefinitionFile>;
  if (typeof f !== "object" || f === null || typeof f.project !== "string") {
    throw refused("invalid_file", `${path} has no project key`, 'a definition file starts with { "project": "<key>", "definition_version": <n>, "segments": [...] }: prefbase export writes one');
  }
  return f as DefinitionFile;
}

/** The plan request body. The options are part of the plan hash, so a dry run and its confirm must send the same. */
function planBody(c: Context, file: DefinitionFile, force: boolean): Record<string, unknown> {
  return {
    definition: file,
    ...(c.flags.prune === true ? { prune: true } : {}),
    ...(force ? { force: true } : {}),
    ...(c.flags["create-project"] === true ? { createProject: true } : {}),
  };
}

function planPath(project: string, ...more: string[]): string {
  return adminPath("projects", project, "definition", ...more);
}

/**
 * One readable block per item that changes something. Unchanged items only count in the summary, except a preference
 * with functions whose item has a note: the server says there what it leaves to a person. `file` is the definition
 * file: it says which preferences have a function, and the type of each one for its fallback.
 */
export function planLines(plan: Plan, file: { segments?: unknown } = {}): string[] {
  const out = [`Plan for project ${plan.project}: the server is at definition_version ${plan.definition_version}, the file at ${plan.expected_definition_version}.`];
  const prefs = filePreferences(file);
  for (const it of plan.items) {
    const filePref = it.target === "preference" ? prefs.get(`${it.segment ?? ""}/${it.key ?? ""}`) : undefined;
    const hasFunctions = holdsFunction(filePref);
    if (it.action === "unchanged") {
      if (hasFunctions && it.note !== undefined) out.push(`  unchanged preference ${it.segment ?? ""}/${it.key ?? ""}: ${it.note}`);
      continue;
    }
    const where = it.target === "project" ? `project ${it.segment ?? ""}` : it.target === "segment" ? `segment ${it.segment ?? ""}` : `preference ${it.segment ?? ""}/${it.key ?? ""}`;
    let detail = "";
    if (it.action === "create" && it.target === "segment") detail = `scope ${it.scope ?? "?"}`;
    if (it.action === "create" && it.target === "preference") detail = `${it.state ?? "public"}, ${typeof it.definition?.type === "string" ? it.definition.type : "?"}`;
    if (it.action === "revise") detail = `class ${it.class ?? "?"}`;
    if (it.action === "move" || it.action === "retire") detail = `${it.from ?? "?"} -> ${it.to ?? "retired"} (${(it.steps ?? []).join(", ")})`;
    if (it.action === "rename") detail = `from ${it.renamedFrom ?? "?"}`;
    if (it.action === "refused") detail = `${it.code ?? "?"}: ${it.error ?? ""}`;
    out.push(`  ${it.action.padEnd(8)} ${where}${detail !== "" ? `: ${detail}` : ""}`);
    for (const ch of it.changes ?? []) {
      // A function shows as its source hash, TTL and fallback, never as its code. A revise item has no definition, so
      // the type of the fallback comes from the file.
      const show = ch.field.startsWith("functions.") ? (v: unknown) => (v === undefined ? "-" : describeFunction(v, it.definition ?? filePref)) : compact;
      out.push(`             ${ch.field}: ${show(ch.before)} -> ${show(ch.after)}`);
    }
    for (const r of it.reasons ?? []) out.push(`             ${r}`);
    if (it.note !== undefined && hasFunctions) out.push(`             note: ${it.note}`);
    const i = it.impact;
    if (i?.stored !== undefined) {
      out.push(
        `             impact: ${i.stored.users + i.stored.project} stored values, ${i.failing ?? 0} fail the new definition, ${i.followingDefault ?? 0} follow the default. Readers: ${(i.readers ?? []).join(", ") || "none"}`,
      );
    }
    if (it.converters !== undefined) out.push(`             converters that fit: ${it.converters.join(", ")}`);
    const m = it.migration;
    if (m !== undefined) {
      out.push(`             migrates the stored values from version ${m.fromVersion} to ${m.toVersion} with ${compact(m.converter)}`);
      out.push(`             ${countsText(m.counts)}`, ...sampleLines(m.samples, "               "));
    }
    if (it.action === "refused" && it.hint !== undefined) out.push(`             hint: ${it.hint}`);
  }
  const s = plan.summary;
  const counts = ["create", "revise", "move", "rename", "retire", "refused", "unchanged"].map((k) => `${String(s[k] ?? 0)} ${k}`);
  out.push(`Summary: ${counts.join(", ")}. ${s.changes} ${s.changes === 1 ? "change" : "changes"}.`);
  return out;
}

/** The refusal of a blocked plan: the code and hint of its first blocked item, and the whole list. Exit 3. */
function blockedError(plan: Plan): CliError {
  const first = plan.blocked[0];
  return refused(
    first?.code ?? "plan_blocked",
    `the plan is blocked: ${plan.blocked.length} item${plan.blocked.length === 1 ? "" : "s"} cannot apply, so nothing was applied`,
    first?.hint ?? "read the blocked items",
    { blocked: plan.blocked, ...(first?.key !== undefined ? { key: first.key } : {}) },
  );
}

/** Adds the CLI's own next step to the refusals that a flag of this command fixes. */
function withNext(err: unknown, file: string, project: string): unknown {
  if (!(err instanceof CliError)) return err;
  const next: Record<string, string> = {
    stale_definition: `run prefbase export ${project} --out <new file> to start from the server's version, put your change from ${file} in that file, and plan again. Or pass --force`,
    project_not_found: "pass --create-project to create the project from the file",
  };
  const n = next[err.body.code];
  if (n !== undefined) err.body.next = n;
  return err;
}

/** `--confirm` text that repeats the flags of this run, because the plan hash covers them. */
function confirmCommand(c: Context, hash: string): string {
  const flags = [c.flags.prune === true ? "--prune" : "", c.flags.force === true ? "--force" : "", c.flags["create-project"] === true ? "--create-project" : ""].filter((f) => f !== "");
  return ["prefbase apply", arg(c, "file"), ...flags, "--confirm", hash].join(" ");
}

export const definitionCommands: Command[] = [
  {
    name: "export",
    summary: "Export a project's definition as a file.",
    usage: "export <project> [--out <file>]",
    args: ["project"],
    help: [
      "Export a project's definition: every active segment and every preference in any state. The file is JSON with 2-space indents, ready for git. It carries the definition_version it came from, and apply uses that as a precondition.",
      "Without --out, it prints the file on stdout. With --out, it writes the file, and --json prints { written, project, definition_version }.",
      "A preference with an options or a default function carries it in functions: its source, its TTL and the options fallback. apply passes that source through unchanged. The SDKs read the fallback from the file when an app ships it as prefbase.json.",
    ],
    flags: { out: { type: "string", value: "<file>", help: "Write the file here instead of stdout. An existing file is replaced." } },
    async run(c) {
      const file = await c.api().get<DefinitionFile>(planPath(arg(c, "project")));
      const text = `${JSON.stringify(file, null, 2)}\n`;
      const out = str(c, "out");
      if (out === undefined) {
        c.out.raw(text);
        return;
      }
      try {
        await writeFile(out, text, "utf8");
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        throw new CliError(EXIT.error, { error: `cannot write ${out}${typeof code === "string" ? ` (${code})` : ""}`, code: "file_unwritable", hint: "check the path and its permissions" });
      }
      c.out.result({ written: out, project: file.project, definition_version: file.definition_version }, () => `Wrote ${out}: project ${file.project}, definition_version ${file.definition_version}.`);
    },
  },
  {
    name: "diff",
    summary: "Compare a definition file with the server.",
    usage: "diff <file> [--prune] [--create-project]",
    args: ["file"],
    help: [
      "Compare a definition file (or - for stdin) with its project on the server, and print what an apply would do: each change with its class and impact. It writes nothing. The file names its project.",
      "When the server's definition_version is past the file's, diff still compares and says so. apply then refuses the file without --force. diff exits 0 when it could compare, with or without differences: read summary.changes and summary.applicable in --json.",
      "A file with options or default functions: the plan shows each function by its source hash, never its code. For an admin token without the functions scope, the server's plan refuses each item that adds or changes function source (function_needs_session). Function source that the server has already passes through.",
    ],
    flags: PLAN_FLAGS,
    async run(c) {
      const file = await readDefinition(c);
      const api = c.api();
      let plan: Plan;
      let stale = false;
      try {
        plan = await api.preview<Plan>("POST", planPath(file.project, "plan"), planBody(c, file, false));
      } catch (err) {
        if (!(err instanceof CliError) || err.body.code !== "stale_definition") throw withNext(err, arg(c, "file"), file.project);
        stale = true;
        plan = await api.preview<Plan>("POST", planPath(file.project, "plan"), planBody(c, file, true));
      }
      c.out.result(plan, () => [
        ...planLines(plan, file),
        ...(stale ? [`The server is past the file's definition_version. apply refuses this file without --force. Export again to start from the server's version.`] : []),
        ...(!plan.summary.applicable ? ["The plan is blocked: apply would refuse it. The refused items say why."] : []),
      ]);
      if (stale) c.out.note("note: this diff was planned with force, because the file is stale.");
    },
  },
  {
    name: "apply",
    summary: "Apply a definition file: a dry run first, then --confirm.",
    usage: "apply <file> [--confirm <hash>] [--force] [--prune] [--create-project] [--dry-run]",
    args: ["file"],
    help: [
      "Apply a definition file (or - for stdin) to its project. It always plans first and prints each change with its class (safe, widening or migrating) and its impact. Without --confirm it stops there: that is the dry run. It prints the plan hash.",
      "To apply, run it again with --confirm <hash> and the same flags: the hash covers --prune, --force and --create-project. The CLI refuses a hash that is not the new plan's, so it never applies a plan you did not read.",
      "It refuses a file older than the server's definition_version (export first, or pass --force). Apply writes definitions only. The one exception is a migrating change.",
      'A migrating change needs a migrate block on its preference, such as "migrate": { "3": { "kind": "parse" } }. The number is the version that the server has now. The plan then shows the migration\'s counts and samples, and the apply runs it in the same transaction, with the same plan hash. A block for an older version is skipped, so a file applies twice without a second migration. Without a block, the plan is blocked with needs_migration (exit 3), and the hint says which block to add.',
      "Function source: apply sends the file as it is. An admin token without the functions scope cannot bring in new or changed function source: the server's plan refuses those items with function_needs_session, so apply exits 3 and applies nothing. Function source that the server has already passes through, so a file of a project with functions still applies. With the functions scope, apply creates a new preference with functions as a draft and saves a changed one as a pending revision: publish them with prefbase publish or prefbase revision publish.",
    ],
    flags: {
      confirm: { type: "string", value: "<hash>", help: "The plan hash from the dry run. Without it, nothing is applied." },
      force: { type: "boolean", help: "Plan even when the server's definition_version is past the file's." },
      ...PLAN_FLAGS,
    },
    write: true,
    async run(c) {
      const file = await readDefinition(c);
      const api = c.api();
      const body = planBody(c, file, c.flags.force === true);
      let plan: Plan;
      try {
        plan = await api.preview<Plan>("POST", planPath(file.project, "plan"), body);
      } catch (err) {
        throw withNext(err, arg(c, "file"), file.project);
      }
      const confirm = str(c, "confirm");
      const real = confirm !== undefined && !c.dryRun;
      const lines = () => planLines(plan, file);
      if (!plan.summary.applicable) {
        if (!c.out.json) c.out.note(lines().join("\n"));
        throw blockedError(plan);
      }
      if (plan.summary.changes === 0) {
        c.out.result(plan, () => [...lines(), "Nothing to apply: the server already matches the file."]);
        return;
      }
      if (!real) {
        c.out.result(plan, () => [...lines(), `plan_hash: ${plan.plan_hash}`, `Dry run: nothing was applied. To apply this plan, run: ${confirmCommand(c, plan.plan_hash)}`]);
        return;
      }
      if (confirm !== plan.plan_hash) {
        if (!c.out.json) c.out.note(lines().join("\n"));
        throw refused("plan_changed", "--confirm is not the hash of the plan as it is now: the file, the flags or the server changed since the dry run", "read the plan above, then run again with its plan_hash and the same flags", {
          plan_hash: plan.plan_hash,
        });
      }
      // The user's hash goes to the server, which plans again in its transaction and refuses with plan_changed on a race.
      const done = await api.send<{ project: string; plan_hash: string; definition_version: number; summary: Plan["summary"] }>("PUT", planPath(file.project), { ...body, plan_hash: confirm });
      c.out.result(done, () => [...lines(), `Applied plan ${done.plan_hash}. definition_version is now ${done.definition_version}. Export again before your next edit.`]);
    },
  },
];
