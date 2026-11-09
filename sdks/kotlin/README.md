# prefbase (Kotlin SDK)

The Kotlin client of [Prefbase](../../README.md), for Android and the JVM. An app reads and writes the preferences of
its users, or of the project, through it. It follows the same behaviour as the [Node SDK](../node/README.md).

- It uses `HttpURLConnection` and `org.json` only. There is no OkHttp and no coroutines library.
- It runs on Android API 24 and later, and on Java 8 and later. The library is Java 8 bytecode.
- Every call blocks. On Android, call it off the main thread. `cached()` is the one call that sends no request.
- A read does not fail while the SDK has an older value or a default to give.
- One client is safe to share between threads.

The library is version 0.1.0 and is not published to a registry yet. A build includes it from source.

## Install

Include this folder as a Gradle build, and depend on the library.

```kotlin
// settings.gradle.kts of the app
includeBuild("../prefbase/sdks/kotlin") // the path to this folder

// build.gradle.kts of the app module
dependencies {
    implementation("dev.prefbase:prefbase:0.1.0")
}
```

Gradle replaces the dependency with the included build. The build has its own repositories (Maven Central only). It
is tested with Gradle 9.8.2 on JDK 17.

**org.json.** Android has `org.json` in the platform, so the library only compiles against it (`compileOnly`). A JVM
app adds it itself:

```kotlin
implementation("org.json:json:20260814")
```

Do not add `org.json:json` to an Android app. Its classes clash with the platform's (Android lint
`DuplicatePlatformClasses`). The Kotlin standard library comes with the dependency.

## Quickstart: Android

```kotlin
import dev.prefbase.Definitions
import dev.prefbase.Prefbase
import dev.prefbase.PrefbaseLogger
import java.io.File

// Once, for example in Application.onCreate. Creating the client makes no request.
val prefbase = Prefbase(
    url = "https://prefbase.example.com",
    token = BuildConfig.PREFBASE_TOKEN, // a project token, pbp_...
    project = "myapp",
    definition = Definitions.parse(assets.open("prefbase.json").bufferedReader().readText()),
    cacheDir = File(filesDir, "prefbase"), // Android has no default folder: pass one the app owns
    logger = PrefbaseLogger { android.util.Log.w("prefbase", it) },
)

val settings = prefbase.segment("settings") // a project-scope segment

// On the main thread, for the first frame: no request. Memory, then the copy on disk, then prefbase.json.
val first = settings.cached()

// Off the main thread: an Executor, a WorkManager worker, or withContext(Dispatchers.IO) if the app has coroutines.
val state = settings.get()
val theme = state.string("theme") // "light"
settings.set(mapOf("theme" to "dark", "fontSize" to 18))
settings.reset("fontSize") // the default applies again
```

A segment of one user is `prefbase.user("user-42").segment("settings")`. The user id is 1 to 256 characters. It has
the same methods.

## Quickstart: JVM

```kotlin
val prefbase = Prefbase(
    url = "http://127.0.0.1:8841",
    token = System.getenv("PREFBASE_TOKEN"),
    project = "myapp",
    definition = Definitions.parse(File("prefbase.json").readText()),
    cacheDir = File("/var/tmp/myapp-prefbase"),
)
val state = prefbase.user("user-42").segment("settings").get()
```

To write on the JVM, read "On the JVM" below first.

## Options

| Parameter | Default | Meaning |
|---|---|---|
| `url` | | The base URL of the server, `http` or `https`. A path prefix is kept, and a trailing `/` is dropped. |
| `token` | | A project token. The SDK sends it in the `Authorization` header and nowhere else. |
| `project` | | The project key. |
| `definition` | none | The app's `prefbase.json`, read with `Definitions.parse` (see "Ship prefbase.json"). |
| `cacheDir` | none | A folder for the last-known-good copy of each segment and of the definitions. Without it, the SDK keeps no copy on disk. |
| `ttlMillis` | `30000` | How long a value, and the definitions that `options(key)` reads, count as fresh. |
| `timeoutMillis` | `2000` | How long the connect, and each read of the answer, may take. |
| `logger` | standard error | A `PrefbaseLogger`: one method, `warn(message)`. |
| `transport` | `UrlConnectionTransport()` | What sends a request. Pass your own for a proxy, a test, or a JVM that cannot send PATCH. |

