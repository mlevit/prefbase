# Prefbase

Prefbase is a preferences service for apps. You define **projects**, **segments** and typed **preferences**. Your apps
read and write each user's values over HTTP, through an SDK or with plain `curl`. Prefbase stores only what a user
changed, so a new default reaches every user who never changed that preference.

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

## A five-minute tour

You need Node.js 22 or later and [bun](https://bun.sh). This folder is a bun workspace root.

```sh
bun install && bun run build
PREFBASE_DATABASE_URL=sqlite:./prefbase.db node server/dist/main.js     # listens on 127.0.0.1:8841
```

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
   alias prefbase='node cli/dist/main.js'                       # until the CLI is on npm, run it from this folder
   export PREFBASE_URL=http://127.0.0.1:8841 PREFBASE_ADMIN_TOKEN=<the pba_ token>
   prefbase apply prefbase.json --create-project              # the dry run: each change and a plan hash
   prefbase apply prefbase.json --create-project --confirm <hash>
   ```

3. **Make a project token** for the app (the project's Tokens page, or `prefbase tokens create myapp --name my-app --scope rw`),
   then read and write a user's values:

   ```sh
   T=<the pbp_ token>; U=http://127.0.0.1:8841/api/v1/projects/myapp/users/user-42/segments/settings
   curl -s -H "Authorization: Bearer $T" $U
   # {"values":{"theme":"light","font_size":14},"sources":{"theme":"default","font_size":"default"},"meta":{},"revision":0}
   curl -s -X PATCH -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
     -d '{"set":{"theme":"dark"}}' $U
   ```

   The first read registered `user-42`. The write stored one override. `font_size` still follows the default.

4. **Use an SDK** instead of `curl` in an app: [Node](sdks/node/README.md), [Python](sdks/python/README.md) or
   [Kotlin](sdks/kotlin/README.md). They cache, send conditional requests, keep a last-known-good copy on disk, and
   fall back to the defaults that your app ships, so a read does not fail when the server is down.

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

Prefbase is **early software**: version 0.x, nothing is published to a registry yet, and the API may still change.
The server, the admin UI, the CLI and the three SDKs work together and have tests on SQLite and Postgres.

## Develop

- `bun run build`, `bun run lint` and `bun run test` run that script in every workspace. The tests run on SQLite.
- `scripts/with-postgres.sh <command>` runs a command with a throwaway Postgres in Docker. Run the `test` script
  through it, and the tests run on Postgres too.
- The folders: `server/` (the API and the domain), `ui/` (the admin UI), `cli/`, and `sdks/node`, `sdks/python` and
  `sdks/kotlin`.
