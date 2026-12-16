# prefbase (Node SDK)

The Node.js client of [Prefbase](../../README.md). An app reads and writes the preferences of its users through it.

- No runtime dependencies. It uses the global `fetch`, `node:fs`, `node:crypto` and `node:path`.
- Node 22 or later. It works from ES modules (`import`) and from CommonJS (`require`).
- TypeScript types are included. You pass your own interface to type the values of a segment.
- A read does not fail while the SDK has some older value or a default to give.

## Install

Nothing is published to npm. Build the SDK in a checkout of the repository, then install it from its folder:

```sh
bun install && bun run build          # in the checkout
bun add /path/to/prefbase/sdks/node   # in your app
```

`import` and `require` both work after that.

## Quickstart

```ts
import { readFileSync } from "node:fs";
import { createPrefbase } from "prefbase";

interface Settings {
  theme: "light" | "dark";
  fontSize: number;
}

const prefbase = createPrefbase({
  url: "http://127.0.0.1:8841",
  token: process.env.PREFBASE_TOKEN!, // a project token, `pbp_...`
  project: "myapp",
  definition: JSON.parse(readFileSync(new URL("./prefbase.json", import.meta.url), "utf8")),
  cacheDir: "./.prefbase-cache",
});

// The app has already identified its user. The id is 1 to 256 characters.
const settings = prefbase.user("user-42").segment<Settings>("settings");

const { values, sources, stale } = await settings.get(); // values.theme === "light"
await settings.set({ theme: "dark", fontSize: 18 }); // resolves with the new state
await settings.reset("fontSize"); // the default applies again
```

A project-scope segment has no user: `prefbase.segment<Global>("global")`. It has the same methods.

## Options

| Option | Default | Meaning |
|---|---|---|
| `url` | | The base URL of the server. |
| `token` | | A project token. The SDK sends it in the `Authorization` header and nowhere else. |
| `project` | | The project key. |
| `definition` | none | The parsed `prefbase.json` of the app (see "Ship prefbase.json"). |
| `cacheDir` | none | A folder for the last-known-good copy of each segment. Without it, the SDK keeps no copy on disk. |
| `ttlMs` | `30000` | How long a value counts as fresh. |
| `timeoutMs` | `2000` | How long one request may take. |
| `logger` | `console` | An object with `warn(message)`. |
| `fetch` | global `fetch` | A `fetch` function, for a proxy or a test. |

`createPrefbase` throws a `TypeError` for a bad option. It makes no request.

## Methods

A segment handle (`prefbase.user(id).segment(name)` or `prefbase.segment(name)`) has:

| Method | Does |
|---|---|
| `get()` | Reads the segment. It resolves with `{ values, sources, meta, revision, stale }`. |
| `refresh()` | Asks the server now, whatever the TTL says. It never rejects (see "Settings without waiting"). |
| `set(patch, { ifRevision }?)` | Writes values. The server refuses the write with 412 when the segment is no longer at `ifRevision`. The copy in memory then expires, so the next `get()` reads the new revision. |
| `unset(...keys)`, `reset(key)` | Remove the user's values, so the defaults apply again. `reset(key)` is `unset(key)`. |
| `update({ set?, unset? }, { ifRevision }?)` | Sets and unsets in one request. The server applies both or neither. |
| `explain(key)` | Shows why the user sees the value of `key`. It never registers a user. |
| `options(key)` | The values a write may set now, for a preference with an options function (see "Options from a function"). |
| `getSync()` | Returns the best copy the SDK has, without waiting (see "Settings without waiting"). |

The client has `definitions()` (the published definitions of the project) and `invalidate()` (drop every value and
the definitions in memory, so the next read asks the server).

`sources[key]` says where a value comes from: `user`, `project`, `default`, or `incompatible` (see below).

After a preference is renamed, the server keeps the old key for a while. A read then has both keys with the same value,
and `meta[oldKey].alias_of` names the new key. `explain(oldKey)` explains the new key's preference and sets `alias_of`
too. Move your code to the new key before the old one ends.