The constructor throws `IllegalArgumentException` for a bad option. The message never repeats the URL.

## Methods

A segment (`prefbase.segment(name)` or `prefbase.user(id).segment(name)`) has:

| Method | Does |
|---|---|
| `get()` | Reads the segment. It returns a `SegmentState`: `values`, `sources`, `meta`, `revision`, `stale`. |
| `refresh()` | Asks the server now, whatever the TTL says. It returns the fresh state, or null. It never throws. |
| `cached()` | Returns the best copy without a request (see "Without a request"). It never throws. |
| `set(values, ifRevision?)` | Writes values. The server refuses the write with 412 when the segment is no longer at `ifRevision`. |
| `unset(vararg keys)`, `reset(key)` | Remove the stored values, so the defaults apply again. |
| `update(set?, unset?, ifRevision?)` | Sets and unsets in one request. The server applies both or neither. |
| `explain(key)` | Shows why `key` has its value. It never registers a user. |
| `options(key)` | The values a write may set now, for a preference with an options function (see "Options from a function"). |

The client has `definitions()` (the published definitions) and `invalidate()` (drop every value and the definitions in
memory, so the next read asks the server).

A value is a plain JSON value: `null`, `Boolean`, `String`, `Long`, `Double`, `List<Any?>` or `Map<String, Any?>`. A
whole number is a `Long`, also when the server wrote it as `2.0`. The maps and lists are read-only. `SegmentState` has
`string(key)`, `long(key)`, `int(key)`, `double(key)`, `boolean(key)`, `list(key)` and `map(key)`. Each returns null
when the value has another type.

`sources[key]` is `Source.USER`, `PROJECT`, `DEFAULT`, `INCOMPATIBLE` (see "Ship prefbase.json") or `UNKNOWN` (a source
a newer server sends). `Source.wire` is the server's word for it.

After a rename, the server keeps the old key for a while. A read has both keys with the same value, and
`meta[oldKey].aliasOf` names the new key. `explain(oldKey)` explains the new key's preference and sets `aliasOf` too.

`meta[key]` also has `deprecated`, `invalidOverride` (the server ignored a stored value that no longer fits) and
`notOffered` (see "Options from a function").

## What a read does

1. A value in memory that is younger than `ttlMillis` is the answer. No request is sent.
2. Otherwise the SDK asks the server with the stored ETag in `If-None-Match`. The server hashes the whole answer, the
   revision included. So a 304 means the stored state is still right, and it renews the entry. A changed default
   gives a 200 with the new value.
3. A GET gets one more try after 100 ms, after a network error or a 502, 503 or 504.
4. If the server gives no usable answer, the SDK falls back in this order and sets `stale = true`:
   1. the value in memory, even when it has expired,
   2. the copy on disk (`cacheDir`),
   3. the defaults in the app's `prefbase.json`.
5. If none of these exists, `get()` throws `PrefbaseUnavailableException`.

Threads that read the same segment at the same time share one request. A write returns the new state and puts it in
memory at once. The SDK keeps at most 1000 segments in memory. The copies on disk are not limited.

| What happens | `get()` | A write (`set`, `unset`, `reset`, `update`) | `explain()`, `definitions()` |
|---|---|---|---|
| A fresh value in memory | the value, no request | (always sends) | (always sends) |
| 200 | the value | the new state | the answer |
| 304 | the value in memory, renewed | | |
| No answer, a timeout, a 5xx | the fallback, `stale = true` | `PrefbaseUnavailableException` | `PrefbaseUnavailableException` |
| A 4xx | the fallback, `stale = true` | `PrefbaseException` | `PrefbaseException` |
| A 200 that is not the right shape | the fallback, `stale = true` | `PrefbaseUnavailableException` | `PrefbaseUnavailableException` |
| No fallback left | `PrefbaseUnavailableException` | | |

