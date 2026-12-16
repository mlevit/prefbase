# prefbase (Python SDK)

The Python client of [Prefbase](../../README.md). An app reads and writes the preferences of its users through it.

- No dependencies. It uses the standard library only: `urllib.request`, `json`, `threading`, `hashlib`.
- Python 3.9 or later. The package has type hints and a `py.typed` marker.
- It is synchronous and thread-safe. One client serves every thread of a process.
- A read does not fail while the SDK has some older value or a default to give.

It does the same as the [Node SDK](../node/README.md), with Python names. Version 0.1.0 is not published to a registry. Install it
from this checkout (see Install).

## Install

Install it from this folder. The build needs `setuptools` 61 or later, which `pip` fetches for you:

```sh
pip install ./sdks/python
```

Or copy the `prefbase/` folder inside this folder into your project, or put this folder on `PYTHONPATH`.

## Quickstart

```python
import json
import os

from prefbase import Prefbase

with open("prefbase.json", encoding="utf-8") as file:
    shipped = json.load(file)

prefbase = Prefbase(
    url="http://127.0.0.1:8841",
    token=os.environ["PREFBASE_TOKEN"],  # a project token, `pbp_...`
    project="myapp",
    definition=shipped,
    cache_dir="./.prefbase-cache",
)

# The app has already identified its user. The id is 1 to 256 characters.
settings = prefbase.user("user-42").segment("settings")

state = settings.get_all()  # values, sources, meta, revision, stale
theme = settings.get("theme")  # one value: state.values.get("theme")
settings.set({"theme": "dark", "font_size": 18})  # returns the new state
settings.reset("font_size")  # the default applies again
```

A project-scope segment has no user: `prefbase.segment("global")`. It has the same methods.

## Options

All options are keyword arguments.

| Option | Default | Meaning |
|---|---|---|
| `url` | | The base URL of the server. |
| `token` | | A project token. The SDK sends it in the `Authorization` header and nowhere else. |
| `project` | | The project key. |
| `definition` | none | The parsed `prefbase.json` of the app (see "Ship prefbase.json"). |
| `cache_dir` | none | A folder (a `str` or a `Path`) for the last-known-good copy of each segment. Without it, the SDK keeps no copy on disk. |
| `ttl` | `30` | How long a value counts as fresh, in seconds. |
| `timeout` | `2` | How long one request may take, in seconds. |
| `logger` | `logging.getLogger("prefbase")` | An object with a `warning(message)` method. |
| `transport` | `urllib` | A function that sends one request. It is for a test or a special network. See `prefbase._http.Transport`. |

`Prefbase(...)` raises `TypeError` or `ValueError` for a bad option. It makes no request.

## Methods

A segment handle (`prefbase.user(id).segment(name)` or `prefbase.segment(name)`) has:

| Method | Does |
|---|---|
| `get_all()` | Reads the segment. It returns a `SegmentState` with `values`, `sources`, `meta`, `revision` and `stale`. |
| `get(key, default=None)` | The value of one key: `get_all().values.get(key, default)`. |
| `refresh()` | Asks the server now, whatever the TTL says. It never raises: it returns the fresh state, or `None`. |
| `set(values, if_revision=None)` | Writes values. `values` is a dict, because a key may hold `.` or `-`. |
| `unset(*keys)`, `reset(key)` | Remove the user's values, so the defaults apply again. `reset(key)` is `unset(key)`. |
| `update(set=None, unset=None, if_revision=None)` | Sets and unsets in one request. The server applies both or neither. |
| `explain(key)` | Shows why the user sees the value of `key`. It never registers a user. It returns the server's dict. |
| `options(key)` | The values a write may set now, for a preference with an options function (see "Options from a function"). |

With `if_revision`, the server refuses the write with 412 (`revision_mismatch`) when the segment is no longer at that
revision. The copy in memory then expires, so the next `get_all()` reads the new revision.

The client has `definitions()` (the published definitions of the project, a dict) and `invalidate()` (drop every
value and the definitions in memory, so the next read asks the server).

`sources[key]` says where a value comes from: `user`, `project`, `default`, or `incompatible` (see below).

`SegmentState` holds copies. Change its dictionaries as you like: the cache does not change.

After a preference is renamed, the server keeps the old key for a while. A read then has both keys with the same value,
and `meta[old_key]["alias_of"]` names the new key. Move your code to the new key before the old one ends.

