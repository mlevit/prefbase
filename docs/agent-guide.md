# Using Prefbase as an agent or a script

This page is for an AI agent, or a script, that changes or uses a Prefbase install. A person can read it as a cheat
sheet. Read [concepts.md](concepts.md) first for the words.

## Find out what you can do

| You want | Do |
|---|---|
| Every route, body and answer | `GET /openapi.json` (no credential needed) |
| Every CLI command | `prefbase --help`, and `prefbase <command> --help` |
| What a preference is and what state it is in | `prefbase prefs show <project> <segment> <key> --json` |
| Why a user sees a value | `GET /api/v1/projects/{p}/users/{u}/segments/{s}/explain/{key}`, or the admin UI |
| The project's whole definition | `prefbase export <project>` |

## Ground rules

1. **Use `--json` and read the exit code.** With `--json`, stdout is exactly one JSON document. An error body is
   `{ error, code, hint, key?, expected? }`. Act on `code`. Read `hint` for the fix.
2. **Dry run first, then confirm.** Every command that changes data answers a dry run (no `--confirm`). It prints what it
   would do and a **plan hash**. Run it again with `--confirm <that hash>`. Never invent or reuse an old hash: a hash
   is valid only for the data it was made from.
3. **Give a token by environment or file, never in an argument.** `PREFBASE_URL` and `PREFBASE_ADMIN_TOKEN` (or
   `--token-file`). The CLI refuses a token on the command line. Never print a token or paste one into a prompt, a
   log or a commit.
4. **An admin token cannot publish function code unless it has the functions scope.** On `function_needs_session`
   (403), stop and ask a person. Do not look for another way: the rule exists on purpose.
5. **Never open the database file.** A second process on a WAL SQLite file (for example a `sqlite3` shell, or a copy,
   from a host that reaches the file through a container mount) can corrupt it. Use the API and the CLI. See
   [operations.md](operations.md).
6. **Do not guess a destructive command.** `projects delete`, `projects retire`, `purge-retired` and a migration need a
   person's go. Each has a dry run: show it.
7. **Prefer the definition file.** Change a project by editing `prefbase.json` in git and applying it, not by a string
   of single changes. A reviewer can read a file.

## Exit codes

| Code | Meaning | Usual next step |
|---|---|---|
| 0 | Done. A dry run that ran is done too. | Read the output. If it was a dry run, decide whether to confirm. |
| 1 | An error: network, timeout, a 5xx, a failed function run, a failed backup | Check the server and retry once. Do not loop. |
| 2 | Usage: bad command or flag, a value that is not JSON, no URL or token | Fix the command. Nothing was sent. |
| 3 | Refused or invalid: a 4xx (not 404), a blocked plan, a wrong hash, a stale file | Read `code` and `hint` (table below). |
| 4 | Not found | Check the project, segment and key. |
| 5 | Exists | The key is taken. Pick another, or the thing is already done. |

## What to do on each code

| `code` | Meaning | Do |
|---|---|---|
| `plan_changed` | The data changed since the dry run | Run the dry run again, then confirm with the new hash |
| `stale_definition` | The server's definition moved past your file | `prefbase export` first, merge your change into it, apply again (or `--force` only if a person says so) |
| `needs_migration` | The change rewrites stored values | Add a `migrate` block (the hint names the converters that fit), or use `prefbase migrate` |
| `revision_pending` | A pending revision already exists | `prefbase revision show`, then publish or discard it |
| `invalid_transition` | That lifecycle move is not allowed | The hint lists the moves that are |
| `not_draft` | The action is only for a draft | Use a revision (`prefs edit`) for a live preference |
| `function_needs_session` | A token without the functions scope touched function code | Stop. Ask a person |
| `not_offered` | A write adds a value that is not on offer | Write one of the options (`GET .../definitions`, `options`) |
| `revision_mismatch` (412) | The segment changed since your read | Read again, apply your change to the new state, write again |
| `key_in_use`, `already_exists` | The key is taken | Choose another key |
| `confirm_mismatch` | You did not send the exact key to confirm | Send the project or preference key as `--confirm` |
| `invalid_*`, `not_in_enum`, `out_of_range`, `too_long`, `pattern_mismatch` | The value or the definition breaks a rule | Read `expected` and fix the value |

## Recipes

**Read what an app reads.** `prefbase values get <project> <segment> [--user <id>] --json`. It never registers a user.

**Add a preference.**
1. `prefbase export myapp --out prefbase.json`
2. Add the preference to the right segment (a `key`, a `type`, a `default`, optional `constraints` and `description`).
3. `prefbase diff prefbase.json` (what would change), then `prefbase apply prefbase.json` (the dry run and its hash),
   then `prefbase apply prefbase.json --confirm <hash>`.
4. A new preference is published by the apply (unless the file says `"state": "draft"`).

**Change a live preference.** Edit it in the file and apply, or use `prefbase prefs edit`. Read the **class** in the
output: `safe` and `widening` publish; `migrating` needs a converter (`needs_migration`). Check the **impact**: how many
stored values the change touches.

**Migrate stored values** (a type change, a narrower rule):
1. `prefbase prefs edit ...` makes the pending revision.
2. `prefbase migrate <project> <segment> <key> --converter '{"kind":"parse","onFail":"default"}'` is the dry run:
   counts, samples, a hash. Read the `failed` and `defaulted` counts.
3. `prefbase migrate ... --confirm <hash>` runs it. `prefbase migration undo ... --confirm <hash>` puts it back
   within 30 days.

**Retire a preference without breaking apps.**
`prefbase deprecate <p> <s> <key> --sunset 2027-06-01T00:00:00Z --replaced-by <segment>/<key>`, wait, check
`prefbase usage <project>` until nobody reads it, then `prefbase retire <p> <s> <key>`. A rename is
`prefbase rename <p> <s> <key> <new-key>`: the old key stays as an alias.

**Fix a mistake in a draft.** A draft is not served, so it can change in place (no new version) and be discarded. Edit
it with `prefbase prefs edit` (on a draft it changes the draft in place), in the admin UI, or by applying a definition
file that changes it. The HTTP route is `PATCH .../preferences/{key}` with a revision-style `{ "patch": { ... } }`.
Discard it with `prefbase prefs discard <p> <s> <key>`, which is a preview until you add `--confirm <key>`. The HTTP
route is `DELETE .../preferences/{key}` with `{"confirm":"<key>"}`.

**Write a function.** Read [functions.md](functions.md). Write the source, test it with a token that has the
functions scope: `prefbase prefs test <p> <s> <key> --kind options --source-file fn.js`. A person must give you that
token. Check `result`, the `fetches` and the console lines. Then stage it and publish.

**Back up.** `prefbase backup --out <file>` on the database host. Read [operations.md](operations.md) first: with
SQLite in a VM-based container, stop the server before you back up.

## Use it from an app

- **Choose the SDK** for the language: [Node](../sdks/node/README.md), [Python](../sdks/python/README.md),
  [Kotlin](../sdks/kotlin/README.md). They behave the same.
- Ship a **`prefbase.json`** with the app (the output of `prefbase export`). The SDK checks every value against it and
  uses its defaults as the last fallback.
- The user id comes from your app. Prefbase trusts the project token, not the id.
- **A read does not fail** while the SDK has a cached value, a copy on disk or a default to give. A **write fails** when
  the server is down: it is never queued.
- Send `ifRevision` on a write that depends on a read, and handle 412 by reading again.
- Do not call `/api/v1` from a browser with a project token: the token would be public. Call it from your server.
