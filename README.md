# Prefbase

[![CI](https://github.com/mlevit/prefbase/actions/workflows/ci.yml/badge.svg)](https://github.com/mlevit/prefbase/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A preferences service for apps.** Define typed preferences once, let your apps read and write each user's values over
HTTP, and change them later without breaking an app that has not updated.

![Raising a limit in the admin UI: save a pending revision, read its impact, publish it](docs/images/demo.gif)

Prefbase is for the settings that belong to a person, such as a theme, a font size, a notification digest or a reading goal,
and for the settings that belong to the whole project, such as an upload limit or a maintenance banner. You define
**projects**, **segments** and typed **preferences**. Your apps read and write each user's values through an SDK or with
plain `curl`. Prefbase stores only what a user changed, so a new default reaches every user who never changed that preference.

- **Typed.** `int`, `double`, `string`, `bool`, `list` and `map`, with a default and rules (`enum`, `min`, `max`,
  `pattern`, `maxLength`, `maxItems`). A bad value is refused with a code and a hint.
- **Per user or per project.** A segment holds either each user's own values or one set of values for the whole
  project. Users register themselves on their first read.
- **A lifecycle.** A preference is `draft`, `public`, `deprecated` or `retired`. You can rename it, replace it or
  change its type, and an old app keeps working.
- **Safe changes.** An edit of a live preference is a pending revision that you preview and publish. A change that
  rewrites stored values is a dry run first, then a confirm with a plan hash, and you can undo it for 30 days.
- **Functions.** The allowed values of a preference, or its default, can come from code that Prefbase runs in a
  sandbox. The code can call an API. Example: a list of genres that comes from a media service.
- **Tools for people and agents.** A web admin UI, a CLI with `--json` and fixed exit codes, an OpenAPI document, and
  SDKs for Node, Python and Kotlin (Android and the JVM). Every error has a `code` and a `hint`.
- **One process.** SQLite by default, or Postgres. It serves the API and the admin UI on one port, from one container
  image.

## The admin UI

The screenshots show a made-up project, Lumen, an e-reader app with 24 readers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img alt="The Lumen project: its segments and preferences, with their types, states and defaults" src="docs/images/overview-light.png">
</picture>

*A project holds segments, and a segment holds preferences. Each row shows the type, the state and the default.*

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/lifecycle-dark.png">
  <img alt="A pending revision of the accent preference, with its change class, a before and after table and its impact" src="docs/images/lifecycle-light.png">
</picture>

*A change to a live preference is a pending revision. Before you publish it, you see how risky it is, what changes, and how
many stored values it touches.*

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/functions-dark.png">
  <img alt="An options function: its status, the options on offer and its code" src="docs/images/functions-light.png">
</picture>

*The allowed values of a preference can come from code that runs in a sandbox on the server. Apps always get the last
good result, or a fallback.*

## When to use Prefbase, and when not

Use it when:

- Many users each have their own typed settings, and you want to change a default or a rule without shipping a release.
- An old app version must keep working while you rename, replace or retire a preference.
- You want to ask why a user sees a value, to see every change in an audit log, and to preview a change before it reaches users.
- You want to run one small service yourself, on SQLite or Postgres.

Do not use it as:

- **A secrets store.** Values are stored as plain JSON in your database.
- **A feature-flag or experiment service.** There are no targeting rules, percentage rollouts or experiment assignment. A
  segment holds either each user's own values or one set for the whole project.
- **A place for large data.** A value is at most 64 KB.
- **A push channel.** Apps read when they choose to. The SDKs cache and send conditional requests, but the server does not
  push a change to an app.

## Quick start

You need Node.js 22 or later and [bun](https://bun.sh), or Docker.

**From a checkout:**

```sh
git clone https://github.com/mlevit/prefbase.git && cd prefbase
bun install && bun run build
PREFBASE_DATABASE_URL=sqlite:./prefbase.db node server/dist/main.js     # listens on 127.0.0.1:8841
```

**With Docker:** the image serves the API and the admin UI on port 8841 and keeps its SQLite database in `/data`.

```sh
docker build -t prefbase .
docker run -d --name prefbase -p 127.0.0.1:8841:8841 -v prefbase-data:/data prefbase
```

Prefbase speaks plain HTTP, so put TLS in front of it before you expose it ([docs/operations.md](docs/operations.md)). The
rest of this page uses `http://127.0.0.1:8841`.

A tour of the first five minutes:

1. **Make the first admin, straight away.** Until an admin exists, anyone who reaches the port can make one.

   ```sh
   curl -i -c jar.txt -X POST http://127.0.0.1:8841/api/admin/setup \
     -H 'Content-Type: application/json' -d '{"username":"admin","password":"<12 or more characters>"}'
   ```

   Open `http://127.0.0.1:8841` and sign in to the admin UI. Make an **admin token** (`pba_...`) on the Admin tokens
   page for the CLI.

2. **Define a project in a file** (`prefbase.json`):

   ```json
   {
     "project": "myapp",
     "definition_version": 0,
     "segments": [
       {
         "key": "settings",
         "scope": "user",
         "preferences": [
           { "key": "theme", "type": "string", "default": "light", "constraints": { "enum": ["light", "dark"] } },
           { "key": "font_size", "type": "int", "default": 14, "constraints": { "min": 8, "max": 40 } }
         ]
       }
     ]
   }
   ```

   ```sh
   alias prefbase='node cli/dist/main.js'                       # run the CLI from the checkout
   export PREFBASE_URL=http://127.0.0.1:8841 PREFBASE_ADMIN_TOKEN=<the pba_ token>
   prefbase apply prefbase.json --create-project              # the dry run: each change and a plan hash
   prefbase apply prefbase.json --create-project --confirm <hash>
   ```

3. **Make a project token** for the app (the project's Tokens page, or `prefbase tokens create myapp --name my-app --scope rw`),
   then read and write a user's values:

   ```sh
   T=<the pbp_ token>; U=http://127.0.0.1:8841/api/v1/projects/myapp/users/user-42/segments/settings
   curl -s -H "Authorization: Bearer $T" $U
   # {"values":{"font_size":14,"theme":"light"},"sources":{"font_size":"default","theme":"default"},"meta":{},"revision":0}
   curl -s -X PATCH -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
     -d '{"set":{"theme":"dark"}}' $U
   ```

   The first read registered `user-42`. The write stored one override. `font_size` still follows the default.

4. **Use an SDK** instead of `curl` in an app: [Node](sdks/node/README.md), [Python](sdks/python/README.md) or
   [Kotlin](sdks/kotlin/README.md). They cache, send conditional requests, keep a last-known-good copy on disk, and
   fall back to the defaults that your app ships, so a read does not fail when the server is down. Nothing is published to
   a registry, so each SDK's README says how to install it from this checkout.

## Documentation

| Read this | To learn |
|---|---|
| [docs/concepts.md](docs/concepts.md) | The data model, the types and rules, how a value resolves, the lifecycle, revisions, migrations and definition files. |
| [docs/api.md](docs/api.md) | The HTTP API: sign-in and tokens, every `/api/v1` route with examples, headers, and the error codes. |
| [docs/functions.md](docs/functions.md) | Allowed values and defaults from code: the contract, the limits, the security model and a worked example. |
| [docs/operations.md](docs/operations.md) | Configuration, the database, backup and restore, upgrades, a security checklist. |
| [docs/agent-guide.md](docs/agent-guide.md) | For AI agents and scripts: recipes, exit codes, what to do on each error, and what never to do. |
| [cli/README.md](cli/README.md) | Every CLI command. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | For people and agents who change the code: commands, conventions and rules. |
| `GET /openapi.json` | Every route of a running server, with its schemas. It is the authority for the HTTP API. |

## Status

Prefbase is **early software**: version 0.x, and the API may still change. Nothing is published to a registry (npm, PyPI
or Maven Central): you install the CLI and the SDKs from a checkout. This repository's CI tests the server on SQLite and
Postgres, and also tests the admin UI, the CLI and the Node and Python SDKs. The Kotlin SDK has its own Gradle build, and its
tests run only in the maintainer's own CI, because this repository has no Gradle wrapper yet.

## Develop

- `bun run build`, `bun run lint` and `bun run test` run that script in every workspace. The tests run on SQLite.
- `scripts/with-postgres.sh <command>` runs a command with a throwaway Postgres in Docker. Run the `test` script
  through it, and the tests run on Postgres too.
- The folders: `server/` (the API and the domain), `ui/` (the admin UI), `cli/`, and `sdks/node`, `sdks/python` and
  `sdks/kotlin`.
- The screenshots and the demo GIF come from `ui/scripts/demo-seed.mjs` (the Lumen project) and
  `ui/scripts/screenshots.mjs`. `ui/scripts/demo-video.mjs` records the video that the GIF is made from.

## Security

Report a vulnerability privately: see [SECURITY.md](SECURITY.md). Do not open a public issue for it.

## License

[MIT](LICENSE).
