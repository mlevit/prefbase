import { adminPath, withQuery } from "../client.js";
import { arg, int, str, timeFlag, type Command, type Context } from "../command.js";
import { usage } from "../errors.js";
import { table, time } from "../output.js";

interface ProjectInfo {
  key: string;
  name: string;
  description: string | null;
  definitionVersion: number;
  state: string;
}
interface DeletePreview {
  key: string;
  name: string;
  state: string;
  removes: Record<string, number>;
  keeps: { audit: number };
  tokensUsedRecently: number;
}
interface DeleteResult {
  key: string;
  name: string;
  removed: Record<string, number>;
  kept: { audit: number };
}
interface SegmentRow {
  key: string;
  scope: string;
  position: number;
  description: string | null;
  state: string;
}
interface Token {
  id: string;
  name: string;
  scope: string;
  prefix: string;
  lastUsedAt: number | null;
  revokedAt: number | null;
  /** Admin tokens only: the functions scope. */
  functions?: boolean;
  token?: string;
}

/** The `description` of a project or segment update: `--description <text>`, `--no-description` or neither. */
function description(c: Context): { description?: string | null } {
  const text = str(c, "description");
  if (text !== undefined && c.flags["no-description"] === true) throw usage("--description and --no-description exclude each other", "give one of them");
  if (c.flags["no-description"] === true) return { description: null };
  return text !== undefined ? { description: text } : {};
}

const DESCRIPTION = {
  description: { type: "string", value: "<text>", help: "The new description." },
  "no-description": { type: "boolean", help: "Remove the description." },
} as const;

const project: Command[] = [
  {
    name: "projects list",
    summary: "List the projects.",
    help: ["List every project with its state and definition_version."],
    async run(c) {
      const rows = await c.api().get<ProjectInfo[]>(adminPath("projects"));
      c.out.result(rows, () =>
        rows.length === 0
          ? "No projects. Create one with: prefbase projects create <key>"
          : table(["KEY", "STATE", "VERSION", "NAME"], rows.map((p) => [p.key, p.state, String(p.definitionVersion), p.name])),
      );
    },
  },
  {
    name: "projects create",
    summary: "Create a project.",
    args: ["key"],
    help: ["Create a project. The key is 1 to 64 characters: lowercase letters, digits, '.', '_' or '-', starting with a letter."],
    flags: {
      name: { type: "string", value: "<name>", help: "The project's name, 1 to 200 characters. Default: the key." },
      description: { type: "string", value: "<text>", help: "The project's description." },
    },
    write: true,
    async run(c) {
      const key = arg(c, "key");
      const body = { key, name: str(c, "name") ?? key, ...(str(c, "description") !== undefined ? { description: str(c, "description") } : {}) };
      const made = await c.api().send<ProjectInfo>("POST", adminPath("projects"), body);
      c.out.result(made, () => `Created project ${made.key}.`);
    },
  },
  {
    name: "projects update",
    summary: "Change a project's name or description.",
    args: ["project"],
    help: ["Change the name or the description of a project. Give at least one flag."],
    flags: { name: { type: "string", value: "<name>", help: "The new name, 1 to 200 characters." }, ...DESCRIPTION },
    write: true,
    async run(c) {
      const body = { ...(str(c, "name") !== undefined ? { name: str(c, "name") } : {}), ...description(c) };
      if (Object.keys(body).length === 0) throw usage("nothing to change", "give --name, --description or --no-description");
      const p = await c.api().send<ProjectInfo>("PATCH", adminPath("projects", arg(c, "project")), body);
      c.out.result(p, () => `Updated project ${p.key}.`);
    },
  },
  {
    name: "projects retire",
    summary: "Retire a project. There is no way back.",
    args: ["project"],
    help: [
      "Retire a project. Retire every preference in it first. A retired project takes no new segment, no new preference and no definition file. There is no project restore.",
    ],
    write: true,
    async run(c) {
      const p = await c.api().send<ProjectInfo>("POST", adminPath("projects", arg(c, "project"), "retire"));
      c.out.result(p, () => `Retired project ${p.key}.`);
    },
  },
  {
    name: "projects delete",
    summary: "Delete a project and all its data. There is no way back.",
    usage: "projects delete <project> [--confirm <project key>]",
    args: ["project"],
    help: [
      "Delete a project, active or retired, with its segments, preferences, users, values and tokens, in one transaction. The audit rows stay, with no project. There is no way back.",
      "Without --confirm, it is a preview: the server counts what a delete would remove, and says how many tokens of the project were used in the last 24 hours. Nothing is deleted. Run it again with --confirm <project key> to delete.",
      "The server refuses a --confirm that is not the project key (confirm_mismatch). With --confirm, --dry-run prints the request and sends nothing.",
    ],
    flags: { confirm: { type: "string", value: "<project key>", help: "The key of the project, to confirm the delete. Without it, nothing is deleted." } },
    write: true,
    async run(c) {
      const path = adminPath("projects", arg(c, "project"));
      const confirm = str(c, "confirm");
      if (confirm !== undefined) {
        const done = await c.api().send<DeleteResult>("DELETE", path, { confirm });
        c.out.result(done, () => [`Deleted project ${done.key} (${done.name}).`, ...countLines("Removed", done.removed), `Audit rows kept, now with no project: ${done.kept.audit}.`]);
        return;
      }
      // The preview is a GET, so a dry run reads it too.
      const preview = await c.api().get<DeletePreview>(`${path}/delete-preview`);
      c.out.result(preview, () => [
        `Project ${preview.key} (${preview.name}) is ${preview.state}.`,
        ...countLines("A delete would remove", preview.removes),
        `Audit rows that would stay, with no project: ${preview.keeps.audit}.`,
        ...(preview.tokensUsedRecently > 0
          ? [`Warning: ${preview.tokensUsedRecently} token${preview.tokensUsedRecently === 1 ? "" : "s"} of this project ${preview.tokensUsedRecently === 1 ? "was" : "were"} used in the last 24 hours. An app still uses it.`]
          : []),
        "Nothing was deleted. There is no way back.",
        `To delete the project, run again with: --confirm ${preview.key}`,
      ]);
    },
  },
];