There is no `get_sync()`. Every call is synchronous. A job that must not wait for the network at start-up calls
`refresh()` from a timer thread, and reads with `get_all()` (which answers from memory inside the TTL).

## What a read does

1. A value in memory that is younger than `ttl` is the answer. No request is sent.
2. Otherwise the SDK asks the server. It sends the stored ETag in `If-None-Match`. The server hashes the whole body,
   the revision included, so a 304 means the stored state is still right, and it renews the entry. A changed default
   gives a 200 with the new value.
3. A GET gets one quick retry (after 0.1 s) after a network error, and after a 502, 503 or 504.
4. If the server gives no usable answer, the SDK falls back in this order and sets `stale=True`:
   1. the value in memory, even when it has expired,
   2. the copy on disk (`cache_dir`),
   3. the defaults in the `prefbase.json` of the app.
5. If none of these exists, `get_all()` raises `PrefbaseUnavailableError`.

Threads that read the same segment at the same time share one request. A write returns the new state and puts it in the
cache at once. The SDK keeps at most 1000 segments in memory. The copies on disk are not limited.

## What happens when something fails

| Situation | A read (`get_all`, `get`) | A write (`set`, `unset`, `reset`, `update`) |
|---|---|---|
| The server answers | The fresh value, `stale=False`. | The new state. |
| The server is down, slow, answers 5xx, or sends a body that is not a segment | The copy in memory, else the copy on disk, else the defaults of `prefbase.json`, with `stale=True`. One warning per outage. | Raises `PrefbaseUnavailableError`. Nothing is queued or retried. The copy on disk does not help a write. |
| Nothing to fall back on | Raises `PrefbaseUnavailableError`. | Raises `PrefbaseUnavailableError`. |
| The server answers 4xx (a revoked token, a segment that is gone) | The same fallbacks, with one warning that names the status and code. | Raises `PrefbaseError` with `status`, `code`, `key`, `expected` and `hint`. |
| The write does not fit the definition | Not applicable. | Raises `PrefbaseError` (422) with the server's `code`, for example `invalid_type`. |
| The server sends a value that does not fit `prefbase.json` | The default of `prefbase.json`, `sources[key] == "incompatible"`, one warning per key. | The same, in the state that the write returns. |
| A preference is deprecated | The value, and one warning per key with the sunset date and the replacement. | The same. |

`definitions()` and `explain()` are not reads that fall back. They raise the same two errors as a write. `options(key)`
does fall back, as a read does (see "Options from a function").

After a timeout, a write may still have happened. Read the segment again to see.

### The errors

- **`PrefbaseError`**: the server refused the request with a 4xx status. It has `status`, `code`, `key`, `expected` and
  `hint`. Example: `set({"font_size": 2.5})` gives `status` 422, `code` `invalid_type`, `key` `font_size`,
  `expected` `int, from 8 to 40`.
- **`PrefbaseUnavailableError`**: the SDK got no answer. It has `reason` and `status` (`None` when no response came).

## Options from a function

On the server, a preference can carry an **options function**: code that an admin wrote, which returns the values a
user may choose, often from another API. A preference can also carry a **default function**, which returns its
default. The server runs both in the background and keeps their results. A read never waits for them.

- `options(key)` returns an `Options` with `items`, `source`, `fetched_at`, `fallback` and `stale`:
  - `items`: the values a write may set now. Each is an `OptionItem` with `value` and `label` (`None` when the
    function gives no label). What `value` is depends on the type (see "What an option is" below).
  - `source`: `"function"` (the function's result), `"function_error"` (the last run failed, so the server serves the
    last good result, or the fallback), `"fallback"` (no run has finished yet), or `"shipped"` (the fallback of your
    `prefbase.json`, because the SDK could not reach the server).
  - `fetched_at`: when the function made the list, in milliseconds since the epoch, or `None` for a fallback list.
  - `fallback`: `True` when `items` is a fallback list, not a function's result.
  - `stale`: `True` when the list may be out of date: the server says so (the result is past its TTL, or the last run
    failed), or the SDK answers from a stored copy or from `prefbase.json`.
- It returns `None` when the preference has no options function.
- A default function needs nothing from you. Its result is the value of `get_all()`, with `sources[key] == "default"`.
  After a failure, the SDK falls back to the default of `prefbase.json`, as for any default.

### What an option is

Options work on every type. `value` is never `None` and never a list.

