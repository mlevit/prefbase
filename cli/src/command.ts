import { readFile } from "node:fs/promises";
import type { Api } from "./client.js";
import { CliError, EXIT, usage } from "./errors.js";
import type { Io, Output } from "./output.js";

/** A flag of one command. `value` names its value in the help, such as `<name>`. */
export interface Flag {
  type: "string" | "boolean";
  multiple?: boolean;
  value?: string;
  help: string;
}

/** What a command gets when it runs. */
export interface Context {
  /** The positional arguments, by the names in `Command.args` and `Command.optional`. */
  args: Record<string, string | undefined>;
  /** The positional arguments after those, for a command with `rest`. */
  rest: string[];
  flags: Record<string, string | boolean | string[] | undefined>;
  out: Output;
  dryRun: boolean;
  io: Io;
  /** The admin API. It throws a usage error when no URL or token is set, so a local command never needs one. */
  api(): Api;
  /** Reads a file, or stdin for `-`. */
  readInput(path: string): Promise<string>;
}

export interface Command {
  /** The words that name it, such as `projects list`. */
  name: string;
  /** One line for the list of commands. */
  summary: string;
  /** The usage after `prefbase `. Default: the name, the arguments and `[flags]`. */
  usage?: string;
  /** What it does, in short sentences. Each string is one paragraph. */
  help: string[];
  /** Required positional arguments, in order. */
  args?: string[];
  /** Optional positional arguments after them. */
  optional?: string[];
  /** The name of any further positional arguments (one or more). */
  rest?: string;
  flags?: Record<string, Flag>;
  /** It changes something on the server or on disk. It gets `--dry-run`. */
  write?: boolean;
  /** It runs on this host and needs no server, URL or token. */
  local?: boolean;
  run(c: Context): Promise<void>;
}

/** A flag's value as a string, or undefined. */
export function str(c: Context, name: string): string | undefined {
  const v = c.flags[name];
  return typeof v === "string" ? v : undefined;
}

/** A required positional argument. `run` checks the count, so this never misses. */
export function arg(c: Context, name: string): string {
  const v = c.args[name];
  if (v === undefined) throw usage(`the argument <${name}> is missing`, "run the command with --help to see its arguments");
  return v;
}

/** A whole number flag, or undefined. A bad value is a usage error. */
export function int(c: Context, name: string, min = 0): number | undefined {
  const v = str(c, name);
  if (v === undefined) return undefined;
  if (!/^-?\d+$/.test(v) || Number(v) < min) throw usage(`--${name} must be a whole number of at least ${min}`, `for example --${name} ${Math.max(min, 1)}`);
  return Number(v);
}

/** A JSON flag or argument. A value that does not parse is a usage error, and the message names where. */
export function parseJson(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw usage(`${where} is not JSON`, `write the value as JSON: a string needs quotes, such as '"dark"'. A number, true, false, null, a list or an object needs none`);
  }
}

/**
 * A time flag: milliseconds since the epoch, or an ISO 8601 date and time such as 2027-01-31T00:00:00Z. Undefined when
 * the flag is not given.
 */
export function timeFlag(c: Context, name: string): number | undefined {
  const v = str(c, name);
  if (v === undefined) return undefined;
  const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(ms)) throw usage(`--${name} is not a time`, `give milliseconds since the epoch, or a date and time such as 2027-01-31T00:00:00Z`);
  return ms;
}

/** Reads a file for a command. A file that cannot be read is exit 1. */
export async function readText(io: Io, path: string, stdinUsed: { used: boolean }): Promise<string> {
  if (path === "-") {
    if (stdinUsed.used) throw usage("stdin can feed only one input", "give the token or the file as a path, not both as -");
    stdinUsed.used = true;
    let text = "";
    for await (const chunk of io.stdin) text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    return text;
  }
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    throw new CliError(EXIT.error, { error: `cannot read ${path}${typeof code === "string" ? ` (${code})` : ""}`, code: "file_unreadable", hint: "check the path and its permissions" });
  }
}
