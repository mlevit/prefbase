import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { createApi, DryRunDone, type Api } from "./client.js";
import { readText, type Command, type Context, type Flag } from "./command.js";
import { adminCommands } from "./commands/admin.js";
import { backupCommand } from "./commands/backup.js";
import { definitionCommands } from "./commands/definition.js";
import { migrationCommands } from "./commands/migrations.js";
import { prefCommands } from "./commands/prefs.js";
import { valueCommands } from "./commands/values.js";
import { CliError, EXIT, usage, type ExitCode } from "./errors.js";
import { Output, type Io } from "./output.js";

export const COMMANDS: Command[] = [...adminCommands, ...prefCommands, ...valueCommands, ...definitionCommands, ...migrationCommands, backupCommand];

/** The sections of the root help, in order. Every command is in one. */
const SECTIONS: [string, string[]][] = [
  ["Projects and segments", ["projects list", "projects create", "projects update", "projects retire", "projects delete", "segments list", "segments create", "segments update", "segments rename", "segments retire", "segments restore"]],
  ["Preferences", ["prefs list", "prefs show", "prefs create", "prefs edit", "prefs discard", "prefs refresh", "prefs test", "revision show", "revision publish", "revision discard"]],
  ["Lifecycle", ["publish", "deprecate", "retire", "restore", "rename", "aliases list", "aliases remove", "usage", "purge-retired"]],
  ["Definition files in git", ["export", "diff", "apply"]],
  ["Stored values of a changed preference", ["migrate", "migrations", "migration undo", "replace"]],
  ["Values and users", ["values get", "values set", "values unset", "users list"]],
  ["Tokens and audit", ["tokens list", "tokens create", "tokens revoke", "audit"]],
  ["On the database host", ["backup"]],
];

const GLOBAL: Record<string, Flag> = {
  json: { type: "boolean", help: "Print the answer as one JSON document on stdout: the server's own JSON where there is one. A failure prints its error body there." },
  url: { type: "string", value: "<url>", help: "The server's base URL, such as http://127.0.0.1:8841. Default: PREFBASE_URL." },
  "token-file": { type: "string", value: "<file>", help: "Read the admin token from this file, or from stdin with -. Default: PREFBASE_ADMIN_TOKEN." },
  help: { type: "boolean", help: "Show the help of the command." },
};
const LOCAL_GLOBAL = new Set(["json", "help"]);
const DRY_RUN: Flag = { type: "boolean", help: "Change nothing, and print what the command would do. apply and purge-retired print the server's preview." };

const BY_NAME = new Map(COMMANDS.map((c) => [c.name, c]));
const GROUPS = new Set(COMMANDS.filter((c) => c.name.includes(" ")).map((c) => c.name.split(" ")[0] ?? ""));
// Every flag that takes a value, so the command lookup can skip the value.
const VALUE_FLAGS = new Set([...Object.entries(GLOBAL), ...COMMANDS.flatMap((c) => Object.entries(c.flags ?? {}))].filter(([, f]) => f.type === "string").map(([n]) => n));

/** A token on the command line shows in `ps` and in the shell history, so the CLI refuses one. It never echoes it. */
function refuseTokenArguments(argv: string[]): void {
  const hint = "set PREFBASE_ADMIN_TOKEN, or put the token in a file and pass --token-file <file>";
  for (const a of argv) {
    if (a === "--token" || a.startsWith("--token=")) throw usage("the CLI takes no --token flag, because a token on the command line shows in ps and in the shell history", hint);
    if (/pb[ap]_[A-Za-z0-9_-]{40,}/.test(a)) throw usage("an argument looks like a Prefbase token. A token on the command line shows in ps and in the shell history", hint);
  }
}