A 3xx counts as no usable answer: the SDK follows no redirect, so the token goes to one host only.

**The copy on disk.** It is one file per project, user and segment, in `cacheDir`. The name is a hash. The SDK writes
a temporary file, syncs it to the disk and renames it over the old one, so a reader never sees half a file. The file
and a folder the SDK makes are readable by their owner only. A damaged file is ignored. A disk error is logged once,
and the read or write still succeeds. **The copy on disk covers reads, not writes.** On Android, pass a folder inside
`filesDir` or `cacheDir` of the app. Android may delete `cacheDir` when space is low, and then the app falls back to
`prefbase.json`.

## Without a request

`cached()` returns a copy at once, with no request. It picks the first of these:

1. the copy in memory, which `get()`, a write and `refresh()` store,
2. the copy on disk (`cacheDir`),
3. the defaults of `prefbase.json`.

It returns null when it has none of them. `stale` is false only for a copy in memory that is younger than `ttlMillis`.
The first call may read one small file. Later calls use memory. A worker can call `refresh()` on a schedule, and the
UI can call `cached()`.

## Options from a function

On the server, a preference can carry an **options function**: code that an admin wrote, which returns the values a
user may choose, often from another API. A preference can also carry a **default function**, which returns its
default. The server runs both in the background and keeps their results. A read never waits for them.

- `options(key)` returns an `Options` with `items`, `source`, `fetchedAt`, `fallback` and `stale`:
  - `items`: the values a write may set now, each an `OptionItem(value, label)`. `label` may be null. What `value` is
    depends on the type (see "What an option is" below).
  - `source`: `FunctionSource.FUNCTION` (the function's result), `FUNCTION_ERROR` (the last run failed, so the server
    serves the last good result, or the fallback), `FALLBACK` (no run has finished yet), or `SHIPPED` (the fallback of
    your `prefbase.json`, because the SDK could not reach the server).
  - `fetchedAt`: when the function made the list, in milliseconds since the epoch, or null for a fallback list.
  - `fallback`: true when `items` is a fallback list, not a function's result.
  - `stale`: true when the list may be out of date: the server says so (the result is past its TTL, or the last run
    failed), or the SDK answers from a stored copy or from `prefbase.json`.
- It returns null when the preference has no options function.
- It blocks like every call. On Android, call it off the main thread.
- A default function needs nothing from you. Its result is the value of `get()`, with `sources[key] == Source.DEFAULT`.
  After a failure, the SDK falls back to the default of `prefbase.json`, as for any default.
- `definitions()` gives the same lists in `PreferenceDefinition.options`. `explain(key)` adds `functions`: for each
  function, its `source`, `fetchedAt`, `ageMs`, `stale` and the code of its last `error`.

### What an option is

Options work on every type. `OptionItem.value` is an `Any` that holds JSON the way the SDK holds every value (a
`String`, a `Long`, a `Double`, a `Boolean` or a read-only `Map<String, Any?>`). It is never null and never a list.

| Type | An option's `value` | A write must offer |
|---|---|---|
| `int`, `double`, `string`, `bool` | A whole value: a `Long`, a `Double`, a `String` or a `Boolean` | A value other than the stored one |
| `list` of scalars | One item | Each item that the stored list does not hold |
| `list` of objects | One whole item: a read-only `Map<String, Any?>` of the element's fields | Each object that the stored list does not hold. Two objects with their fields in another order are one option |
| `map` | One key: a `String` | Each key that the stored map does not hold. Each entry's value still follows the element and the constraints |

A map whose options are its keys. Here `labels` is a `map` of `string`:

```kotlin
val places = settings.options("labels")?.items.orEmpty()
// places == listOf(OptionItem("work", "Work"), OptionItem("home", "Home"))
settings.set(mapOf("labels" to mapOf("work" to "Acme"))) // "work" is on offer, and the value is any string
```

