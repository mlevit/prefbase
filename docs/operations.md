# Running Prefbase

## Run it

Prefbase needs Node.js 22 or later. It builds with [bun](https://bun.sh). This folder is a bun workspace root.

```sh
bun install && bun run build
PREFBASE_DATABASE_URL=sqlite:./prefbase.db node server/dist/main.js
```

One process serves the API and the admin UI on one port. The server applies its database migrations when it starts.

**In a container.** `Dockerfile` builds an image that runs the server as the non-root user `node` on port 8841. The
build context is this folder: `docker build -t prefbase .`. The image sets `PREFBASE_BIND=0.0.0.0` and
`PREFBASE_DATABASE_URL=sqlite:/data/prefbase.db`. Mount a folder or a volume at `/data` to keep the database. The image
has a health check on `GET /health`. Put TLS in front of it (a reverse proxy): Prefbase speaks plain HTTP.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PREFBASE_DATABASE_URL` | `sqlite:./prefbase.db` | `sqlite:<path>` or `postgres://user:password@host:port/database` |
| `PREFBASE_PORT` | `8841` | The HTTP port |
| `PREFBASE_BIND` | `127.0.0.1` | The IP address to listen on |
| `PREFBASE_LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `PREFBASE_TRUSTED_USER_HEADER` | none | Trusted-proxy sign-in: the header that names the signed-in user |
| `PREFBASE_PROXY_SECRET` | none | Trusted-proxy sign-in: the value the proxy sends in `X-Prefbase-Proxy-Secret` (32 or more characters) |
| `PREFBASE_PROXY_ADMINS` | none | Trusted-proxy sign-in: the admin logins, comma-separated, not case-sensitive |
| `PREFBASE_COOKIE_SECURE` | `auto` | `auto`, `true` or `false`: when the session cookie is `Secure` |
| `PREFBASE_SESSION_HOURS` | `12` | How long a sign-in lasts (1 to 720) |
| `PREFBASE_UI_DIR` | the built UI next to the server | The folder with the built admin UI. `/app/ui` in the image |
| `PREFBASE_FUNCTION_ALLOWED_HOSTS` | none | Functions: the hosts `ctx.fetch` may reach, as `host` or `host:port`. Empty: no network |
| `PREFBASE_FUNCTION_ENV` | none | Functions: the names of the environment variables that `ctx.env` holds. Empty: no env |

A bad value stops the boot with exit code 1 and names each bad variable (never its value). The three trusted-proxy
variables go together: the boot stops when only some are set.

## Signing in

- **Password sign-in (the default).** Set nothing. **Make the first admin straight after the first start**: until an
  admin exists, anyone who reaches the port can make one (the server logs a warning at each start until then). Use the
  admin UI, or `POST /api/admin/setup`.
- **Behind a signing-in reverse proxy.** Set `PREFBASE_TRUSTED_USER_HEADER`, `PREFBASE_PROXY_SECRET` and
  `PREFBASE_PROXY_ADMINS`. The setup route never opens. The proxy must send the secret with every request, and must
  remove both headers from what clients send. Make the secret long and random (`openssl rand -hex 32`) and give it
  only to the proxy and to Prefbase. Prefbase compares it in constant time.
- **Tokens.** Project tokens (`pbp_`) are for apps, admin tokens (`pba_`) for the CLI. See [api.md](api.md).

## The database

- **SQLite** (the default) runs one connection in WAL mode. One process has one writer at a time, which is enough for
  most installs. **Never open the database file from another program while Prefbase runs, unless that program runs on
  the same machine and kernel as Prefbase.** WAL needs the `-wal` and `-shm` files to be shared, with working file
  locks, by every process that touches the database. A program that sees the file through a mount from another
  kernel does not share them. That means a `sqlite3` shell, a backup tool or a file copy on a macOS or Windows host
  that reaches a container's data folder through Docker Desktop or OrbStack (a VM), and also a network filesystem.
  Such a program can rebuild or checkpoint the WAL behind the server's back and **corrupt the database**. It has
  happened. To look at the data, use the API or the admin UI. To back it up from such a host, **stop Prefbase first**
  (a clean stop checkpoints the WAL and leaves one file), then copy the file. On a Linux host, or from inside the
  same container, a second process is safe. Postgres has no such limit.
- **Postgres** uses a connection pool. Schema migrations hold an advisory lock, so several processes may start at once.
- **Migrations.** Files in `server/migrations`, numbered. Prefbase refuses to start if an applied migration changed, is
  missing, or if a new one is numbered below an applied one. Never edit an applied migration: add the next number.
- **Retention.** The stored values of a retired preference are kept until you purge them (not before 90 days after
  the retirement). A migration's undo copy is kept 30 days. The audit log is kept.

## Backup and restore

The HTTP API has no backup route. `prefbase backup` runs **on the machine that holds the database**:

```sh
PREFBASE_DATABASE_URL=sqlite:/var/lib/prefbase/prefbase.db prefbase backup --out backup.db   # SQLite: VACUUM INTO
PREFBASE_DATABASE_URL=postgres://... prefbase backup --out backup.dump                       # Postgres: pg_dump
```

- **SQLite on the same machine and kernel as the server:** `prefbase backup` writes a consistent snapshot while the
  server runs.
- **SQLite in a container on Docker Desktop or OrbStack (a VM), or on a network filesystem:** do not run it against
  the mounted file while the server runs (see "The database"). Stop the container, run `prefbase backup` or copy the
  one `prefbase.db` file, then start the container.
- **Postgres:** `pg_dump --format=custom` must be installed, at the server's major version or newer.

It refuses to overwrite a file. Restore a SQLite snapshot by stopping Prefbase, putting the file where the database was,
deleting the old `-wal` and `-shm` files, and starting it. Restore a Postgres dump with `pg_restore`. Back up before you
upgrade, and before any migration of stored values. Check a backup: open the copy (the copy, not the live file) with
`sqlite3 <copy> "PRAGMA integrity_check"`.

## Upgrading

Stop, deploy the new version, start. The migrations run at start. Back up first. A change of the HTTP API is a change of
`/openapi.json`: diff it. The SDKs check every value against the `prefbase.json` an app ships, so an app that has not
updated survives a new value.

## Security checklist

- Make the first admin at once, or use trusted-proxy sign-in.
- Serve it over TLS. Set `PREFBASE_COOKIE_SECURE=true` if a proxy hides the scheme from it.
- Give apps `ro` project tokens when they only read. Revoke a token when its job ends.
- Treat an admin token like a password. Never put it on a command line (the CLI refuses that), in a log, or in git.
- Keep `PREFBASE_FUNCTION_ALLOWED_HOSTS` and `PREFBASE_FUNCTION_ENV` short, and the **functions scope** rare. See the risk
  in [functions.md](functions.md).
- Prefbase logs one line per request (method, path, status, time). A log never holds a header, a body, a cookie, a
  token or a value. A user id is part of the path, so it is in the log.
- Setup and sign-in allow 10 tries per client address and 100 in all per 5 minutes. Behind a proxy all clients share one
  address, so the limit is shared.
- **Health.** `GET /health` is open and says nothing else. Use it for the container check and a monitor.
