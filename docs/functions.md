# Functions: allowed values and defaults from code

A preference can carry up to two **functions**:

- an **`options`** function that computes the **allowed values** of the preference, and
- a **`default`** function that computes its **default value**.

A function is JavaScript that Prefbase stores and runs on the server, in a sandbox. It may call an API. Its result
must fit the preference's own definition. Where you would write a fixed list of allowed values, or a fixed default,
you can write a function instead.

Example: a `genres` preference is a list that a user turns on or off. The allowed genres come from a media service.
An options function fetches them, so a new genre appears without a deploy. The app reads the list from Prefbase and
never holds the service's key.

## What each function means, per type

Every type may have both functions.

| Type | An option is | A value is on offer when |
|---|---|---|
| `int`, `double`, `string` | A whole value | It is one of the options |
| `bool` | `true` or `false`. The list holds one or both | It is one of the options |
| `list` of scalars | One item | Each item is one of the options |
| `list` of objects | One whole item, written `{ "value": { ... }, "label": "..." }` | Each item is one of the options. The order of an object's fields does not matter |
| `map` | One key: a string of 1 to 256 characters | Each key is one of the options. Each value still follows the element type and the rules |

- An options function returns a list of values, or of `{ value, label }` (the label is for people), at most 500 items
  and 64 KB. An object is always written as `{ value, label }`. Items are unique.
- The **default function** returns the default. Its result must fit the whole definition, and be on offer when the
  preference has options. It is used only when a user (or the project) has stored nothing.
- A preference may not have both `enum` and an options function, except a `map`: a map's `enum` limits its values, and
  its options limit its keys.
- **Per user.** A function may sit on a preference of a per-user segment. It runs once, for everyone: it does not know
  the user. Every user without a stored value reads the same default result.
- **The fallback.** An options function needs a literal `fallback` list. A read offers it until the first run ends and
  whenever no good result exists, and the SDKs ship it. The static `default` is the fallback of a default function, so
  keep it a sensible value. The static `default` must be on offer in the fallback.

```json
{
  "key": "genres",
  "type": "list",
  "element": { "type": "string" },
  "default": [],
  "functions": {
    "options": {
      "ttlSeconds": 3600,
      "fallback": ["Drama", "Comedy"],
      "source": "async function run(ctx) {\n  const r = await ctx.fetch('https://media.example.com/api/v1/genres', { headers: { 'X-Api-Key': ctx.env.MEDIA_API_KEY } });\n  if (!r.ok) throw new Error('the genres answered ' + r.status);\n  return (await r.json()).map((g) => ({ value: g.name, label: g.name }));\n}"
    }
  }
}
```

## Write one

1. **Let the process reach the API.** Give the Prefbase process the key and allow the host, however you deploy:

   ```sh
   PREFBASE_FUNCTION_ALLOWED_HOSTS=media.example.com
   PREFBASE_FUNCTION_ENV=MEDIA_API_KEY
   MEDIA_API_KEY=<the key>
   ```

   Both variables are empty by default, which means a function has no network and no secrets.

2. **The source** defines `async function run(ctx)`. It is a script, not a module: a static `import` is a
   `syntax_error`, and `import()` does not work. `ctx` holds:

   | Field | Value |
   |---|---|
   | `ctx.now` | The time in milliseconds |
   | `ctx.preference` | `{ key, type }` |
   | `ctx.options` | For a default function: the options on offer, or `null` |
   | `ctx.env` | Only the names in `PREFBASE_FUNCTION_ENV` |
   | `ctx.fetch(url, init)` | The only way to the network. `init` takes `method` (GET or POST), `headers` and `body`. It answers `{ ok, status, headers, text(), json() }` |

   `console.log` lines are kept for a test run (at most 50 lines of 500 characters). A function that throws, runs too
   long, or returns a value that does not fit, fails: see "What happens when it fails". Blank lines at the start and
   the end of the source are removed when it is saved, and the stored hash is the hash of that trimmed source.

3. **Test it before you save it.** In the admin UI, the New and Edit sheets have a **Test** button. It runs the code
   now against the values in the form (not only the saved definition), checks the result, and shows the result, the
   console lines, each fetch (method, host, path, status, time, size) and the times. Nothing is saved. With the CLI:
   `prefbase prefs test <project> <segment> <key> --kind options --source-file fn.js`. A passing options test can fill
   the fallback for you.