## What a read does

1. A value in memory that is younger than `ttlMs` is the answer. No request is sent.
2. Otherwise the SDK asks the server. It sends the stored ETag in `If-None-Match`. The server hashes the whole body,
   the revision included, so a 304 means the stored state is still right, and it renews the entry. A changed default
   gives a 200 with the new value.
3. A GET gets one quick retry after a network error, and after a 502, 503 or 504.
4. If the server gives no usable answer, the SDK falls back in this order and sets `stale: true`:
   1. the value in memory, even when it has expired,
   2. the copy on disk (`cacheDir`),
   3. the defaults in the `prefbase.json` of the app.
5. If none of these exists, `get()` rejects with `PrefbaseUnavailableError`.

Callers that read the same segment at the same time share one request. A write returns the new state and puts it in
the cache at once. The SDK keeps at most 1000 segments in memory. The copies on disk are not limited.

The copy on disk is one file per project, user and segment. The name is a hash, the mode is 0600, and the SDK writes
a temporary file and renames it, so a reader never sees half a file. A damaged file is ignored. **The copy on disk
covers reads, not writes.**

## Options from a function

On the server, a preference can carry an **options function**: code that an admin wrote, which returns the values a
user may choose, often from another API. A preference can also carry a **default function**, which returns its
default. The server runs both in the background and keeps their results. A read never waits for them.