/** The kinds of rows that a delete counts, in the order a person reads them. A kind that the server adds comes last. */
const COUNT_ORDER = ["segments", "preferences", "versions", "aliases", "users", "values", "revisions", "tokens", "reads", "migrationRuns", "undoCopies", "functionResults"];

/** A title and one line for each kind of row. The server's object has no fixed order. */
function countLines(title: string, counts: Record<string, number>): string[] {
  const rank = (kind: string) => (COUNT_ORDER.includes(kind) ? COUNT_ORDER.indexOf(kind) : COUNT_ORDER.length);
  const kinds = Object.keys(counts).sort((a, b) => rank(a) - rank(b));
  return [`${title}:`, ...table(["ROWS", "COUNT"], kinds.map((kind) => [kind, String(counts[kind])])).map((line) => `  ${line}`)];
}

const segment: Command[] = [
  {
    name: "segments list",
    summary: "List a project's segments.",
    args: ["project"],
    help: ["List the segments of a project, retired ones included, in their order. --json prints the segments array of the project's definitions."],
    async run(c) {
      const defs = await c.api().get<{ segments: SegmentRow[] }>(adminPath("projects", arg(c, "project"), "definitions"));
      c.out.result(defs.segments, () =>
        defs.segments.length === 0
          ? "No segments. Create one with: prefbase segments create <project> <segment> --scope user"
          : table(
              ["KEY", "SCOPE", "STATE", "POSITION", "DESCRIPTION"],
              defs.segments.map((s) => [s.key, s.scope, s.state, String(s.position), s.description ?? ""]),
            ),
      );
    },
  },
  {
    name: "segments create",
    summary: "Create a segment.",
    args: ["project", "segment"],
    help: ["Create a segment in a project. A user segment holds a value per user. A project segment holds one value for the whole project."],
    flags: {
      scope: { type: "string", value: "user|project", help: "Required. user: one value per user. project: one value for the project." },
      description: { type: "string", value: "<text>", help: "The segment's description." },
    },
    write: true,
    async run(c) {
      const scope = str(c, "scope");
      if (scope === undefined) throw usage("--scope is required", "give --scope user or --scope project");
      const body = { key: arg(c, "segment"), scope, ...(str(c, "description") !== undefined ? { description: str(c, "description") } : {}) };
      const s = await c.api().send<SegmentRow>("POST", adminPath("projects", arg(c, "project"), "segments"), body);
      c.out.result(s, () => `Created segment ${s.key} (scope ${s.scope}).`);
    },
  },
  {
    name: "segments update",
    summary: "Change a segment's description or place.",
    args: ["project", "segment"],
    help: ["Change the description of a segment, or its place in the list. Give at least one flag. The other segments close up."],
    flags: { ...DESCRIPTION, position: { type: "string", value: "<n>", help: "The new 0-based place in the list. A place past the end puts it last." } },
    write: true,
    async run(c) {
      const position = int(c, "position");
      const body = { ...description(c), ...(position !== undefined ? { position } : {}) };
      if (Object.keys(body).length === 0) throw usage("nothing to change", "give --description, --no-description or --position");
      const s = await c.api().send<SegmentRow>("PATCH", adminPath("projects", arg(c, "project"), "segments", arg(c, "segment")), body);
      c.out.result(s, () => `Updated segment ${s.key}.`);
    },
  },
  {
    name: "segments rename",
    summary: "Rename a segment. The old key stays as an alias.",
    args: ["project", "segment", "new-key"],
    help: ["Rename a segment. The old key stays as an alias for reads and writes, until --ends-at or until someone removes it."],
    flags: { "ends-at": { type: "string", value: "<time>", help: "When the alias ends: milliseconds, or a time such as 2027-01-31T00:00:00Z. Default: never." } },
    write: true,
    async run(c) {
      const endsAt = timeFlag(c, "ends-at");
      const body = { newKey: arg(c, "new-key"), ...(endsAt !== undefined ? { endsAt } : {}) };
      const r = await c.api().send<{ key: string; alias: { key: string } }>("POST", adminPath("projects", arg(c, "project"), "segments", arg(c, "segment"), "rename"), body);
      c.out.result(r, () => `Renamed segment ${r.alias.key} to ${r.key}. The old key stays as an alias.`);
    },
  },
  {
    name: "segments retire",
    summary: "Retire a segment.",
    args: ["project", "segment"],
    help: ["Retire a segment. Retire every preference in it first. A retired segment takes no new preference."],
    write: true,
    async run(c) {
      const s = await c.api().send<SegmentRow>("POST", adminPath("projects", arg(c, "project"), "segments", arg(c, "segment"), "retire"));
      c.out.result(s, () => `Retired segment ${s.key}.`);
    },
  },
  {
    name: "segments restore",
    summary: "Bring a retired segment back.",
    args: ["project", "segment"],
    help: ["Bring a retired segment back. Its preferences stay retired: restore each one with prefbase restore."],
    write: true,
    async run(c) {
      const s = await c.api().send<SegmentRow>("POST", adminPath("projects", arg(c, "project"), "segments", arg(c, "segment"), "restore"));
      c.out.result(s, () => `Restored segment ${s.key}.`);
    },
  },
];

