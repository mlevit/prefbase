# The HTTP API

Prefbase has two APIs on one port:

- **`/api/v1`** is for apps. It takes a **project token** and reads and writes values.
- **`/api/admin`** is for people, the admin UI and the CLI. It takes an **admin credential** and changes definitions,
  tokens, users and more.

`GET /openapi.json` describes every route, its parameters, its bodies and its answers. **It is the authority**: this
page explains the ideas and shows the common calls. `GET /health` answers `{"status":"ok"}` (or 503) and says nothing
else.

## Credentials

| Credential | Looks like | Works on | Made by |
|---|---|---|---|
| Project token | `pbp_...`, scope `rw` or `ro` | `/api/v1` of its own project | An admin, per project |
| Admin token | `pba_...` | `/api/admin` | A signed-in admin or proxy admin. A token cannot make a token. |
| Session cookie | `prefbase_session` | `/api/admin` | Setup or sign-in |
| Trusted proxy | A user header plus a secret header | `/api/admin` | Your reverse proxy |

- **A token is shown once**, when it is made. Prefbase keeps only its SHA-256 and the first 12 characters. A revoke
  (`DELETE`) takes effect at once.
- **Project tokens** go in `Authorization: Bearer pbp_...`. A token of another project gets 403 `forbidden_project`. A
  `ro` token may only GET (403 `token_read_only`). `/api/v1` ignores cookies and identity headers.
- **The first admin.** `POST /api/admin/setup {"username","password"}` makes it and signs it in (201, with the
  cookie). Setup is open only while no admin exists and no trusted proxy is configured. After that it answers 404 for
  good. A password has 12 to 256 characters. Sign in again with `POST /api/admin/login`, and out with
  `POST /api/admin/logout`. `GET /api/admin/me` says who is calling and how (`session`, `proxy` or `token`).
- **Trusted proxy.** Set `PREFBASE_TRUSTED_USER_HEADER`, `PREFBASE_PROXY_SECRET` and `PREFBASE_PROXY_ADMINS`. Your
  proxy signs people in, puts the login in that header and sends `X-Prefbase-Proxy-Secret` with every request. The
  proxy must also remove both headers from what clients send.
- **Admin tokens and functions.** An admin token may stage, test or publish function code only if it has the
  **functions scope** (off by default). Without it the server answers 403 `function_needs_session`. See
  [functions.md](functions.md).
- A state-changing admin request that is cross-origin is refused (403 `cross_origin`). A body must be
  `application/json` (415 otherwise) and at most 1 MB (413).
- Setup and sign-in are rate limited (429 with `Retry-After`).

## Reading and writing values (`/api/v1`)

| Method and path | What it does |
|---|---|
| `GET /api/v1/projects/{p}/users/{u}/segments/{s}` | A user's values in a `user`-scope segment. **Registers the user.** |
| `PATCH` the same path | Set and unset a user's values in one write (needs a `rw` token). |
| `GET /api/v1/projects/{p}/segments/{s}` | The values of a `project`-scope segment. |
| `PATCH` the same path | Set and unset a project-scope segment's values. |
| `GET .../users/{u}/segments/{s}/explain/{key}` and `GET .../segments/{s}/explain/{key}` | Why a value is what it is. Never registers a user. |
| `GET /api/v1/projects/{p}/definitions` | The published definitions of the project, by segment. |

Path parts are URL-encoded (a user id may hold `/` or `@` as `%2F` or `%40`).

**Read a user's values**

```sh
curl -s -H "Authorization: Bearer $TOKEN" $BASE/api/v1/projects/myapp/users/user-42/segments/settings
```

```json
{
  "values":  { "theme": "light", "font_size": 14 },
  "sources": { "theme": "default", "font_size": "default" },
  "meta":    {},
  "revision": 0
}
```

**Write**: `set` and `unset` in one transaction. Both apply, or neither does. A key may not be in both.

```sh
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'If-Match: "0"' -d '{"set":{"theme":"dark"},"unset":["font_size"]}' \
  $BASE/api/v1/projects/myapp/users/user-42/segments/settings
```

The answer is the segment as it reads after the write, with the new `revision` and `ETag`.

**Headers**