- `options(key)` resolves with `{ items, source, fetchedAt, fallback, stale }`:
  - `items`: the values a write may set now, each `{ value, label? }`. What `value` is depends on the type (see "What
    an option is" below). Each call gives you your own copy.
  - `source`: `function` (the function's result), `function_error` (the last run failed, so the server serves the last
    good result, or the fallback), `fallback` (no run has finished yet), or `shipped` (the fallback of your
    `prefbase.json`, because the SDK could not reach the server).
  - `fetchedAt`: when the function made the list, or `null` for a fallback list.
  - `fallback`: `true` when `items` is a fallback list, not a function's result.
  - `stale`: `true` when the list may be out of date: the server says so (the result is past its TTL, or the last run
    failed), or the SDK answers from a stored copy or from `prefbase.json`.
- It resolves with `null` when the preference has no options function.
- A default function needs nothing from you. Its result is the value of `get()`, with `sources[key] === "default"`.
  After a failure, the SDK falls back to the default of `prefbase.json`, as for any default.

### What an option is

Options work on every type. `value` is never `null` and never a list.

| Type | An option's `value` | A write must offer |
|---|---|---|
| `int`, `double`, `string`, `bool` | A whole value: a number, a string or a boolean | A value other than the stored one |
| `list` of scalars | One item | Each item that the stored list does not hold |
| `list` of objects | One whole item: an object of the element's fields | Each object that the stored list does not hold. Two objects with their fields in another order are one option |
| `map` | One key: a string | Each key that the stored map does not hold. Each entry's value still follows the element and the constraints |

The two examples use a segment `home` with no type of its own:

```ts
const home = prefbase.user(userId).segment("home");
```

A map whose options are its keys. Here `labels` is a `map` of `string`, and its function returns
`[{ value: "work", label: "Work" }, { value: "home", label: "Home" }]`:

```ts
const places = (await home.options("labels"))?.items ?? [];
// places: [{ value: "work", label: "Work" }, { value: "home", label: "Home" }]
await home.set({ labels: { work: "Acme" } }); // "work" is on offer, and the value is any string
```

A list of objects whose options are whole objects. Here `contacts` is a `list` of `{ id: int, name: string }`:

```ts
const people = (await home.options("contacts"))?.items ?? [];
// people: [{ value: { id: 1, name: "Ann" }, label: "Ann" }, { value: { id: 2, name: "Bob" }, label: "Bob" }]
await home.set({ contacts: people.slice(0, 1).map((p) => p.value) }); // send the object back as it is
```

In `prefbase.json` a fallback item is a bare scalar or `{ value, label? }`. An object option is always written
`{ "value": { ... } }`: the server refuses a bare object, and the SDK leaves one out.

What `options(key)` does. It reads the project's definitions (`GET /definitions`) and keeps them like a segment:

1. Definitions in memory that are younger than `ttlMs` are the answer. No request is sent.
2. Otherwise the SDK asks the server, and keeps the answer in memory and on disk (`cacheDir`). `definitions()` fills
   the same copy.
3. If the server gives no usable answer, the SDK logs one warning per outage and falls back in this order, with
   `stale: true`:
   1. the definitions in memory, even when they have expired,
   2. the copy on disk, so a restart with the server down still offers the list,
   3. the fallback list in `prefbase.json`.
4. If none of these exists, `options(key)` rejects with `PrefbaseUnavailableError`.

What the server and the SDK check:

- **A write** of a value that the options do not offer now fails with `PrefbaseError` code `not_offered` (422). The
  SDK cannot check this itself, because the options change on the server.
- **A read never drops a stored value because the options changed.** A stored value that is no longer offered is
  still served, and `meta[key].not_offered` is `true`. Show it, and let the user pick again.
- **The `prefbase.json` check** covers the type and the constraints of such a preference, as for any other. It never
  checks a value against the fallback list.

### Worked example: genres from an API

A TV app lets each user turn genres on and off. The genres come from a media API. The admin gives the preference
`media.genres` (a `list` of `string`) an options function that calls the API, with a fallback list. The app never
holds the API's key: the server does.

```ts
import { PrefbaseError } from "prefbase";

interface Media {
  genres: string[];
}

const media = prefbase.user(userId).segment<Media>("media");

// The genres to show, with their labels. This works with the server down: a stored copy, or prefbase.json.
const offered = await media.options("genres");
const choices = offered?.items ?? [];

// What the user has on now. A genre that the API no longer has stays on, and the read marks it.
const { values, meta } = await media.get();
console.log(`on: ${values.genres.join(", ")}`);
if (meta.genres?.not_offered === true) {
  // values.genres holds a genre that is not in choices: show it as "no longer available".
}

try {
  await media.set({ genres: ["drama", "western"] });
} catch (error) {
  if (error instanceof PrefbaseError && error.code === "not_offered") {
    // The list changed since the app read it: read options("genres") again and let the user choose.
  } else {
    throw error;
  }
}
```

`prefbase export` writes the preference with its fallback in `functions.options.fallback`. Ship that file as
`prefbase.json`: the SDK reads the fallback from there (or from `options.items` of a saved `GET /definitions`), and it
never reads the function's source.

## Ship prefbase.json

Every app ships a `prefbase.json` and passes it as `definition`. It has the shape of `GET /definitions`, plus the
project key. A later Prefbase CLI will export it (`prefbase export`). You can also write it by hand:

```json
{
  "project": "myapp",
  "definition_version": 3,
  "segments": [
    {
      "key": "settings",
      "scope": "user",
      "preferences": [
        { "key": "theme", "type": "string", "nullable": false, "default": "light", "constraints": { "enum": ["light", "dark"] } },
        { "key": "fontSize", "type": "int", "nullable": false, "default": 14, "constraints": { "min": 8, "max": 40 } }
      ]
    }
  ]
}
```

Commit it with the app, and ship it with the app. It does three jobs:

- **It is the last fallback.** On a cold start with the server down, the app gets these defaults.
- **The SDK checks every value against it.** This covers a fresh value, a stale value and a copy from disk. The
  checks are the server's rules: the type (an `int` refuses 2.5), `nullable`, `enum`, `min`, `max`, `pattern`,
  `maxLength`, `maxItems`, and list, map and object elements. A value that does not fit gets the default of the
  file instead, with `sources[key] === "incompatible"`. The SDK logs one warning per key. This protects an old app
  after the server widens an enum or allows `null`.
- **It shows when the app is behind.** `definitions()` logs once when the server's `definition_version` is higher than
  the one in the file.

A key that the file does not list passes through unchanged. A listed key that the server no longer sends gets the
default of the file. A preference of type `function`, and a type this SDK does not know, are not checked.

A deprecated preference logs one warning per key and process, with its sunset date and its replacement.

## Errors

- **`PrefbaseError`**: the server refused the request with a 4xx status. It has `status`, `code`, `key`, `expected`
  and `hint`. Example: `set({ fontSize: 2.5 })` gives `status` 422, `code` `invalid_type`, `key` `fontSize`,
  `expected` `int, from 8 to 40`.
- **`PrefbaseUnavailableError`**: the SDK got no answer. A read rejects with it only when it has no fallback. A write
  rejects with it when the request fails or times out, or when the server answers 5xx. It has `reason` and
  `status`. The SDK never retries a write and never queues one, so the write is not lost silently. After a timeout the
  write may still have happened: read the segment again.

`definitions()` and `explain()` are not reads that fall back. They reject with the same two errors.

## Settings without waiting

Some code cannot `await`: a module that reads its settings at load time, or a job that reads them in many places.
Two calls serve it.

- `getSync()` returns a copy at once, with no request. It picks the first of these:
  1. the copy in memory, which `get()`, `set()` and `refresh()` store,
  2. the copy on disk (`cacheDir`),
  3. the defaults of `prefbase.json`.

  It returns `null` when it has none of them. It never throws. `stale` is `true` unless the copy in memory is younger
  than `ttlMs`. The first call reads the file on disk. Later calls use memory.
- `refresh()` asks the server now, with the stored ETag, so an unchanged state costs one 304. It stores the answer in
  memory and on disk. It never rejects: it resolves with the fresh state, or with `null` when the server gave no
  usable answer. After a `null`, `getSync()` keeps returning the last copy.

### A CommonJS job that launchd starts

A job that a service manager such as launchd restarts reads its settings when it starts, and a timer keeps them
fresh. Nothing in the job needs to `await` a setting.

```js
// settings.js (CommonJS)
const { createPrefbase } = require("prefbase");

const segment = createPrefbase({
  url: process.env.PREFBASE_URL,
  token: process.env.PREFBASE_TOKEN,
  project: "myapp",
  definition: require("./prefbase.json"),
  cacheDir: "/var/tmp/myapp-prefbase", // a folder that the job can write
}).segment("settings"); // a project-scope segment

// The first call reads the copy on disk, or the defaults of prefbase.json. It sends no request.
function settings() {
  return segment.getSync()?.values ?? {};
}

// Call it once at start-up, and do not wait for it. The timer does not keep the process alive.
function keepFresh(everyMs = 30_000) {
  void segment.refresh();
  setInterval(() => void segment.refresh(), everyMs).unref();
}

module.exports = { settings, keepFresh };
```

At the first start the server may be down. The job gets the defaults of `prefbase.json`. At every later start it gets the
copy on disk, which the last `refresh()` or write saved. A change on the server reaches `settings()` within one timer
period. A value that does not fit `prefbase.json` is replaced by the default of the file, as for `get()`.

## Logs and the token

The SDK logs a warning when a read falls back (once per outage, for each user and segment), when a value is incompatible, when a
preference is deprecated, when `prefbase.json` is behind, and when it cannot write the copy on disk. A log line never
holds a value or a user id. The token is in the `Authorization` header only. The SDK removes it from every error
message, reason and log line.

## Develop

From this folder:

- `bun run build` builds `dist/esm` and `dist/cjs` with their declarations.
- `bun run lint` runs the type check and ESLint.
- `bun run test` builds, then runs the tests. They use a fake server that follows the `/api/v1` contract, and they
  replay the golden contract files of the server (`../../server/test/fixtures/contract/`) through the SDK. Some tests load
  the built package with `require("prefbase")` and `import "prefbase"` in a child process.