const PAGE = {
  limit: { type: "string", value: "<n>", help: "How many to show, 1 to 200. Default 50." },
  offset: { type: "string", value: "<n>", help: "How many to skip. Default 0. The answer's next is the offset of the next page." },
} as const;

const people: Command[] = [
  {
    name: "users list",
    summary: "List a project's users, never their values.",
    args: ["project"],
    help: ["List the users that an app has read values for, by user id. It shows no values: use prefbase values get for one user."],
    flags: { prefix: { type: "string", value: "<text>", help: "Only user ids that start with this text (case-sensitive)." }, ...PAGE },
    async run(c) {
      const path = withQuery(adminPath("projects", arg(c, "project"), "users"), { prefix: str(c, "prefix"), limit: int(c, "limit", 1), offset: int(c, "offset") });
      const page = await c.api().get<{ users: { userId: string; firstSeenAt: number; lastSeenAt: number }[]; next: number | null }>(path);
      c.out.result(page, () => [
        ...(page.users.length === 0 ? ["No users."] : table(["USER", "FIRST SEEN", "LAST SEEN"], page.users.map((u) => [u.userId, time(u.firstSeenAt), time(u.lastSeenAt)]))),
        ...(page.next !== null ? [`More: --offset ${page.next}`] : []),
      ]);
    },
  },
  {
    name: "audit",
    summary: "Show a project's audit log, newest first.",
    args: ["project"],
    help: ["Show a page of the project's audit log, newest first. Each row names who did what, and when."],
    flags: PAGE,
    async run(c) {
      const path = withQuery(adminPath("projects", arg(c, "project"), "audit"), { limit: int(c, "limit", 1), offset: int(c, "offset") });
      const page = await c.api().get<{ entries: { actor: string; action: string; targetKind: string | null; createdAt: number }[]; next: number | null }>(path);
      c.out.result(page, () => [
        ...(page.entries.length === 0 ? ["No audit rows."] : table(["TIME", "ACTOR", "ACTION", "TARGET"], page.entries.map((e) => [time(e.createdAt), e.actor, e.action, e.targetKind ?? ""]))),
        ...(page.next !== null ? [`More: --offset ${page.next}`] : []),
      ]);
    },
  },
];