/** Finds the command in argv: two words (`projects list`) or one (`apply`). Flags may come before it. */
function findCommand(argv: string[]): { command: Command; rest: string[] } | { group: string | undefined } {
  const words: { word: string; index: number }[] = [];
  for (let i = 0; i < argv.length && words.length < 2; i++) {
    const a = argv[i] ?? "";
    if (a === "--") break;
    if (a.startsWith("-")) {
      if (!a.includes("=") && VALUE_FLAGS.has(a.replace(/^--?/, ""))) i++;
      continue;
    }
    words.push({ word: a, index: i });
  }
  const [w0, w1] = words;
  if (w0 === undefined) return { group: undefined };
  const drop = (n: number) => {
    const gone = new Set(words.slice(0, n).map((w) => w.index));
    return argv.filter((_, i) => !gone.has(i));
  };
  const two = w1 !== undefined ? BY_NAME.get(`${w0.word} ${w1.word}`) : undefined;
  if (two !== undefined) return { command: two, rest: drop(2) };
  const one = BY_NAME.get(w0.word);
  if (one !== undefined) return { command: one, rest: drop(1) };
  if (GROUPS.has(w0.word)) return { group: w0.word };
  throw usage(`unknown command: ${w0.word}`, "run prefbase --help to list the commands");
}

function flagLines(flags: Record<string, Flag>): string[] {
  const rows = Object.entries(flags).map(([n, f]) => [`${n === "help" ? "-h, " : ""}--${n}${f.value !== undefined ? ` ${f.value}` : ""}`, f.help] as const);
  const width = Math.max(...rows.map(([l]) => l.length));
  return rows.map(([l, h]) => `  ${l.padEnd(width)}  ${h}`);
}

export function usageLine(c: Command): string {
  if (c.usage !== undefined) return c.usage;
  const parts = [c.name, ...(c.args ?? []).map((a) => `<${a}>`), ...(c.optional ?? []).map((a) => `[<${a}>]`), ...(c.rest !== undefined ? [`<${c.rest}> [...]`] : [])];
  return `${parts.join(" ")}${Object.keys(c.flags ?? {}).length > 0 || c.write === true ? " [flags]" : ""}`;
}

/** The flags a command's help shows. A local command accepts --url and --token-file too, and ignores them. */
function flagsOf(c: Command, forHelp: boolean): Record<string, Flag> {
  const global = c.local === true && forHelp ? Object.fromEntries(Object.entries(GLOBAL).filter(([n]) => LOCAL_GLOBAL.has(n))) : GLOBAL;
  return { ...c.flags, ...(c.write === true ? { "dry-run": DRY_RUN } : {}), ...global };
}

export function commandHelp(c: Command): string {
  return [`Usage: prefbase ${usageLine(c)}`, "", ...c.help.flatMap((p) => [p, ""]), "Flags:", ...flagLines(flagsOf(c, true))].join("\n");
}

export function rootHelp(group?: string): string {
  const sections = SECTIONS.map(([title, names]) => [title, names.filter((n) => group === undefined || n.startsWith(`${group} `))] as const).filter(([, n]) => n.length > 0);
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  return [
    "prefbase: the command line of a Prefbase server.",
    "",
    `Usage: prefbase ${group ?? "<command>"}${group !== undefined ? " <command>" : ""} [arguments] [flags]`,
    "",
    ...sections.flatMap(([title, names]) => [`${title}:`, ...names.map((n) => `  ${n.padEnd(width)}  ${BY_NAME.get(n)?.summary ?? ""}`), ""]),
    "Flags of every command:",
    ...flagLines({ ...GLOBAL, "dry-run": { ...DRY_RUN, help: `On each command that changes something. ${DRY_RUN.help}` } }),
    "",
    "Environment:",
    "  PREFBASE_URL           The server's base URL. There is no default, so the CLI never talks to a server you did not name.",
    "  PREFBASE_ADMIN_TOKEN   An admin token (pba_...). Make one in the admin UI. The CLI refuses a token on the command line.",
    "  PREFBASE_DATABASE_URL  backup only: the database, as the server has it.",
    "",
    "Exit codes: 0 done, 1 error, 2 usage, 3 refused or invalid, 4 not found, 5 exists.",
    "The CLI asks no questions and prints no colour. Run prefbase <command> --help for its arguments and flags.",
  ].join("\n");
}