A list of objects whose options are whole objects. Here `contacts` is a `list` of `{ id: int, name: string }`:

```kotlin
val people = settings.options("contacts")?.items.orEmpty()
// people == listOf(OptionItem(mapOf("id" to 1L, "name" to "Ann"), "Ann"), OptionItem(mapOf("id" to 2L, "name" to "Bob"), "Bob"))
settings.set(mapOf("contacts" to people.take(1).map { it.value })) // send the map back as it is
```

The `Map` is read-only: a change throws `UnsupportedOperationException`. `OptionItem` equality compares the maps by
their entries, so the order of the fields does not matter. In `prefbase.json` a fallback item is a bare scalar or
`{ "value": ..., "label": ... }`. An object option is always written `{ "value": { ... } }`: the server refuses a bare
object, and the SDK leaves one out. The SDK uses `Map`, not `JSONObject`, because org.json is only `compileOnly` and a
`JSONObject` compares by reference.

What `options(key)` does. It reads the project's definitions (`GET /definitions`) and keeps them like a segment:

1. Definitions in memory that are younger than `ttlMillis` are the answer. No request is sent.
2. Otherwise the SDK asks the server, and keeps the answer in memory and on disk (`cacheDir`). `definitions()` fills
   the same copy. Threads that ask at the same time share one request.
3. If the server gives no usable answer (no answer, a timeout, a 4xx or a 5xx), the SDK logs one warning per outage
   and falls back in this order, with `stale = true`:
   1. the definitions in memory, even when they have expired,
   2. the copy on disk, so a restart with the server down still offers the list,
   3. the fallback list in `prefbase.json`.
4. If none of these exists, `options(key)` throws `PrefbaseUnavailableException`.

The copy of the definitions on disk is one file per project, written like a segment's copy. Its name is a hash of
other input, so it never takes the place of a segment's file.

What the server and the SDK check:

- **A write** of a value that the options do not offer now fails with `PrefbaseException` code `not_offered` (422).
  The SDK cannot check this itself, because the options change on the server.
- **A read never drops a stored value because the options changed.** A stored value that is no longer offered is
  still served, and `meta[key].notOffered` is true. Show it, and let the user pick again.
- **The `prefbase.json` check** covers the type and the constraints of such a preference, as for any other. It never
  checks a value against the fallback list.

### Worked example: genres from an API

A TV app lets each user turn genres on and off. The genres come from a media API. The admin gives the preference
`media.genres` (a `list` of `string`) an options function that calls the API, with a fallback list. The app never
holds the API's key: the server does.

```kotlin
import dev.prefbase.OptionItem
import dev.prefbase.PrefbaseException
import dev.prefbase.PrefbaseSegment

/** The genres on offer and the ones the user has on. It blocks: call it off the main thread. */
fun loadGenres(media: PrefbaseSegment): Pair<List<OptionItem>, List<Any?>> {
    // The genres to show, with their labels. This works with the server down: a stored copy, or prefbase.json.
    val choices = media.options("genres")?.items.orEmpty()

    // What the user has on now. A genre that the API no longer has stays on, and the read marks it.
    val state = media.get()
    if (state.meta["genres"]?.notOffered == true) {
        // state.list("genres") holds a genre that is not in choices: show it as "no longer available".
    }
    return choices to state.list("genres").orEmpty()
}

/** Saves the user's choice. It returns false when the list changed since the app read it. */
fun saveGenres(media: PrefbaseSegment, genres: List<String>): Boolean = try {
    media.set(mapOf("genres" to genres))
    true
} catch (e: PrefbaseException) {
    if (e.code != "not_offered") throw e
    false // read options("genres") again and let the user choose
}
```

**On Android**, run both on a background thread and show the result on the main thread:

```kotlin
val media = prefbase.user(userId).segment("media")
executor.execute { // a java.util.concurrent.Executor, or a WorkManager worker
    val (choices, on) = loadGenres(media)
    mainHandler.post { showGenres(choices.map { it.label ?: it.value.toString() }, on) }
}
```

