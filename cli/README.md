# prefbase (CLI)

The command line of [Prefbase](../README.md). It runs the admin API from a shell, keeps a project's definition in a
file that you review in git, and backs up the database.

- Node 22 or later. It talks to `/api/admin` with an admin token, through the global `fetch`.
- One runtime dependency, `better-sqlite3`, for `backup` of a SQLite database. Only `backup` loads it.
- It asks no questions, prints no colour, and has fixed exit codes. Scripts and agents can rely on its output.

Nothing is published to npm. Build it in a checkout (`bun install && bun run build`) and run it with `node cli/dist/main.js`.

## Quickstart

1. Start the server and make the first admin (see the server's README).
2. Sign in to the admin UI and make an admin token (`pba_...`). An admin token cannot make another admin token, so the
   first one always comes from the UI. Tick "Allow this token to publish functions" only for a token that must stage,
   test or publish options and default functions (see "Options and default functions").
3. Give the CLI the server and the token:

```sh
export PREFBASE_URL=http://127.0.0.1:8841
export PREFBASE_ADMIN_TOKEN="$(cat ~/.prefbase-admin-token)"   # or: --token-file <file>
```

4. Work with a definition file:

```sh
prefbase export myapp --out prefbase.json      # the project's definition, ready for git
# edit prefbase.json, then:
prefbase diff prefbase.json                    # what an apply would do
prefbase apply prefbase.json                   # the dry run: each change, its class and impact, and the plan hash
prefbase apply prefbase.json --confirm <hash>  # the real run, with the dry run's hash
```

For a new project, add `--create-project` to the dry run and to the real run.

## Where the URL and the token come from

| Setting | Flag | Environment | Default |
|---|---|---|---|
| The server's base URL | `--url <url>` | `PREFBASE_URL` | none |
| The admin token | `--token-file <file>`, or `--token-file -` for stdin | `PREFBASE_ADMIN_TOKEN` | none |

- There is no default URL, so the CLI never talks to a server you did not name.
- The CLI refuses a token on the command line: a `--token` flag, or any argument that looks like a token. The command
  line shows in `ps` and in the shell history. The refusal does not repeat the value.
- The CLI never prints the admin token. It removes it from every text it prints, server messages included.
- A flag wins over the environment.

## Commands

Run `prefbase --help` for the list, and `prefbase <command> --help` for the arguments and flags of one command. A
preference is named by three arguments: `<project> <segment> <key>`.

### Projects and segments

| Command | What it does |
|---|---|
| `projects list` | List the projects. |
| `projects create <key> [--name] [--description]` | Create a project. The name defaults to the key. |
| `projects update <project> [--name] [--description \| --no-description]` | Change the name or the description. |
| `projects retire <project>` | Retire the project. Every preference in it must be retired first. There is no way back. |
| `projects delete <project> [--confirm <project key>]` | Delete the project and all its data, active or retired. Without `--confirm` it prints a preview and deletes nothing. There is no way back. |
| `segments list <project>` | List the segments. |
| `segments create <project> <segment> --scope user\|project [--description]` | Create a segment. |
| `segments update <project> <segment> [--description \| --no-description] [--position <n>]` | Change the description or the place. |
| `segments rename <project> <segment> <new-key> [--ends-at <time>]` | Rename a segment. The old key stays as an alias. |
| `segments retire <project> <segment>`, `segments restore <project> <segment>` | Retire a segment, or bring it back. |

### Preferences

| Command | What it does |
|---|---|
| `prefs list <project> [--segment <segment>]` | List the preferences in every state. |
| `prefs show <project> <segment> <key>` | The definition, state, pending revision, versions, aliases and last read, and the status of each function. |
| `prefs create <project> <segment> <key> --type <type> --default <json> [...]` | Create a draft. `--nullable`, `--element`, `--constraints`, `--description`, `--note`, or a whole `--definition <json>`. |
| `prefs edit <project> <segment> <key> [...]` | Change a draft in place, or make a pending revision of a public or deprecated preference. A revision prints the change class and the impact. |
| `prefs discard <project> <segment> <key> [--confirm <key>]` | Discard a draft: it and its version are deleted. Without `--confirm` it is a preview. The server refuses a preference that is not a draft (`not_draft`) and a draft that another row points at (`preference_in_use`). |
| `prefs refresh <project> <segment> <key> --kind options\|default` | Run the preference's published options or default function now (see "Options and default functions"). |
| `prefs test <project> <segment> <key> --kind options\|default --source-file <path>` | Run function code without saving it, and print the result, the console lines and the fetches. Needs the functions scope. |
| `revision show\|publish\|discard <project> <segment> <key>` | Read, publish or discard the pending revision. |

A value or a default is JSON. A string needs quotes: `--default '"light"'`, `theme='"dark"'`.

### Options and default functions

A preference can carry an options function (the values a user may choose) and a default function (its default).
Each is JavaScript that the server runs in a sandbox, with the server's network and env settings. **To stage, test or
publish function source, the admin token needs the functions scope.** Give the scope in the admin UI when you make the
token. It is off by default. The CLI sends function source as it is, and the server decides: for a token without the
scope, it answers 403 `function_needs_session`, and the CLI prints the server's message and hint and exits 3.

- Functions work on every type. An option is a whole value (`int`, `double`, `string`, `bool`), an item (a `list`), a
  whole object (a `list` of objects) or a key (a `map`).
- `prefs show` prints each function by the SHA-256 of its source (not the code), its TTL and its fallback, then what
  reads serve now: the function's result or the fallback, whether it is stale, the last run and its error, and when
  the next run is due. `--json` prints the server's answer, the source included. The fallback lists the values as
  JSON, without the labels: `fallback ["drama"]`. A map's fallback says `keys` (`fallback keys ["work","home"]`), and a
  list of objects says `objects` (`fallback objects [{"id":1,"name":"Ann"}]`). The plan lines of `diff` and `apply`
  print it the same way.
- `prefs refresh ... --kind options|default` runs the published function now and stores its result. Any admin token
  may do this, because someone allowed to publish functions published the code. A failed run keeps the last good result
  or the fallback. It then exits 1 with the code `function_failed`, and the error body holds the server's answer in
  `refresh`.
- `prefs test ... --kind options|default --source-file <path>` runs code that is not saved, against the preference's
  newest saved definition (its pending revision, else its current version). `--source-file -` reads the code from
  stdin. It prints the checked result, each console line, each fetch (method, host, path, status, time and size) and
  the times. Nothing is saved. The server audits the run with the code's SHA-256. A run that fails exits 1 with
  `function_failed`, and the error body holds the server's answer in `test`. It needs the functions scope.
- `prefs create` with a `--definition` that has `functions`, and `prefs edit` of a preference that has a function, need
  the functions scope. The server checks the whole new definition, so a revision of a preference with a function holds
  its source too, even when you change only the description.
- `export` writes each function with its source, its TTL and its options fallback. An app can ship the file as its
  `prefbase.json`: the SDKs read the fallback from it.
- `diff` and `apply` show each function by its SHA-256, TTL and fallback. Function source that the server has already
  passes through, so a file of a project with functions applies with any admin token. Two spellings of one function are
  the same: a TTL left out is 3600, and a fallback item may be a value or `{ value, label }`. Blank lines at the start
  or the end of the source do not count: the server trims them, and the hash is the hash of the trimmed source. A file
  may remove a preference's functions.
- For a token without the functions scope, the server's plan refuses each item that brings in new or changed function
  source, so `apply` exits 3 with `function_needs_session` in `blocked` and applies nothing.
- With the scope, `apply` creates a new preference with functions as a draft, and saves a changed definition with
  functions as a pending revision. The plan's note says so. Publish them with `prefbase publish` and
  `prefbase revision publish`.

### Lifecycle

| Command | What it does |
|---|---|
| `publish <project> <segment> <key>` | Publish a draft. |
| `deprecate <project> <segment> <key> [--sunset <time>] [--replaced-by <segment>/<key>]` | Deprecate a public preference. |
| `retire <project> <segment> <key>` | Retire a deprecated preference. |
| `restore <project> <segment> <key>` | Deprecated back to public, or retired back to deprecated (within 90 days). |
| `rename <project> <segment> <key> <new-key> [--ends-at <time>]` | Rename. The old key stays as an alias. |
| `aliases list <project> <segment> <key>` | The live aliases of a preference. |
| `aliases remove <project> <segment> <key> <old-key>` | Remove an alias. |
| `usage <project> [--quiet-days <n>]` | Deprecated preferences that nobody read for n days (default 30): ready to retire. |
| `usage <project> <segment> <key>` | When the preference was last read, and by which tokens. |
| `purge-retired <project> [--older-than-days <n>] [--confirm <hash>]` | Delete the stored values of preferences retired at least 90 days ago. A dry run without `--confirm`. |

A time is milliseconds since the epoch, or an ISO 8601 time such as `2027-01-31T00:00:00Z`.

### Definition files in git

| Command | What it does |
|---|---|
| `export <project> [--out <file>]` | The definition file, as JSON with 2-space indents. Without `--out`, on stdout. |
| `diff <file> [--prune] [--create-project]` | What an apply would do. It writes nothing, and exits 0 when it could compare. |
| `apply <file> [--confirm <hash>] [--force] [--prune] [--create-project]` | A dry run, or with `--confirm` the real run. |

The file names its project. `-` reads the file from stdin. `apply`:

- **Always plans first.** It prints each change with its action and, for a changed definition, its class (`safe`,
  `widening` or `migrating`) and its impact: the stored values, how many fail the new definition, how many users follow
  the default, and the tokens that read it.
- **Needs the plan hash.** Without `--confirm` it is a dry run that prints the hash. The real run needs `--confirm
  <hash>` and the same `--prune`, `--force` and `--create-project`, because the hash covers them. The CLI refuses a
  hash that is not the hash of the plan as it is now (`plan_changed`), and the server checks it again in its
  transaction.
- **Refuses a stale file.** The file carries the `definition_version` it was exported from. When the server is past
  it and the file changes something, apply refuses with `stale_definition`. Export again, or pass `--force`.
- **Blocks a migrating change that has no `migrate` block.** The plan is blocked with `needs_migration` (exit 3), and
  the hint names the converters that fit and the block to add. The block is a converter by the version it migrates
  from: `"migrate": { "3": { "kind": "parse", "onFail": "default" } }` on a preference that is at version 3. The plan
  then shows the migration (its converter, counts and samples), and the real run migrates the stored values and
  publishes in the same transaction, under the same plan hash. A block for an older version is skipped, so a file
  applies twice without a second migration. `export` writes the block of the version a migration published, so an
  exported file applies unchanged.
- **Sends function source as it is.** The server's plan refuses new or changed function source for a token without the
  functions scope (`function_needs_session`). It refuses the reserved type `function` for every caller (see "Options
  and default functions").
- Writes definitions only. Its one exception is a migrating change with a `migrate` block, which rewrites stored values.
  A second apply of the same file changes nothing.

### Stored values of a changed preference

| Command | What it does |
|---|---|
| `migrate <project> <segment> <key> [--converter <json\|@file>] [--confirm <hash>]` | Convert the stored values to the pending revision, then publish it. A dry run without `--confirm`. |
| `migrations <project> <segment> <key>` | The migration and replace runs of a preference, newest first. |
| `migration undo <project> <segment> <key> [--confirm <hash>]` | Put the old values and the old definition back, within 30 days. A dry run without `--confirm`. |
| `replace <project> <segment> <key> --by <segment>/<key> --sunset <time> [--converter <json\|@file>] [--confirm <hash>]` | Let another public preference take over, with a one-way forward sync. A dry run without `--confirm`. |

A change that can fail stored values (a new type, a lower `max`, a narrower `enum`) is `migrating`. `prefs edit` makes the
pending revision, and `revision publish` refuses it. Migrate it instead:

```sh
prefbase prefs edit myapp prefs font_size --type string --default '"14"' --constraints '{"maxLength":4}'
prefbase migrate myapp prefs font_size --converter '{"kind":"format"}'                 # the dry run
prefbase migrate myapp prefs font_size --converter '{"kind":"format"}' --confirm <hash>  # the real run
prefbase migration undo myapp prefs font_size --confirm <hash>                          # after a dry run, within 30 days
```

- **Every one is a dry run first.** Without `--confirm`, the server converts every stored value in memory and the CLI
  prints the converter, the counts (`converted`, `unchanged`, `defaulted`, `dropped`, `failed`), up to three samples (no
  user id) and the plan hash. Nothing changes. The command ends with the line to run for real.
- **The hash covers the converter** and, for `replace`, the sunset and the new preference. Repeat the same flags with
  `--confirm`. The server compares the hash again in its transaction and refuses a stale one with `plan_changed`
  (exit 3). `--dry-run` with `--confirm` stays a dry run.
- **A converter is data:** `{ "kind": ..., "onFail": ... }`, as JSON or as `@file`. The kinds are `parse`, `format`,
  `wrap`, `first`, `map` (with a `table`), `clamp`, `truncate` and `default`. The server names the kinds that fit a change
  in `invalid_converter`, and `prefs edit` prints them. `onFail` is `default` (the reader gets the new default),
  `drop` (the failing items or the value go) or `abort` (the real run refuses with `convert_failed`). Without
  `--converter`, `migrate` uses the converter that the pending revision holds. `prefs edit` sets none, so give
  `--converter` after it.
- **A dry run that counts failed values exits 0.** Read `failed` in the counts. The real run refuses with
  `convert_failed` while it is above 0, and the CLI prints no command to run it.
- **While a run goes,** a write of the preference gets 409 `migration_in_progress`.
- **`migration undo`** puts back each value the run changed, unless a later write changed it (counted as `kept`). It
  publishes the old definition again as a new version. It refuses after 30 days (`undo_expired`), after a newer publish
  (`migration_not_undoable`) and while a revision is pending (`revision_pending`). A replace has no undo.
- **`replace`** seeds the new preference once for each owner that has no value of it, deprecates the old one with
  `replacedBy` and the sunset, and then forwards each write of the old key to the new one, converted. It never runs
  backward. `--by` is `<segment>/<key>`, or `<key>` for the same segment. Both preferences must be public and in
  segments of the same scope. A replace without `--converter` keeps what fits and drops the rest.
- A preference with function source needs an admin token with the functions scope for the real run
  (`function_needs_session`, exit 3, for another token). The dry run works with any admin token.

### Values and users

| Command | What it does |
|---|---|
| `values get <project> <segment> [--user <id>]` | The values apps read, with their sources. With `--user`, one user's values. |
| `values set <project> <segment> <key>=<json> [...] [--user <id>] [--if-revision <n>]` | Set values in one write. |
| `values unset <project> <segment> <key> [...] [--user <id>] [--if-revision <n>]` | Reset values to their defaults. |
| `users list <project> [--prefix] [--limit] [--offset]` | The users that an app has read values for. Never their values. |

An admin read never registers a user. An admin write never creates one: a user that no app has read gets
`user_not_found`.

### Tokens and audit

| Command | What it does |
|---|---|
| `tokens list <project>`, `tokens list --admin` | List tokens. A list never shows a token, only its first 12 characters. An admin token with the functions scope shows `rw+functions`. |
| `tokens create <project> --name <name> --scope rw\|ro` | Make a project token. Without `--json`, stdout holds the token alone. The server shows it once. |
| `tokens revoke <project> <id>`, `tokens revoke --admin <id>` | Revoke a token. |
| `audit <project> [--limit] [--offset]` | The audit log, newest first. |

`tokens create --admin` asks for an admin token. The server refuses that for any admin token, with or without the
functions scope, and the CLI always uses one. Make admin tokens in the admin UI.

### Backup

`backup [--database <url>] [--out <file>]` runs on the host that holds the database, not against the server's URL.
The server has no backup route. It needs no token.

- **SQLite:** `VACUUM INTO` writes a consistent snapshot, and the CLI checks the copy. It is safe while the server
  runs only when the CLI and the server share one machine and kernel. **For a database in a container on Docker Desktop
  or OrbStack (a VM), or on a network filesystem, stop the server first**: a second process that reaches the file
  through such a mount can corrupt a WAL database (see `docs/operations.md`). To restore: stop the server, put the
  snapshot at the database path, delete the old `-wal` and `-shm` files, and start the server.
- **Postgres:** it runs `pg_dump --format=custom`, which must be installed, at the server's major version or newer.
  The password goes to `pg_dump` in `PGPASSWORD`, never in its arguments. A Postgres URL with a password in
  `--database` is refused: put it in `PREFBASE_DATABASE_URL`. To restore: stop the server, run `pg_restore --clean
  --if-exists --dbname=<database> <file>`, and start the server.
- `--database` defaults to `PREFBASE_DATABASE_URL`, the server's own setting. `--out` defaults to
  `prefbase-backup-<UTC time>.db` (`.dump` for Postgres). An existing file is refused with exit 5.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. A dry run that ran is done too. |
| 1 | An error: the network, a timeout, a 5xx answer, a file that cannot be read or written, a failed backup, a function whose `prefs refresh` or `prefs test` run failed (`function_failed`). |
| 2 | Usage: an unknown command or flag, a missing argument, a value that is not JSON, no URL or token, a token on the command line. Nothing was sent. |
| 3 | Refused or invalid: a 4xx answer other than 404 (401 and 403 included), a blocked plan, a wrong plan hash, a stale file, function source for a token without the functions scope. |
| 4 | Not found: any 404, such as an unknown project, preference, user or token. |
| 5 | Exists: `already_exists`, `key_in_use` (a rename to a taken key), or a backup file that exists. |

The code decides before the status: `already_exists` is 5 although its status is 409.

## The agent contract

- **`--json` on every command.** stdout then holds exactly one JSON document:
  - on exit 0, the server's own answer (for `segments list`, `prefs list` and `aliases list`, the array of the server's
    answer that the command lists, and for `usage <project> <segment> <key>`, the preference's `usage`). A command
    whose route answers 204 prints `{ "ok": true }`. `export --out` prints `{ written, project, definition_version }`.
    `backup` prints `{ dialect, out, bytes }`.
  - on any other exit, an error body: `{ error, code, hint, key?, expected? }`. A server error keeps the server's
    `code` and `hint`. The CLI's own refusals use the same shape, with the server's code where one fits
    (`plan_changed`, `function_needs_session`, `invalid_transition`) or its own (`usage`, `network`, `timeout`,
    `invalid_file`, `bad_answer`, `function_failed`). A blocked apply adds `blocked`, the plan's list. A failed refresh
    adds `refresh`, and a failed test run adds `test`. Some errors add `next`, the CLI command that fixes them.
- **`--dry-run` on every command that changes something.** It changes nothing. `apply`, `purge-retired`, `migrate`,
  `migration undo` and `replace` print the server's own preview, and so does `projects delete` without `--confirm`.
  Every other command prints `{ "dryRun": true, "request": { method, path, body } }` and sends
  nothing that writes. A command that reads first still reads: `restore` reads the preference. `prefs test` with
  `--dry-run` runs no code.
- **No prompts.** A destructive step needs its flag: `--confirm <hash>` for `apply`, `purge-retired`, `migrate`,
  `migration undo` and `replace`, and `--confirm <project key>` for `projects delete`.
- **No colour,** whether stdout is a terminal or not, so `NO_COLOR` changes nothing.
- Notes for people (where a file was written, that a token is shown once) go to stderr.