const ADMIN = { admin: { type: "boolean", help: "Admin tokens (pba_) instead of a project's tokens. Leave out the project." } } as const;

/** `<project>` for a project token, or nothing with `--admin`. Returns the token owner's path and the other arguments. */
function owner(c: Context, more: number): { base: string; rest: string[] } {
  const all = [c.args.a, c.args.b].filter((x): x is string => x !== undefined);
  const admin = c.flags.admin === true;
  const want = more + (admin ? 0 : 1);
  if (all.length !== want) {
    throw usage(admin ? `--admin takes ${more === 0 ? "no arguments" : "the token id only"}` : `give the project${more > 0 ? " and the token id" : ""}`, "run the command with --help to see its arguments");
  }
  if (admin) return { base: adminPath("admin-tokens"), rest: all };
  const [p, ...rest] = all as [string, ...string[]];
  return { base: adminPath("projects", p, "tokens"), rest };
}

const tokens: Command[] = [
  {
    name: "tokens list",
    summary: "List a project's tokens, or the admin tokens.",
    usage: "tokens list <project> | tokens list --admin",
    optional: ["a", "b"],
    help: [
      "List the tokens of a project, or the admin tokens with --admin. It never shows a token itself, only its first 12 characters. An admin token with the functions scope shows rw+functions: it may stage, test and publish function source.",
    ],
    flags: ADMIN,
    async run(c) {
      const { base } = owner(c, 0);
      const rows = await c.api().get<Token[]>(base);
      c.out.result(rows, () =>
        rows.length === 0
          ? "No tokens."
          : table(
              ["ID", "NAME", "SCOPE", "PREFIX", "LAST USED", "REVOKED"],
              rows.map((t) => [t.id, t.name, t.functions === true ? `${t.scope}+functions` : t.scope, t.prefix, time(t.lastUsedAt), time(t.revokedAt)]),
            ),
      );
    },
  },
  {
    name: "tokens create",
    summary: "Create a project token. It is shown once.",
    usage: "tokens create <project> --name <name> --scope rw|ro",
    optional: ["a", "b"],
    help: [
      "Create a project token for apps (pbp_). The server shows the token in this answer only. Without --json, stdout holds the token alone, so you can redirect it to a file.",
      "With --admin, it asks for an admin token. The server refuses that for any admin token, with or without the functions scope, and the CLI always uses one: make admin tokens in the admin UI.",
    ],
    flags: {
      name: { type: "string", value: "<name>", help: "Required. A name that says who uses the token, 1 to 100 characters." },
      scope: { type: "string", value: "rw|ro", help: "Required for a project token. rw: read and write values. ro: read only." },
      ...ADMIN,
    },
    write: true,
    async run(c) {
      const { base } = owner(c, 0);
      const name = str(c, "name");
      if (name === undefined) throw usage("--name is required", "give --name <name>, such as --name web-app");
      const scope = str(c, "scope");
      if (c.flags.admin === true && scope !== undefined) throw usage("--scope is for project tokens only", "leave out --scope with --admin");
      if (c.flags.admin !== true && scope === undefined) throw usage("--scope is required", "give --scope rw or --scope ro");
      const made = await c.api().send<Token>("POST", base, { name, ...(scope !== undefined ? { scope } : {}) });
      if (c.out.json) {
        c.out.result(made, () => "");
        return;
      }
      c.out.note(`Created token ${made.name} (id ${made.id}, scope ${made.scope}). This is the only time the server shows it: store it now.`);
      c.out.raw(`${made.token ?? ""}\n`);
    },
  },
  {
    name: "tokens revoke",
    summary: "Revoke a project token or an admin token.",
    usage: "tokens revoke <project> <id> | tokens revoke --admin <id>",
    optional: ["a", "b"],
    help: ["Revoke a token by its id (prefbase tokens list shows it). The token stops working at once. A second revoke of the same token is done too."],
    flags: ADMIN,
    write: true,
    async run(c) {
      const { base, rest } = owner(c, 1);
      const id = rest[0] ?? "";
      await c.api().send("DELETE", `${base}/${encodeURIComponent(id)}`);
      c.out.result({ ok: true, revoked: id }, () => `Revoked token ${id}.`);
    },
  },
];