| Type | An option's `value` | A write must offer |
|---|---|---|
| `int`, `double`, `string`, `bool` | A whole value: an `int`, a `float`, a `str` or a `bool` | A value other than the stored one |
| `list` of scalars | One item | Each item that the stored list does not hold |
| `list` of objects | One whole item: a `dict` of the element's fields | Each object that the stored list does not hold. Two objects with their fields in another order are one option |
| `map` | One key: a `str` | Each key that the stored map does not hold. Each entry's value still follows the element and the constraints |

A map whose options are its keys. Here `labels` is a `map` of `string`:

```python
places = settings.options("labels")
# places.items == [OptionItem("work", "Work"), OptionItem("home", "Home")]
settings.set({"labels": {"work": "Acme"}})  # "work" is on offer, and the value is any string
```

A list of objects whose options are whole objects. Here `contacts` is a `list` of `{ id: int, name: string }`:

```python
people = settings.options("contacts")
# people.items == [OptionItem({"id": 1, "name": "Ann"}, "Ann"), OptionItem({"id": 2, "name": "Bob"}, "Bob")]
settings.set({"contacts": [people.items[0].value]})  # send the dict back as it is
```

An `OptionItem` cannot be assigned to. A `dict` value is your own copy: changing it changes nothing in the SDK's
cache. Because a `dict` cannot be hashed, an `OptionItem` with a `dict` value cannot go in a `set` or be a dict key.
In `prefbase.json` a fallback item is a bare scalar or `{"value": ..., "label": ...}`. An object option is always
written `{"value": {...}}`: the server refuses a bare object, and the SDK leaves one out.

What `options(key)` does. It reads the project's definitions (`GET /definitions`) and keeps them like a segment:

1. Definitions in memory that are younger than `ttl` are the answer. No request is sent.
2. Otherwise the SDK asks the server, and keeps the answer in memory and on disk (`cache_dir`). `definitions()` fills
   the same copy. Threads that ask at the same time share one request.
3. If the server gives no usable answer, the SDK logs one warning per outage and falls back in this order, with
   `stale=True`:
   1. the definitions in memory, even when they have expired,
   2. the copy on disk, so a restart with the server down still offers the list,
   3. the fallback list in `prefbase.json`.
4. If none of these exists, `options(key)` raises `PrefbaseUnavailableError`.

What the server and the SDK check:

- **A write** of a value that the options do not offer now raises `PrefbaseError` with `code == "not_offered"` (422).
  The SDK cannot check this itself, because the options change on the server.
- **A read never drops a stored value because the options changed.** A stored value that is no longer offered is
  still served, and `meta[key]["not_offered"]` is `True`. Show it, and let the user pick again.
- **The `prefbase.json` check** covers the type and the constraints of such a preference, as for any other. It never
  checks a value against the fallback list.
- `explain(key)` has a `functions` block for such a preference. It is the server's dict, so its keys keep the server's
  names (`fetchedAt`, `ageMs`).

### Worked example: genres from an API

A TV app lets each user turn genres on and off. The genres come from a media API. The admin gives the preference
`media.genres` (a `list` of `string`) an options function that calls the API, with a fallback list. The app never
holds the API's key: the server does.

```python
from prefbase import PrefbaseError

media = prefbase.user(user_id).segment("media")

# The genres to show, with their labels. This works with the server down: a stored copy, or prefbase.json.
offered = media.options("genres")
choices = offered.items if offered is not None else []

# What the user has on now. A genre that the API no longer has stays on, and the read marks it.
state = media.get_all()
print("on:", ", ".join(state.values["genres"]))
if state.meta.get("genres", {}).get("not_offered"):
    pass  # state.values["genres"] holds a genre that is not in choices: show it as "no longer available"

try:
    media.set({"genres": ["drama", "western"]})
except PrefbaseError as error:
    if error.code == "not_offered":
        pass  # the list changed since the app read it: read media.options("genres") again and let the user choose
    else:
        raise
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
        { "key": "font_size", "type": "int", "nullable": false, "default": 14, "constraints": { "min": 8, "max": 40 } }
      ]
    }
  ]
}
```

Commit it with the app, and ship it with the app. It does three jobs:

- **It is the last fallback.** On a cold start with the server down, the app gets these defaults.
- **The SDK checks every value against it.** This covers a fresh value, a stale value and a copy from disk. The checks
  are the server's rules: the type (an `int` refuses 2.5), `nullable`, `enum`, `min`, `max`, `pattern`, `maxLength`,
  `maxItems`, and list, map and object elements. A value that does not fit gets the default of the file instead, with
  `sources[key] == "incompatible"`. The SDK logs one warning per key. This protects an old app after the server widens
  an enum or allows `null`.