/** Runs one command line and returns its exit code. It never calls process.exit, so the output is never cut off. */
export async function run(argv: string[], io: Io): Promise<ExitCode> {
  const out = new Output(io, argv.includes("--json"));
  try {
    refuseTokenArguments(argv);
    const found = findCommand(argv);
    if (!("command" in found)) {
      const help = argv.includes("--help") || argv.includes("-h") || (found.group === undefined && argv.length === 0);
      if (!help) throw usage(found.group === undefined ? "no command given" : `${found.group} needs a command`, `run prefbase ${found.group ?? ""}${found.group !== undefined ? " " : ""}--help to list them`);
      out.raw(`${rootHelp(found.group)}\n`);
      return EXIT.done;
    }
    const { command, rest } = found;
    const flags = flagsOf(command, false);
    const options: ParseArgsOptionsConfig = Object.fromEntries(
      Object.entries(flags).map(([n, f]) => [n, { type: f.type, ...(f.multiple === true ? { multiple: true } : {}), ...(n === "help" ? { short: "h" } : {}) }]),
    );
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({ args: rest, options, strict: true, allowPositionals: true });
    } catch (err) {
      throw usage((err as Error).message, `run prefbase ${command.name} --help`);
    }
    const values = parsed.values as Context["flags"];
    if (values.help === true) {
      out.raw(`${commandHelp(command)}\n`);
      return EXIT.done;
    }

    const positionals = parsed.positionals;
    const required = command.args ?? [];
    const optional = command.optional ?? [];
    const max = command.rest !== undefined ? Infinity : required.length + optional.length;
    const min = required.length + (command.rest !== undefined ? 1 : 0);
    if (positionals.length < min || positionals.length > max) {
      throw usage(`wrong number of arguments for ${command.name}`, `usage: prefbase ${usageLine(command)}`);
    }
    const args: Context["args"] = {};
    [...required, ...optional].forEach((name, i) => (args[name] = positionals[i]));
    const stdin = { used: false };

    let api: Api | undefined;
    if (command.local !== true) {
      const url = (typeof values.url === "string" ? values.url : undefined) ?? io.env.PREFBASE_URL ?? "";
      if (url === "") throw usage("no server URL", "set PREFBASE_URL, or pass --url, such as --url http://127.0.0.1:8841");
      if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw usage("the server URL is not an http or https URL", "give the base URL, such as http://127.0.0.1:8841");
      const file = typeof values["token-file"] === "string" ? values["token-file"] : undefined;
      const token = (file !== undefined ? await readText(io, file, stdin) : (io.env.PREFBASE_ADMIN_TOKEN ?? "")).trim();
      if (token === "") throw usage("no admin token", "set PREFBASE_ADMIN_TOKEN, or pass --token-file <file>. Make an admin token in the admin UI");
      out.secret(token);
      api = createApi({
        baseUrl: url.replace(/\/+$/, ""),
        token,
        dryRun: values["dry-run"] === true,
        onDryRun: (request) =>
          out.result({ dryRun: true, request }, () => [
            `Dry run: nothing was sent. The request would be:`,
            `  ${request.method} ${request.path}`,
            ...(request.body !== undefined ? [`  ${JSON.stringify(request.body)}`] : []),
          ]),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      });
    }

    await command.run({
      args,
      rest: positionals.slice(required.length + optional.length),
      flags: values,
      out,
      dryRun: values["dry-run"] === true,
      io,
      api: () => {
        if (api === undefined) throw new Error(`${command.name} runs locally and has no server`);
        return api;
      },
      readInput: (path) => readText(io, path, stdin),
    });
    return EXIT.done;
  } catch (err) {
    if (err instanceof DryRunDone) return EXIT.done;
    if (err instanceof CliError) {
      out.error(err);
      return err.exit;
    }
    out.error(new CliError(EXIT.error, { error: `unexpected error: ${err instanceof Error ? err.message : String(err)}`, code: "unexpected", hint: "this is a bug in the CLI. Run the command again with --json and report the output" }));
    return EXIT.error;
  }
}