const lifecycle: Command[] = [
  {
    name: "usage",
    summary: "Show who still reads deprecated preferences.",
    usage: "usage <project> [<segment> <key>] [flags]",
    args: ["project"],
    optional: ["segment", "key"],
    help: [
      "With a project only: list the deprecated preferences that no token has read for --quiet-days days. They are ready to retire.",
      "With a segment and a key: show when the preference was last read, and by which tokens. --json then prints the usage object of the preference.",
    ],
    flags: { "quiet-days": { type: "string", value: "<n>", help: "Days without a read, 1 to 36500. Default 30." } },
    async run(c) {
      const p = arg(c, "project");
      const seg = c.args.segment;
      if (seg !== undefined) {
        if (c.args.key === undefined) throw usage("give the key after the segment", "prefbase usage <project> <segment> <key>");
        const detail = await c.api().get<{ usage: { lastReadAt: number | null; readers: { name: string; lastReadAt: number }[] } }>(
          adminPath("projects", p, "segments", seg, "preferences", c.args.key),
        );
        const u = detail.usage;
        c.out.result(u, () => [`Last read: ${time(u.lastReadAt)}`, ...(u.readers.length === 0 ? ["No token read it."] : table(["TOKEN", "LAST READ"], u.readers.map((r) => [r.name, time(r.lastReadAt)])))]);
        return;
      }
      const path = withQuery(adminPath("projects", p, "usage"), { quietDays: int(c, "quiet-days", 1) });
      const u = await c.api().get<{ quietDays: number; readyToRetire: { segment: string; key: string; deprecatedAt: number | null; lastReadAt: number | null }[] }>(path);
      c.out.result(u, () =>
        u.readyToRetire.length === 0
          ? `No deprecated preference has been quiet for ${u.quietDays} days.`
          : [
              `Ready to retire (no read for ${u.quietDays} days):`,
              ...table(["PREFERENCE", "DEPRECATED", "LAST READ"], u.readyToRetire.map((r) => [`${r.segment}/${r.key}`, time(r.deprecatedAt), time(r.lastReadAt)])),
            ],
      );
    },
  },
  {
    name: "purge-retired",
    summary: "Delete the stored values of long-retired preferences.",
    usage: "purge-retired <project> [--older-than-days <n>] [--confirm <hash>]",
    args: ["project"],
    help: [
      "Delete the stored values of preferences that were retired more than --older-than-days days ago. Nothing else deletes stored values.",
      "Without --confirm, it is a dry run: the server lists what it would delete and prints a plan hash. Run it again with --confirm <hash> to delete. The server refuses a hash that no longer matches its data.",
    ],
    flags: {
      "older-than-days": { type: "string", value: "<n>", help: "At least 90, the restore window. Default 90." },
      confirm: { type: "string", value: "<hash>", help: "The plan hash of the dry run. Without it, nothing is deleted." },
    },
    write: true,
    async run(c) {
      const older = int(c, "older-than-days", 90);
      const confirm = str(c, "confirm");
      const path = adminPath("projects", arg(c, "project"), "purge-retired");
      const base = older !== undefined ? { olderThanDays: older } : {};
      type Plan = { dryRun: boolean; olderThanDays: number; preferences: { segment: string; key: string; values: number }[]; total: number; planHash: string };
      // The dry run is the server's own preview: it deletes nothing.
      const real = confirm !== undefined && !c.dryRun;
      const plan = real ? await c.api().send<Plan>("POST", path, { ...base, confirm }) : await c.api().preview<Plan>("POST", path, base);
      c.out.result(plan, () => [
        ...(plan.preferences.length === 0
          ? [`No retired preference older than ${plan.olderThanDays} days has stored values.`]
          : table(["PREFERENCE", "VALUES"], plan.preferences.map((p) => [`${p.segment}/${p.key}`, String(p.values)]))),
        plan.dryRun ? `Dry run: nothing was deleted. ${plan.total} values would go.` : `Deleted ${plan.total} values.`,
        ...(plan.dryRun && plan.total > 0 ? [`To delete them, run again with --confirm ${plan.planHash}`] : []),
      ]);
    },
  },
];

export const adminCommands: Command[] = [...project, ...segment, ...people, ...tokens, ...lifecycle];