**On the JVM**, call them where the request is handled. A call waits at most `timeoutMillis` for each read of the
answer, then falls back:

```kotlin
val (choices, on) = loadGenres(prefbase.user(userId).segment("media"))
```

`prefbase export` writes the preference with its fallback in `functions.options.fallback`. Ship that file as
`prefbase.json`: the SDK reads the fallback from there (or from `options.items` of a saved `GET /definitions`) into
`PreferenceDefinition.optionsFallback`, and it never reads the function's source.

## Ship prefbase.json

Every app ships a `prefbase.json` and passes it as `definition`. It has the shape of `GET /definitions`, plus the
project key. On Android, put it in `assets/`.

```json
{
  "project": "myapp",
  "definition_version": 3,
  "segments": [
    {
      "key": "settings",
      "scope": "project",
      "preferences": [
        { "key": "theme", "type": "string", "nullable": false, "default": "light", "constraints": { "enum": ["light", "dark"] } },
        { "key": "fontSize", "type": "int", "nullable": false, "default": 14, "constraints": { "min": 8, "max": 40 } }
      ]
    }
  ]
}
```

It does three jobs:

- **It is the last fallback.** On a cold start with the server down, the app gets these defaults.
- **The SDK checks every value against it.** This covers a fresh value, a stale value and a copy from disk. The checks
  are the server's rules: the type (an `int` refuses 2.5), `nullable`, `enum`, `min`, `max`, `pattern`, `maxLength`,
  `maxItems`, and list, map and object elements. A value that does not fit gets the default of the file instead, with
  `sources[key] == Source.INCOMPATIBLE`. The SDK logs one warning per key. This protects an old app after the server
  widens an enum or allows `null`.
- **It shows when the app is behind.** `definitions()` logs once when the server's `definition_version` is higher than
  the one in the file.

A key that the file does not list passes through unchanged. A listed key that the server no longer sends gets the
default of the file. A preference of type `function`, and a type this SDK does not know, are not checked.

A deprecated preference logs one warning per key and process, with its sunset date and its replacement.

## Errors

- **`PrefbaseException`**: the server refused the request with a 4xx status. It has `status`, `code`, `key`,
  `expected` and `hint`. Example: `set(mapOf("fontSize" to 2.5))` gives `status` 422, `code` `invalid_type`, `key`
  `fontSize`. A 412 `revision_mismatch` expires the copy in memory, so the next `get()` reads the new revision.
- **`PrefbaseUnavailableException`**: the SDK got no answer. A read throws it only when it has no fallback. A write
  throws it when the request fails or times out, or when the server answers 5xx. It has `reason` and `status`. The SDK
  never retries a write and never queues one. After a timeout the write may still have happened: read the segment
  again.
- `IllegalArgumentException`: a bad option, an empty user id, segment name or key, or a value that is not JSON (such
  as `Double.NaN`). The SDK sends no request then.

Both SDK exceptions are `RuntimeException`s. They hold no cause, only text without the token.

## Logs and the token

The SDK logs a warning when a read falls back (once per outage, for each user and segment), when a value is
incompatible, when a preference is deprecated, when `prefbase.json` is behind, and when it cannot write the copy on
disk. A warning never holds a value or a user id. The token is in the `Authorization` header only. The SDK removes it
from every exception message, reason and log line. `toString()` of the client, a user, a segment and a request shows
no token and no user id.

## On the JVM

The JDK's `HttpURLConnection` refuses the PATCH method, which every write uses. Android's accepts it.

- **Over `http://`:** the SDK sets the method by reflection. Java 16 and later allow that only when the JVM starts with
  `--add-opens=java.base/java.net=ALL-UNNAMED`. Without the flag, a write throws `PrefbaseUnavailableException`, and
  its `reason` says so. Reads need no flag.
