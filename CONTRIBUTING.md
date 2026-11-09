# Contributing

This page is for people and AI agents who change Prefbase's code. It is also the file that coding agents should read
first.

Prefbase is a preferences service: projects, segments and typed preferences, with a lifecycle, an HTTP API, an admin UI,
a CLI and SDKs for Node, Python and Kotlin. Start with `README.md`.

## Which doc do you need?

| You are | Read |
|---|---|
| Using or operating an install, or changing its definitions | `docs/agent-guide.md`, then `docs/concepts.md` |
| Calling the HTTP API | `docs/api.md` and `GET /openapi.json` |
| Writing a function (allowed values or a default from code) | `docs/functions.md` |
| Running or backing up a server | `docs/operations.md` |
| Changing the code | This file, then the area you touch (`server/`, `ui/`, `cli/`, `sdks/*`) |

## Commands

Run from this folder (it is a bun workspace root).

- `bun install`, then `bun run build`, `bun run lint` and `bun run test`. Each runs in every workspace. Lint must stay at
  0 errors.
- `scripts/with-postgres.sh bun run --cwd server test` runs the server tests on SQLite **and** a throwaway Postgres
  (Docker). Run it for any change to SQL, a migration or a domain function.
- `scripts/check-self-contained.sh` checks that no file names the repository that hosts this copy.
- Boot a built server: `PREFBASE_DATABASE_URL=sqlite:/tmp/prefbase.db PREFBASE_PORT=<free port> node server/dist/main.js`.

## Rules for changing the code

- **TypeScript, strict, ESM.** Relative imports end in `.js`. Node 22 or later. Hono and zod on the server, React and
  Tailwind in `ui/`.
- **One SQL text for SQLite and Postgres.** Use `?` placeholders (the Postgres driver rewrites them). Ids are text
  UUIDv7, JSON is TEXT, times are BIGINT milliseconds. Use `ON CONFLICT` upserts. Run a transaction with
  `db.transaction(async (tx) => ...)` and use `tx` only inside it.
- **Migrations** are numbered files in `server/migrations`. **Never edit an applied migration**: add the next number.
  Boot refuses a changed or missing one.
- **Every route** is added with `routes.add(spec, handler)` and described with zod, so `/openapi.json` stays complete.
  A new error is a `PrefbaseError` with a `code` in the `ErrorCode` union, a status and a `hint`. Document it in
  `docs/api.md`.
- **The golden contract files** in `server/test/fixtures/contract/` record `/api/v1` requests and answers. The server
  and all three SDKs replay them. A change to an `/api/v1` answer changes them, and the SDKs must follow.
- **The admin UI:** every visible text is in `ui/src/strings.ts`. Colours are design tokens only. The server sends a
  strict Content-Security-Policy (no inline scripts or styles). Check a UI change at 1280 px and 375 px, in light and
  dark. `ui/scripts/audit.mjs` measures layout, contrast and accessibility on a running server.
- **Never log or return** a token, a password, a cookie, a function's secret or a user's value.
- **Never open a running server's SQLite file from another process** (see `docs/operations.md`).
- **A new dependency** needs a check: a release at least 7 days old, no advisory, no install script, an exact pin.
- **Keep the docs current.** A change to behaviour, a route, a command or a limit updates `README.md` or the page in
  `docs/` that describes it, in the same change.

## Where the code comes from

This repository is generated. Prefbase is developed in a private repository (the upstream), and each release is published
here as one commit. A pull request on this repository is welcome, and the maintainer ports an accepted change into the
upstream by hand. A change made directly in this repository stops the next publish until it has been ported, so it is
better to open a pull request and let it be ported than to ask for a merge.
