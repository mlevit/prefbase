import { adminPath } from "../client.js";
import { arg, int, parseJson, str, type Command, type Context } from "../command.js";
import { usage } from "../errors.js";
import { compact, table, time } from "../output.js";

interface Values {
  values: Record<string, unknown>;
  sources: Record<string, string>;
  meta: Record<string, { deprecated?: unknown; invalid_override?: boolean; alias_of?: string }>;
  revision: number;
  registered?: boolean;
  firstSeenAt?: number | null;
  lastSeenAt?: number | null;
}

/** The values path: a project-scope segment, or one user's user-scope segment with `--user`. */
function valuesPath(c: Context): string {
  const user = str(c, "user");
  const p = arg(c, "project");
  const s = arg(c, "segment");
  return user === undefined ? adminPath("projects", p, "segments", s, "values") : adminPath("projects", p, "users", user, "segments", s, "values");
}

function lines(v: Values): string[] {
  const keys = Object.keys(v.values).sort();
  const flags = (k: string) => {
    const m = v.meta[k];
    return [m?.alias_of !== undefined ? `alias of ${m.alias_of}` : "", m?.deprecated !== undefined ? "deprecated" : "", m?.invalid_override === true ? "stored value ignored: it no longer fits" : ""]
      .filter((x) => x !== "")
      .join(", ");
  };
  const out = keys.length === 0 ? ["No values."] : table(["KEY", "VALUE", "SOURCE", "NOTE"], keys.map((k) => [k, compact(v.values[k]), v.sources[k] ?? "", flags(k)]));
  out.push(`revision: ${v.revision}`);
  if (v.registered === false) out.push("This user is not registered: no app has read their values. These are the defaults, and a write gets user_not_found.");
  if (v.registered === true) out.push(`first seen: ${time(v.firstSeenAt)}, last seen: ${time(v.lastSeenAt)}`);
  return out;
}

const SCOPE_FLAGS = {
  user: { type: "string", value: "<id>", help: "A user's values of a user-scope segment. Leave it out for a project-scope segment." },
} as const;
const WRITE_FLAGS = {
  ...SCOPE_FLAGS,
  "if-revision": { type: "string", value: "<n>", help: "The revision of your last read. The server refuses the write when the segment has moved on." },
} as const;

/** The write body, with `ifRevision` when `--if-revision` is given. */
function write(c: Context, change: { set?: Record<string, unknown>; unset?: string[] }): Record<string, unknown> {
  const rev = int(c, "if-revision");
  return { ...change, ...(rev !== undefined ? { ifRevision: rev } : {}) };
}

export const valueCommands: Command[] = [
  {
    name: "values get",
    summary: "Show the values of a segment, with their sources.",
    args: ["project", "segment"],
    help: [
      "Show the values that apps read from a segment, and where each comes from: user, project or default. With --user, show one user's values of a user-scope segment.",
      "An admin read never registers a user and never counts as a read in usage.",
    ],
    flags: SCOPE_FLAGS,
    async run(c) {
      const v = await c.api().get<Values>(valuesPath(c));
      c.out.result(v, () => lines(v));
    },
  },
  {
    name: "values set",
    summary: "Set one or more values of a segment.",
    usage: "values set <project> <segment> <key>=<json> [<key>=<json> ...] [flags]",
    args: ["project", "segment"],
    rest: "key=json",
    help: [
      "Set values in one write. Each value is JSON: a string needs quotes, such as theme='\"dark\"'. The server checks each value against its definition and refuses the whole write when one does not fit.",
      "An admin write never creates a user: a user that no app has read gets user_not_found. The audit log records the keys. For a project-scope segment it also records the values.",
    ],
    flags: WRITE_FLAGS,
    write: true,
    async run(c) {
      const set: Record<string, unknown> = {};
      for (const pair of c.rest) {
        const at = pair.indexOf("=");
        if (at <= 0) throw usage(`"${pair}" is not <key>=<json>`, "for example theme='\"dark\"' or font_size=16");
        const key = pair.slice(0, at);
        if (key in set) throw usage(`${key} is set twice`, "give each key once");
        set[key] = parseJson(pair.slice(at + 1), `the value of ${key}`);
      }
      const v = await c.api().send<Values>("PATCH", valuesPath(c), write(c, { set }));
      c.out.result(v, () => lines(v));
    },
  },
  {
    name: "values unset",
    summary: "Reset one or more values to their defaults.",
    usage: "values unset <project> <segment> <key> [<key> ...] [flags]",
    args: ["project", "segment"],
    rest: "key",
    help: ["Remove the stored values of the keys, so their defaults apply again. It is one write."],
    flags: WRITE_FLAGS,
    write: true,
    async run(c) {
      const v = await c.api().send<Values>("PATCH", valuesPath(c), write(c, { unset: c.rest }));
      c.out.result(v, () => lines(v));
    },
  },
];