4. **Publish it.** Save a draft or a pending revision, then publish it, as for any preference. A person who signed in to
   the admin UI, or an admin token with the **functions scope**, may stage, test and publish function code. A token
   without the scope gets 403 `function_needs_session`, and nothing in the API gets around that.

## How a function runs

- A **read never waits** for a function. Prefbase keeps each result in the database. When a result is older than
  `ttlSeconds` (default 3600, from 60 to 2,592,000), the next read serves it marked `stale` and starts one refresh in
  the background. Before the first result, a read serves the fallback. When a preference has both functions, the
  options run first, so the default is checked against fresh options.
- **Refresh now.** A published function can be run at once from the admin UI, with `prefbase prefs refresh`, or with
  `POST .../functions/{kind}/refresh`. Any admin may do this, because someone allowed to publish published the code.
- A **failed run** (a throw, a timeout, a result that does not fit) keeps the last good result, or the fallback, and
  marks the read `function_error`. A failure never makes a read fail and never changes a stored value. The next run is
  due 60 s later.
- A stored value that the options **no longer offer stays**. A read serves it and marks it `not_offered` in `meta`.
- A **write** checks only what it adds to the stored value: the new items of a list, the new keys of a map, or a
  scalar that differs from the stored one. A client that sends a whole list back keeps a stored item whose option
  went away. A value that a write adds and the options do not offer fails with 422 `not_offered`. Before it refuses,
  Prefbase runs the options function once more and checks again, if the function never ran or its last run ended at
  least 60 s ago. So writes start at most one run a minute per function, and the write waits for that run.
- `GET /api/v1/projects/{p}/definitions` lists `options: { items, source, fetchedAt, stale }` for each preference with an
  options function. The SDKs offer it as `options(key)`.

### Limits per run

| Limit | Value |
|---|---|
| Source | 16 KB |
| Memory | 32 MB |
| CPU time of the JavaScript itself | 250 ms (waiting for `fetch`, and a busy host, do not count) |
| The whole run | 10 s |
| `fetch` calls | 5 per run, each at most 5 s, 1 MB of answer and 64 KB of request |
| Result | 64 KB. An options list has at most 500 items |

`fetch` reaches only the listed hosts. `host` alone allows ports 80 and 443, and `host:port` allows that port. Prefbase
resolves a name once and connects to that address, and it follows a redirect only to a listed host. A host that is
not listed is refused (`fetch_refused`), also when it resolves to the same address as a listed one.

## What happens when it fails

A test answer (and the preference's function status) names the failure by code:

| Code | Meaning | What to do |
|---|---|---|
| `syntax_error`, `no_run` | The source does not parse, or defines no `run` | Fix the code |
| `threw` | The function threw. The message is shown, never a fetch body | Read the message |
| `invalid_result` | The result does not fit the preference | Read the message (a `null` for a non-nullable preference says so) |
| `result_too_large` | More than 64 KB, or more than 500 options | Return less |
| `cpu_limit`, `memory_limit`, `never_settled`, `timeout` | A limit ended the run | Do less work, or fetch less |
| `fetch_refused` | The host is not on the list, or a limit on `fetch` was hit | Add the host to `PREFBASE_FUNCTION_ALLOWED_HOSTS`, or fix the URL |
| `secret_in_result` | The result contains a value of `ctx.env` | Never return a secret |
| `function_needs_session` (403) | The caller may not publish function code | Use the admin UI, or a token with the functions scope |
| `not_offered` (422, on a write) | The value is not one of the options on offer now | Offer it, or write another value |

## The risk you accept

A function is code that runs inside Prefbase, with the network access and the secrets you give it. Prefbase runs it in
QuickJS compiled to WebAssembly, in a worker thread that it ends after each run, and gives it no file, process or
module access. A flaw in that engine could still let a function escape the sandbox. A function that an admin publishes
can also send the secrets in `ctx.env` to any host in the list. So:

- List only hosts you trust, and give a function only the secrets it needs.
- Let only people you trust sign in as admins.
- Give the **functions scope** only to a token that must publish functions, and keep that token apart from your
  everyday CLI token. **Whoever steals a token with the scope can publish code that reads the allowed env values and
  calls the allowed hosts**, so the stolen token can send your secrets to those hosts. Keep it secret, revoke it when
  its job ends, and keep both lists short.
- Prefer a read-only credential for the API that a function calls.
- With both variables empty, a function has no network and no secrets.
