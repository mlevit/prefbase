# Concepts

How Prefbase models preferences, and what happens to a value from the moment you define it to the moment an app
reads it. Read this before the [API](api.md) or the [CLI](../cli/README.md).

## The model

```
project ── segment ── preference ── version ── (function)
   │          │
   │          └── value   (a user's override, or the project's)
   └── token, user, audit row
```

- **Project.** One app, or one product. It has a key (`myapp`), a name, a `definition_version` that goes up on each
  change to what apps can read, and a state (`active` or `retired`). Every token and every user belongs to one project.
- **Segment.** A group of preferences with a **scope**:
  - `user`: each user has their own values. An app reads and writes
    `/projects/<project>/users/<user>/segments/<segment>`.
  - `project`: one set of values for the whole project, with no user (for example, an app's global settings). An app
    reads and writes `/projects/<project>/segments/<segment>`.
- **Preference.** One setting: a key, a type, a default, rules, and a state. Its definition is versioned.
- **User.** The id that your app gives (1 to 256 characters, no NUL). Your app has already identified its user, and
  its project token is the trust boundary. A user is created the first time an app **reads** their segment. An admin
  read never creates one.
- **Value.** A user's (or the project's) override of one preference. Prefbase stores **only overrides**.

Keys of projects, segments and preferences are 1 to 64 characters: lowercase letters, digits, `.`, `_` and `-`,
starting with a letter.

## Types and rules

| Type | A value is | Notes |
|---|---|---|
| `int` | A whole number | `2.5`, a string and a boolean are refused. |
| `double` | Any finite number | |
| `string` | Text | |
| `bool` | `true` or `false` | `0` and `1` are refused. |
| `list` | A list of items | `element` says what an item is. |
| `map` | An object of string keys | `element` says what a value is. |

- `list` and `map` need an `element`: a scalar (`{ "type": "string" }`), or an object of named scalar fields
  (`{ "type": "object", "fields": { "name": { "type": "string", "required": true } } }`). An optional field may be
  absent, but not null.
- `nullable: true` lets a value be `null`. The default is `false`.
- Every preference has a `default`, and the default must fit the type and the rules.
- **Rules** (`constraints`): `enum` (the allowed values), `min`, `max`, `pattern` (a JavaScript regular expression, run
  with the `u` flag, not anchored: write `^...$` to match the whole string), `maxLength` (counted in Unicode code
  points) and `maxItems` (a list or a map). `enum`, `min`, `max`, `pattern` and `maxLength` apply to a scalar, or to
  each item of a list or map of scalars. A rule that does not fit the type, or an unknown rule, is refused, so a typo
  fails loudly.
- A value, the default included, is at most 64 KB of JSON.
- A refusal names the key and where the problem is (`children, item 1, field "name"`). It never repeats the value.

## How a value resolves

A read answers `{ values, sources, meta, revision }` for the whole segment. For each served preference:

1. The user's stored override, **if it still fits** the current definition.
2. Otherwise, the result of the preference's **default function**, if it has one and it has run (see
   [functions](functions.md)).
3. Otherwise, the static `default`.

`sources[key]` says which: `user`, `project` or `default`. `meta[key]` appears only when it has something to say:

| `meta` field | Meaning |
|---|---|
| `deprecated` | `{ since, sunset, replacedBy }`: the preference is deprecated. |
| `invalid_override` | A stored value no longer fits the definition, so it is ignored and the default applies. It never causes an error. |
| `alias_of` | This key is an old name of the preference with this current key. |
| `not_offered` | The stored value is no longer one of the preference's allowed options. It is still served. |

Because defaults resolve on read, **a changed default reaches every user who never changed that preference**, with no
write.

### Caching and concurrent writes

- Each GET (and each successful PATCH) has an **`ETag`**: a hash of the whole body, `revision` included. Send it back
  in `If-None-Match` and an unchanged answer is `304` with no body. A changed default changes the ETag.
- A segment has a **`revision`**: a whole number that goes up on each write. Send `If-Match: "<revision>"` on a PATCH.
  If another write got there first, the answer is `412 revision_mismatch`. Read again, then retry.

## The lifecycle of a preference

| State | Served to apps | Writes |
|---|---|---|
| `draft` | No | Refused (409 `preference_draft`) |
| `public` | Yes | Allowed |
| `deprecated` | Yes, with `meta.deprecated` | Allowed |
| `retired` | No. Stored values are kept | Refused (410 `preference_retired`) |