- **Over `https://`:** reflection cannot reach the method of the JDK's HTTPS connection. Pass a `transport` that can
  send PATCH, for example one built on `java.net.http.HttpClient` (Java 11 and later):

  ```kotlin
  val client = java.net.http.HttpClient.newHttpClient()
  val transport = PrefbaseTransport { r ->
      val body = r.body?.let { java.net.http.HttpRequest.BodyPublishers.ofByteArray(it) }
          ?: java.net.http.HttpRequest.BodyPublishers.noBody()
      val request = java.net.http.HttpRequest.newBuilder(java.net.URI(r.url))
          .timeout(java.time.Duration.ofMillis(r.timeoutMillis.toLong()))
          .method(r.method, body)
          .apply { r.headers.forEach { (name, value) -> header(name, value) } }
          .build()
      val answer = client.send(request, java.net.http.HttpResponse.BodyHandlers.ofString())
      PrefbaseResponse(answer.statusCode(), answer.headers().firstValue("ETag").orElse(null), answer.body())
  }
  ```

  A transport throws `IOException` when no answer arrives, and `java.net.http.HttpTimeoutException` is one. Do not use
  this on Android: `java.net.http` is not there.
- **A 401 to a write loses its body on the JDK.** A write has a fixed length, so the connection never sends it twice.
  In that mode the JDK drops the body of a 401. The `PrefbaseException` then has `status` 401 and `code` `http_401`.
  Reads keep the server's code.

## Differences from the Node SDK

- Every call blocks, and `cached()` takes the place of `getSync()`. A Kotlin app has threads, not one event loop.
- Values are plain Kotlin values, with typed getters on `SegmentState`, and not a generic type.
- The timeout covers the connect and each read, not the whole request, because `HttpURLConnection` has no total
  timeout. A server that sends a byte now and then can take longer than `timeoutMillis`.
- No redirect is followed.
- A `pattern` runs with `java.util.regex` (ICU on Android), not JavaScript's engine. A pattern that does not compile
  there checks nothing.
- `org.json` reads some text that is not strict JSON, such as a word without quotes inside an object. The SDK refuses
  such text only at the top level.
- `Options.source` is the enum `FunctionSource`. `SHIPPED` stands for Node's `"shipped"`. The definitions are typed:
  `PreferenceDefinition.options` holds the server's list, and `optionsFallback` holds the fallback list of a
  `prefbase.json`.
- The copy of the definitions on disk is read whole. A copy with one damaged segment or preference is skipped, and
  `options(key)` goes on to `prefbase.json`. The Node SDK checks each level, so it can still use the parts that are
  intact. The SDK writes the copy in one atomic step, so a damaged part is not expected.
- The JVM limits under "On the JVM".

## Develop

The build has no wrapper. Run it from the repository root with Gradle 9.8.2 on JDK 17:

```sh
gradle --no-daemon -p sdks/kotlin test
```

A Gradle wrapper of another build works too, because `-p` points it at this folder:
`<path>/gradlew --no-daemon -p sdks/kotlin test`. The test task adds `--add-opens=java.base/java.net=ALL-UNNAMED`
to the test JVM (see "On the JVM"). The JVM tests:

- replay every golden contract file of the server (`../../server/test/fixtures/contract/`) through the SDK, against a
  replay server that answers with the recorded responses (`GoldenReplayTest`). After each definitions step, the test
  calls `options(key)` for every preference with no request, and compares it with the recorded `options`,
- use a fake server (`com.sun.net.httpserver`) that follows the `/api/v1` contract, for what a recording cannot show:
  the cached conditional path, an outage, a timeout, a default that changes, parallel reads and writes, and options
  that change (`OptionsTest`),
- check the validator with the same table of cases as the Node SDK (`ValidatorTest`),
- check that the sources use no API that Android 24 lacks (`ApiLevelTest`).

The dependencies are pinned to exact versions in `build.gradle.kts`: Kotlin 2.4.21, `org.json` 20260814 (compile and
tests only) and JUnit 4.13.2 (tests only). A new version must be at least 7 days old, and its advisories read first.