- `ETag` on each GET and each successful PATCH. `If-None-Match` (a tag, a list, or `*`; weak comparison) gives `304`.
- `If-Match: "<revision>"` on a PATCH. A stale revision gives `412 revision_mismatch`. `*` skips the check.
- `Cache-Control: no-cache` on the reads (keep the answer, but ask again with `If-None-Match`).
- A `deprecated` preference's reads carry `meta[key].deprecated`.

**Definitions**

```json
{
  "definition_version": 12,
  "segments": [
    { "key": "settings", "scope": "user", "preferences": [
      { "key": "theme", "state": "public", "version": 1, "type": "string", "nullable": false,
        "default": "light", "constraints": { "enum": ["light", "dark"] } }
    ] }
  ]
}
```

A preference with an options function also carries `options: { items: [{ value, label? }], source, fetchedAt, stale }`.
`source` is `function`, `fallback` or `function_error`. Drafts and retired preferences are left out.

## Errors

Every 4xx answer has this body (the texts vary, the fields do not):

```json
{ "error": "theme: not one of light, dark", "code": "not_in_enum", "key": "theme", "expected": "one of light, dark",
  "hint": "send one of the allowed values" }
```

`code` is stable and meant for programs. `hint` is one line for a person or an agent. A 5xx answer is always
`{"error":"internal error","code":"internal"}`: Prefbase logs the cause and never sends it.

| Status | Codes |
|---|---|
| 400 | `invalid_request` (a bad body or query, a write that changes nothing, a key in both `set` and `unset`), `user_required`, `user_not_allowed` |
| 401 | `unauthorized`, `login_failed` |
| 403 | `forbidden_project`, `token_read_only`, `project_token_not_allowed`, `admin_token_not_allowed`, `not_an_admin`, `cross_origin`, `function_needs_session` |
| 404 | `not_found`, `project_not_found`, `segment_not_found`, `preference_not_found`, `token_not_found`, `no_pending_revision`, `migration_not_found` |
| 409 | `already_exists`, `key_in_use`, `alias_live`, `not_draft`, `preference_draft`, `invalid_transition`, `revision_pending`, `segment_in_use`, `project_in_use`, `project_retired`, `segment_retired`, `stale_definition`, `plan_changed`, `purge_needs_preview`, `confirm_mismatch`, `migration_in_progress`, `migration_not_undoable`, `restore_window_over`, `preference_in_use` |
| 410 | `preference_retired`, `undo_expired` |
| 412 | `revision_mismatch` |
| 413, 415, 429 | `payload_too_large`, `unsupported_media_type`, `rate_limited` |
| 422 | `invalid_key`, `invalid_definition`, `invalid_default`, `invalid_pattern`, `invalid_type`, `out_of_range`, `not_in_enum`, `pattern_mismatch`, `too_long`, `too_many_items`, `unknown_field`, `missing_field`, `too_large`, `unknown_preference`, `invalid_user_id`, `weak_password`, `invalid_username`, `needs_migration`, `invalid_converter`, `convert_failed`, `not_offered` |

## The admin API

Everything the admin UI does is a call to `/api/admin`, and the CLI wraps the same calls. The groups:

| Area | Examples |
|---|---|
| Projects | List, create, update, retire, delete (a preview first, and the key typed as `confirm`) |
| Segments | Create, update, rename (the old key stays an alias), retire, restore |
| Preferences | Create a draft, read the detail, edit or discard a draft, publish, `move` (deprecate, retire, restore), rename |
| Revisions | Make, read, discard and publish the pending revision, with its class and impact |
| Migrations | Dry-run and run a migration, undo it, list the runs, replace one preference with another |
| Values | Read, set and reset the values of a project segment or of one user, without registering a user |
| Users | List the users of a project (never their values) |
| Tokens | Make, list and revoke project tokens and admin tokens |
| Audit | List the audit log, newest first, filtered by project, action prefix and actor |
| Usage | Which tokens read a preference and when, and which deprecated preferences are ready to retire |
| Definition file | Export, plan and apply a project's definition |
| Functions | Test function code, and refresh a published function |

Read each route's exact path and body in `/openapi.json`. A change that rewrites data (a migration, a purge, an apply)
is always a **dry run** that returns a **plan hash**. The real run sends that hash back. It is refused if the data
changed in between.