| From | Move | To |
|---|---|---|
| `draft` | publish | `public` |
| `public` | deprecate (optional sunset time and replacing preference) | `deprecated` |
| `deprecated` | retire | `retired` |
| `deprecated` | restore | `public` |
| `retired` | restore, within 90 days | `deprecated` |

Any other move is refused (409 `invalid_transition`) and names the moves that are allowed. A sunset time retires
nothing by itself. A preference never goes back to `draft`. Usage tracking records when each token last read each
preference, so you can see that a deprecated preference is **ready to retire**. Stored values of a retired preference
can be purged after 90 days (a dry run first).

A **draft** is only for admins. You may change it in place (no version is made) or discard it. Nothing reads it, so
nothing breaks.

## Changing a live preference

An edit of a `public` or `deprecated` preference does not touch the live definition. It makes a **pending revision**:
version N+1, which apps do not read until you publish it. You see a diff, the **class** of the change, and an
**impact preview** (how many stored values the change touches, how many would fail the new rules, and samples).

| Class | Examples | What happens |
|---|---|---|
| `safe` | A new description or default | Publish at once. |
| `widening` | A wider `enum`, a lower `min`, `int` to `double`, non-null to nullable | Publish at once. An old app may see a value it does not expect. |
| `migrating` | Another type, a narrower `enum` or range, nullable to non-null, a changed `element` | Refused with `needs_migration` until you migrate. |

**A migration** rewrites the stored values with a **converter** and publishes the new version in one transaction:

- Converters are data, never code: `parse` (text to int, double or bool), `format` (anything to text), `wrap` (a scalar
  to a list), `first` (a list to a scalar), `map` (an explicit old-to-new table), `clamp` (to a new range), `truncate`
  and `default`. Each has `onFail`: `default` (the value is removed, so the new default applies), `drop` or `abort`.
- It is a dry run first. The dry run shows counts, samples and a **plan hash**. The real run needs that hash and
  refuses if the data changed since. A write to the preference during the run is refused (`migration_in_progress`).
- The old values are kept for **30 days**, and an undo restores them and the old definition (as a new version).

Other changes that keep old apps working:

- **Rename.** The preference gets a new key, and the old key stays as a live **alias** (reads carry both, writes to
  the old key go to the new one). Segments rename the same way.
- **Replace.** One preference takes over from another. The old one becomes `deprecated` with `replacedBy`, and writes to
  the old key are converted forward into the new one. The sync does not run backward.

## Definition files

A project's whole definition lives in one JSON file that you review in git. The CLI moves it with `export`, `diff` and
`apply` (see [the agent guide](agent-guide.md) for the workflow).

```json
{
  "project": "myapp",
  "definition_version": 12,
  "segments": [
    {
      "key": "settings",
      "scope": "user",
      "description": "Each person's own view",
      "preferences": [
        { "key": "theme", "type": "string", "nullable": false, "default": "light",
          "constraints": { "enum": ["light", "dark"] }, "state": "public" },
        { "key": "density", "type": "string", "default": "comfortable", "state": "deprecated",
          "sunset": 1893456000000, "replacedBy": "settings/theme" },
        { "key": "tags", "type": "list", "element": { "type": "string" }, "default": [], "renamedFrom": "labels" }
      ]
    }
  ]
}
```

- A plan compares the file with the server and lists each change with its class and impact. An apply needs the **plan
  hash** of a fresh plan of the same file, so a change of the data after the preview stops it (`plan_changed`).
- The file's `definition_version` is a precondition. If the server moved past it, an apply that changes something is
  refused (`stale_definition`): export again first.
- An apply writes definitions only. Its one exception is a migrating change that carries a `migrate` block.
- A preference that the file leaves out stays, unless you ask to prune. A prune retires it, never deletes it.
- An app ships the same file as its `prefbase.json`. The SDKs use it as the last fallback, and they check every value
  against it, so an old app that cannot understand a new value uses its own default instead.

## The audit log

Every change is recorded: who (an admin name, a proxy login or a token id), what, which project, segment and key, and
when. Rows hold a function's SHA-256 in place of its source, and never a user's value. A project-scope change also
records the value before and after, because that is configuration.