- **It shows when the app is behind.** `definitions()` logs once when the server's `definition_version` is higher than
  the one in the file.

A key that the file does not list passes through unchanged. A listed key that the server no longer sends gets the
default of the file. A preference of type `function`, and a type this SDK does not know, are not checked. A preference
with an options function gets the type and constraint checks only, never a check against its list of options.

A `pattern` is a JavaScript regular expression. The SDK runs it with Python's `re`. A pattern that `re` cannot
compile (for example `\p{L}`) checks nothing, and the value passes.

## The copy on disk

With `cache_dir`, the SDK saves the state of each segment after every read from the server and every write. The copy is
the last state that the SDK knows is good. It is for reads only.

- One file per project, user and segment: `<sha256>.python.json`. The name is a hash, so a user id cannot reach out of
  the folder. The Node SDK writes `<sha256>.json` in the same way, so a folder that both use holds two kinds of file
  and neither SDK reads the other's.
- The file is `{"format": 1, "project", "user", "segment", "savedAt", "state"}`. A read refuses a file for another key,
  another format, or a state of the wrong shape. The token is never in it.
- The write is atomic: a temporary file in the same folder, `fsync`, then `os.replace`. A reader never sees half a file.
  The file has mode 0600 and the folder is made with mode 0700 when it does not exist.
- When two threads save the same segment, the file ends with the newest state in memory.
- A disk error is logged once and never fails a read or a write.
- `definitions()` and `options(key)` also save the last definitions the server sent, in one file per project. Its name
  is the hash of `[project, "definitions"]`, and a segment's is the hash of three items, so no segment can have it.
  The file is `{"format": 1, "kind": "definitions", "project", "savedAt", "definitions"}`. The definitions reader
  refuses a segment's file, and the segment reader refuses this file. Only `options(key)` reads it.

## Threads

One `Prefbase` is safe to share between threads. The lock of the cache guards only its dictionaries: no request, no
file write and no log call runs while it is held. A second lock lets one thread at a time write the copy on disk. The
logger runs outside both locks, so a logger may call the client.

## Logs and the token

The SDK logs a warning when a read falls back (once per outage, for each user and segment), when `options(key)` cannot
read the definitions (once per outage), when a value is incompatible, when a preference is deprecated, when `prefbase.json` is behind, and when it cannot write the copy on disk.
A log line never holds a value or a user id.

The token is in the `Authorization` header only. The SDK holds it in an object that prints as `[token]` and that cannot
be pickled. It removes the token from every error message, reason and log line. An error that the SDK raises has no
`__cause__` or `__context__` that could hold the request.

A custom `transport` receives the header, because it must send it.

## Network behaviour

- The SDK follows no redirect. A 3xx is an answer that is not a 200. This keeps the token with the server in `url`.
- The SDK ignores the proxy settings of the environment. Pass a `transport` to use a proxy.
- `timeout` bounds the connect, each wait for data, and the time to read the body. A request can take up to about twice
  `timeout` when the connect is slow and the body is slower. The look-up of a host name is not covered by it.
- The SDK opens one connection per request.

## Differences from the Node SDK

- Times are seconds (`ttl`, `timeout`), not milliseconds.
- `get_all()` is the Node `get()`. `get(key)` is new. There is no `getSync()`.
- `options(key)` returns frozen dataclasses (`Options`, `OptionItem`) with snake_case fields (`fetched_at`), where
  Node returns plain objects (`fetchedAt`). `explain()` still returns the server's dict, so its names stay camelCase.
- The copy on disk has its own file name (`.python.json`), for the definitions too.
- It follows no redirect and uses no proxy from the environment.
- It does not check a pattern that Python's `re` cannot compile.

## Develop

From the root of the repository, with no install:

```sh
python3 -m unittest discover -s sdks/python/tests
```

The tests use `unittest` only. They start a fake server (`http.server` in a thread), and they replay the golden contract
files of the server (`server/test/fixtures/contract/`) through the SDK, as the Node SDK's tests do. One test
file starts the built server on a free port with a scratch SQLite file and checks the SDK against the real thing. It is
skipped, with the reason, when `node` or `server/dist/main.js` is missing: run `bun run build`
first.

`check-prefbase` in CI runs the same command.
