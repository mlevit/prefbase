package dev.prefbase

import java.io.File
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.URI
import java.text.SimpleDateFormat
import java.util.Collections
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * A Prefbase client. It makes no request until the first call, and every call blocks: on Android, call it off the
 * main thread, except [PrefbaseSegment.cached]. It is safe to share between threads.
 *
 * Reads fall back instead of failing (see [PrefbaseSegment.get]). Writes throw when the server cannot be reached.
 *
 * @param url the base URL of the server, such as `http://127.0.0.1:8841`.
 * @param token a project token (`pbp_...`). The SDK sends it in the `Authorization` header and nowhere else.
 * @param project the project key.
 * @param definition the app's `prefbase.json` ([Definitions.parse]). It is the last fallback, and the SDK checks
 *   every value against it.
 * @param cacheDir a folder for the last-known-good copy of each segment and of the definitions, such as
 *   `File(context.filesDir, "prefbase")` on Android. Without it the SDK keeps no copy on disk.
 * @param ttlMillis how long a value, and the definitions that [PrefbaseSegment.options] reads, count as fresh. Default 30000.
 * @param timeoutMillis how long the connect and each read of one request may take. Default 2000.
 * @param logger where warnings go. Default: standard error.
 * @param transport what sends the requests. Default: [UrlConnectionTransport].
 */
public class Prefbase internal constructor(
    url: String,
    private val token: String,
    public val project: String,
    definition: Definitions?,
    private val cacheDir: File?,
    private val ttlMillis: Long,
    timeoutMillis: Int,
    logger: PrefbaseLogger,
    transport: PrefbaseTransport,
    private val clock: () -> Long,
) {
    @JvmOverloads
    public constructor(
        url: String,
        token: String,
        project: String,
        definition: Definitions? = null,
        cacheDir: File? = null,
        ttlMillis: Long = DEFAULT_TTL_MILLIS,
        timeoutMillis: Int = DEFAULT_TIMEOUT_MILLIS,
        logger: PrefbaseLogger = PrefbaseLogger.STDERR,
        transport: PrefbaseTransport = UrlConnectionTransport(),
    ) : this(url, token, project, definition, cacheDir, ttlMillis, timeoutMillis, logger, transport, System::currentTimeMillis)

    private val shipped: Definitions? = definition
    private val shippedSegments: Map<String, List<PreferenceDefinition>> =
        definition?.segments?.associate { it.key to it.preferences } ?: emptyMap()

    // Every line passes through `redact`, so the token cannot reach a log, even when a server or a transport repeats it.
    private val log: PrefbaseLogger = PrefbaseLogger { message -> logger.warn(redact(message, token)) }
    private val http: Http
    private val projectPath: String

    /** Segments by slot id, oldest first. At most MAX_MEMORY_ENTRIES, so many users cannot fill the memory. */
    private val memory = object : LinkedHashMap<String, Entry>(16, 0.75f, false) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry>?): Boolean = size > MAX_MEMORY_ENTRIES
    }

    /** One request per slot at a time: callers that read the same segment at the same time share it. */
    private val inflight = ConcurrentHashMap<String, FutureTask<Outcome>>()

    /** Slots whose last read failed, so a long outage logs one warning, not one per read. */
    private val failing: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())

    /** Goes up on every write and every invalidate. A read that began earlier does not fill the cache. */
    private val generation = AtomicLong()

    /** A slot's memory update and disk write run under its stripe, so two writes of one copy cannot finish out of order. */
    private val stripes = Array(STRIPES) { Any() }

    /** The last definitions the server sent, for `options(key)`. A copy from disk has `checkedAt` EXPIRED: never fresh. */
    private val definitionsEntry = AtomicReference<DefinitionsEntry?>(null)

    /** The definitions request in flight, under one key, so callers that ask at the same time share it. */
    private val definitionsFlight = ConcurrentHashMap<String, FutureTask<Definitions>>()

    /** The last definitions request failed, so a long outage logs one warning. */
    private val definitionsFailing = AtomicBoolean(false)

    init {
        require(token.isNotEmpty()) { "prefbase: token must be a non-empty string" }
        require(project.isNotEmpty()) { "prefbase: project must be a non-empty string" }
        require(ttlMillis >= 0) { "prefbase: ttlMillis must be 0 or more" }
        require(timeoutMillis > 0) { "prefbase: timeoutMillis must be above 0" }
        http = Http(parseBaseUrl(url), token, timeoutMillis, transport)
        projectPath = "/api/v1/projects/${encodePathPart(project)}"
    }

    /** A user of the project. The app has already identified this user. The id is 1 to 256 characters. */
    public fun user(id: String): PrefbaseUser {
        require(id.isNotEmpty()) { "prefbase: the user id must be a non-empty string" }
        return PrefbaseUser(this, id)
    }

    /** A project-scope segment. It has no user. */
    public fun segment(name: String): PrefbaseSegment = PrefbaseSegment(this, slot(name, null))

    /**
     * The published definitions of the project, from the server. It always asks the server, and it does not fall
     * back: it throws [PrefbaseException] or [PrefbaseUnavailableException]. Threads that ask at the same time share
     * one request. It keeps the answer in memory and on disk for [PrefbaseSegment.options]. It logs once when the
     * server's `definition_version` is higher than the one of the app's `prefbase.json`.
     */
    public fun definitions(): Definitions {
        val task = FutureTask { fetchDefinitions() }
        val flight = definitionsFlight.putIfAbsent(DEFINITIONS, task) ?: task.also {
            try {
                it.run()
            } finally {
                definitionsFlight.remove(DEFINITIONS, it)
            }
        }
        return try {
            flight.get()
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw PrefbaseUnavailableException("prefbase: the definitions request was interrupted", "the request was interrupted", null)
        }
    }

    private fun fetchDefinitions(): Definitions {
        val result = call("GET", "$projectPath/definitions", emptyMap(), null)
        val body = try {
            Definitions.fromJson(result.json, shipped = false) { throw IllegalArgumentException(it) }
        } catch (e: IllegalArgumentException) {
            throw PrefbaseUnavailableException(
                "prefbase: the server answered definitions with a body the SDK cannot read",
                "unexpected response body",
                result.status,
            )
        }
        if (shipped != null && body.definitionVersion > shipped.definitionVersion) {
            Warnings.once(
                log,
                "behind:$project",
                "prefbase: the server is at definition version ${body.definitionVersion} and prefbase.json is at " +
                    "${shipped.definitionVersion}: export prefbase.json again and ship it",
            )
        }
        definitionsFailing.set(false)
        definitionsEntry.set(DefinitionsEntry(body, clock()))
        // The disk keeps the server's body as it came. Only one definitions request runs at a time, so writes keep their order.
        saveToDisk { Disk.writeDefinitions(it, project, result.json, clock()) }
        return body
    }

    /** Drops every value and the definitions in memory, so the next read asks the server. The copies on disk stay. */
    public fun invalidate() {
        generation.incrementAndGet()
        synchronized(memory) { memory.clear() }
        definitionsEntry.set(null)
    }

    override fun toString(): String = "Prefbase(project=$project)"

    // ---- Slots ---------------------------------------------------------------------------------------------------

    internal fun slot(segment: String, user: String?): Slot {
        require(segment.isNotEmpty()) { "prefbase: the segment name must be a non-empty string" }
        val seg = encodePathPart(segment)
        val path = if (user == null) "$projectPath/segments/$seg" else "$projectPath/users/${encodePathPart(user)}/segments/$seg"
        return Slot(segment, user, path, Json.write(listOf(user, segment)))
    }

    private fun stripe(s: Slot): Any = stripes[(s.id.hashCode() and Int.MAX_VALUE) % STRIPES]

    private fun memoryGet(s: Slot): Entry? = synchronized(memory) { memory[s.id] }

    private fun remember(s: Slot, entry: Entry) {
        synchronized(memory) {
            memory.remove(s.id)
            memory[s.id] = entry
        }
    }

    private fun isFresh(entry: Entry): Boolean = isFresh(entry.checkedAt)

    /** True when the server confirmed it less than the TTL ago. A negative age means the clock went back: not fresh. */
    private fun isFresh(checkedAt: Long): Boolean {
        if (checkedAt == EXPIRED) return false
        val age = clock() - checkedAt
        return age >= 0 && age < ttlMillis
    }

    // ---- Reads ---------------------------------------------------------------------------------------------------

    /** `force` skips the TTL and asks the server now (with the stored ETag, so an unchanged state costs a 304). */
    internal fun read(s: Slot, force: Boolean): SegmentState {
        val entry = memoryGet(s)
        if (!force && entry != null && isFresh(entry)) return finalize(s, entry.state, false)
        val task = FutureTask { fetchSegment(s, entry) }
        val flight = inflight.putIfAbsent(s.id, task) ?: task.also {
            try {
                it.run()
            } finally {
                inflight.remove(s.id, it)
            }
        }
        val outcome = try {
            flight.get()
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            fallback(s, entry, "the read was interrupted")
        }
        return finalize(s, outcome.state, outcome.stale)
    }

    private fun fetchSegment(s: Slot, entry: Entry?): Outcome {
        val started = generation.get()
        val result = try {
            // With a stored ETag the request is conditional. The server hashes what the reader gets, so a 304 means
            // the stored state is still right, even when only a default changed.
            val etag = entry?.etag
            http.request("GET", s.path, if (etag.isNullOrEmpty()) emptyMap() else mapOf("If-None-Match" to etag), null)
        } catch (e: NetworkError) {
            return fallback(s, entry, e.reason)
        }
        if (result.status == 304 && entry != null) {
            entry.checkedAt = clock()
            failing.remove(s.id)
            return Outcome(entry.state, false)
        }
        val state = (if (result.status == 200) RawState.parse(result.json) else null)
            ?: return fallback(s, entry, describeStatus(result))
        failing.remove(s.id)
        synchronized(stripe(s)) {
            if (generation.get() == started) {
                remember(s, Entry(state, result.etag, clock()))
                persist(s, state)
            }
        }
        return Outcome(state, false)
    }

    /** The server gave no usable answer. Use the copy in memory (even expired), then the disk, then the shipped defaults. */
    private fun fallback(s: Slot, entry: Entry?, reason: String): Outcome {
        if (failing.add(s.id)) {
            Warnings.warn(log, "prefbase: cannot read segment \"${s.segment}\" ($reason); using a stored copy or the defaults of prefbase.json")
        }
        if (entry != null) return Outcome(entry.state, true)
        val copy = cacheDir?.let { Disk.read(it, copyKey(s)) }
        if (copy != null) return Outcome(copy, true)
        val defaults = defaultsOf(s.segment)
        if (defaults != null) return Outcome(defaults, true)
        throw PrefbaseUnavailableException(
            redact("prefbase: cannot read segment \"${s.segment}\" and there is no stored copy or default ($reason)", token),
            redact(reason, token),
            null,
        )
    }

    /**
     * The best copy the SDK has, without a request: the copy in memory, else the copy on disk, else the defaults of
     * `prefbase.json`. A disk copy goes into memory as an expired entry, so the next call does not read the file
     * again. `stale` is true unless the copy in memory is younger than the TTL. It never throws.
     */
    internal fun cached(s: Slot): SegmentState? = try {
        var entry = memoryGet(s)
        if (entry == null && cacheDir != null) {
            val copy = Disk.read(cacheDir, copyKey(s))
            if (copy != null) {
                val fromDisk = Entry(copy, null, EXPIRED)
                // A read that finished in the meantime wins over the copy on disk.
                entry = synchronized(memory) { memory[s.id] ?: fromDisk.also { memory[s.id] = it } }
            }
        }
        when {
            entry != null -> finalize(s, entry.state, !isFresh(entry))
            else -> defaultsOf(s.segment)?.let { finalize(s, it, true) }
        }
    } catch (e: Exception) {
        null
    }

    // ---- Writes --------------------------------------------------------------------------------------------------

    internal fun write(s: Slot, set: Map<String, Any?>?, unset: List<String>?, ifRevision: Long?): SegmentState {
        val change = LinkedHashMap<String, Any?>()
        if (set != null) change["set"] = set
        if (unset != null) change["unset"] = unset
        val headers = LinkedHashMap<String, String>()
        headers["Content-Type"] = "application/json"
        if (ifRevision != null) headers["If-Match"] = "\"$ifRevision\""
        val result = try {
            call("PATCH", s.path, headers, Json.write(change))
        } catch (e: PrefbaseException) {
            // The segment moved on, so the caller reads it again. The copy in memory expires now, so that read asks
            // the server (a changed revision changes the ETag, so the answer is a 200) instead of the old revision.
            if (e.status == 412) {
                generation.incrementAndGet()
                memoryGet(s)?.checkedAt = EXPIRED
            }
            throw e
        }
        val state = RawState.parse(result.json) ?: throw PrefbaseUnavailableException(
            "prefbase: the server answered a write with a body the SDK cannot read",
            "unexpected response body",
            result.status,
        )
        synchronized(stripe(s)) {
            generation.incrementAndGet()
            failing.remove(s.id)
            remember(s, Entry(state, result.etag, clock()))
            persist(s, state)
        }
        return finalize(s, state, false)
    }

    internal fun explain(s: Slot, key: String): Explanation {
        require(key.isNotEmpty()) { "prefbase: the key must be a non-empty string" }
        val result = call("GET", "${s.path}/explain/${encodePathPart(key)}", emptyMap(), null)
        return Explanation.fromJson(result.json) ?: throw PrefbaseUnavailableException(
            "prefbase: the server answered explain with a body the SDK cannot read",
            "unexpected response body",
            result.status,
        )
    }

    // ---- Options ------------------------------------------------------------------------------------------------

    /**
     * The options of one preference: from definitions younger than the TTL, else from the server. When the server
     * gives no usable answer: the definitions in memory (even expired), then the copy on disk, then the fallback list of
     * `prefbase.json`. Null when the preference has no options function.
     */
    internal fun options(s: Slot, key: String): Options? {
        require(key.isNotEmpty()) { "prefbase: the key must be a non-empty string" }
        val entry = definitionsEntry.get()
        val body = if (entry != null && isFresh(entry.checkedAt)) {
            entry.body
        } else {
            try {
                definitions()
            } catch (e: PrefbaseException) {
                return offlineOptions(s.segment, key, "the server answered ${e.status} ${e.code}")
            } catch (e: PrefbaseUnavailableException) {
                return offlineOptions(s.segment, key, e.reason)
            }
        }
        return preferenceIn(body, s.segment, key)?.options
    }

    private fun offlineOptions(segment: String, key: String, reason: String): Options? {
        if (definitionsFailing.compareAndSet(false, true)) {
            Warnings.warn(log, "prefbase: cannot read the definitions ($reason); using a stored copy of the options or the fallback of prefbase.json")
        }
        var stored = definitionsEntry.get()?.body
        if (stored == null && cacheDir != null) {
            stored = Disk.readDefinitions(cacheDir, project)
            // Kept in memory as an expired entry, so the next call does not read the file again. A read that finished
            // in the meantime wins.
            if (stored != null) definitionsEntry.compareAndSet(null, DefinitionsEntry(stored, EXPIRED))
        }
        val found = stored?.let { preferenceIn(it, segment, key) }
        if (found != null) return found.options?.copy(stale = true)
        val pref = shippedSegments[segment]?.firstOrNull { it.key == key } ?: throw PrefbaseUnavailableException(
            redact("prefbase: cannot read the options of $segment.$key and there is no stored copy or fallback ($reason)", token),
            redact(reason, token),
            null,
        )
        return pref.optionsFallback?.let { Options(it, FunctionSource.SHIPPED, null, fallback = true, stale = true) }
    }

    /** The preference in a definitions body, or null when the body does not list it. */
    private fun preferenceIn(body: Definitions, segment: String, key: String): PreferenceDefinition? =
        body.segments.firstOrNull { it.key == segment }?.preferences?.firstOrNull { it.key == key }

    /** A request that must succeed: a 4xx throws [PrefbaseException], anything else but a 200 throws [PrefbaseUnavailableException]. */
    private fun call(method: String, path: String, headers: Map<String, String>, body: String?): HttpResult {
        val result = try {
            http.request(method, path, headers, body)
        } catch (e: NetworkError) {
            throw PrefbaseUnavailableException("prefbase: cannot reach the server (${e.reason})", e.reason, null)
        }
        if (result.status == 200) return result
        if (result.status in 400..499) throw toError(result)
        val reason = "the server answered ${result.status}"
        throw PrefbaseUnavailableException("prefbase: $reason", reason, result.status)
    }

    /** Turns a 4xx answer into a [PrefbaseException]. Every text from the server loses the token, in case it repeats it. */
    private fun toError(result: HttpResult): PrefbaseException {
        val body = result.json as? Map<*, *> ?: emptyMap<String, Any?>()
        fun text(name: String): String? = (body[name] as? String)?.let { redact(it, token) }
        return PrefbaseException(
            message = text("error") ?: "the server answered ${result.status}",
            status = result.status,
            code = text("code") ?: "http_${result.status}",
            key = text("key"),
            expected = text("expected"),
            hint = text("hint") ?: "",
        )
    }

    private fun describeStatus(result: HttpResult): String {
        if (result.status == 200) return "the server answered with a body the SDK cannot read"
        val code = ((result.json as? Map<*, *>)?.get("code") as? String)?.let { " ${redact(it, token)}" } ?: ""
        return "the server answered ${result.status}$code"
    }

    // ---- The copy on disk ----------------------------------------------------------------------------------------

    private fun copyKey(s: Slot): CopyKey = CopyKey(project, s.user, s.segment)

    /** Saves the state as the last-known-good copy. The caller holds the slot's stripe. */
    private fun persist(s: Slot, state: RawState) = saveToDisk { Disk.write(it, copyKey(s), state, clock()) }

    /** Runs a write to `cacheDir`, when there is one. A disk error is logged once and never fails the call. */
    private fun saveToDisk(write: (File) -> Unit) {
        val dir = cacheDir ?: return
        try {
            write(dir)
        } catch (e: Exception) {
            Warnings.once(
                log,
                "disk:$project",
                "prefbase: cannot save the copy on disk in cacheDir (${e.javaClass.simpleName}); reads still work, but a restart will not find this copy",
            )
        }
    }

    // ---- The shipped definition ----------------------------------------------------------------------------------

    /** The segment with the app's own defaults, or null when `prefbase.json` does not list the segment. */
    private fun defaultsOf(segment: String): RawState? {
        val prefs = shippedSegments[segment] ?: return null
        val values = LinkedHashMap<String, Any?>()
        val sources = LinkedHashMap<String, String>()
        for (pref in prefs) {
            if (!pref.hasDefault) continue
            values[pref.key] = pref.default
            sources[pref.key] = Source.DEFAULT.wire
        }
        return RawState(values, sources, emptyMap(), 0)
    }

    /**
     * Builds what the caller gets from the state the server sent (or a stored copy of it), and checks every value
     * against the app's `prefbase.json`. A value that does not fit becomes the app's default with the source
     * `incompatible`. A key the server did not send gets the app's default. A key the app does not list stays as it is.
     * A preference with an options function gets the type and constraint checks only: the options on offer change on
     * the server, so the SDK never checks a value against a list. `meta[key].not_offered` comes from the server as it is.
     */
    private fun finalize(s: Slot, raw: RawState, stale: Boolean): SegmentState {
        val values = LinkedHashMap(raw.values)
        val sources = LinkedHashMap<String, Source>()
        for ((key, wire) in raw.sources) sources[key] = Source.of(wire)
        for (pref in shippedSegments[s.segment].orEmpty()) {
            if (!values.containsKey(pref.key)) {
                if (pref.hasDefault) {
                    values[pref.key] = pref.default
                    sources[pref.key] = Source.DEFAULT
                }
                continue
            }
            val problem = Validator.check(pref, values[pref.key]) ?: continue
            values[pref.key] = pref.default
            sources[pref.key] = Source.INCOMPATIBLE
            Warnings.once(
                log,
                "incompatible:$project/${s.segment}/${pref.key}",
                "prefbase: the server's value for ${s.segment}.${pref.key} does not fit prefbase.json ($problem); using the default of prefbase.json",
            )
        }
        val meta = LinkedHashMap<String, PreferenceMeta>()
        for ((key, info) in raw.meta) {
            val m = info as? Map<*, *>
            val item = PreferenceMeta(
                deprecated = Definitions.deprecation(m?.get("deprecated")),
                invalidOverride = m?.get("invalid_override") == true,
                aliasOf = m?.get("alias_of") as? String,
                notOffered = m?.get("not_offered") == true,
            )
            meta[key] = item
            if (item.deprecated != null) {
                Warnings.once(log, "deprecated:$project/${s.segment}/$key", deprecationMessage(s.segment, key, item.deprecated))
            }
        }
        return SegmentState(
            Collections.unmodifiableMap(values),
            Collections.unmodifiableMap(sources),
            Collections.unmodifiableMap(meta),
            raw.revision,
            stale,
        )
    }

    internal companion object {
        const val DEFAULT_TTL_MILLIS: Long = 30_000
        const val DEFAULT_TIMEOUT_MILLIS: Int = 2_000

        /** The most segments the SDK keeps in memory. The copies on disk are not limited. */
        const val MAX_MEMORY_ENTRIES: Int = 1_000
        private const val STRIPES = 64

        /** The `checkedAt` of an entry that must be read again: after a 412, or a copy from disk. */
        const val EXPIRED: Long = Long.MIN_VALUE

        /** The one key of `definitionsFlight`. */
        private const val DEFINITIONS = "definitions"

        fun parseBaseUrl(url: String): String {
            // The message does not repeat the URL, because it can hold a password.
            val uri = try {
                URI(url)
            } catch (e: Exception) {
                throw IllegalArgumentException("prefbase: url must be an http or https URL")
            }
            require((uri.scheme == "http" || uri.scheme == "https") && !uri.host.isNullOrEmpty()) {
                "prefbase: url must be an http or https URL"
            }
            return url.trimEnd('/')
        }

        fun deprecationMessage(segment: String, key: String, d: Deprecation): String {
            val parts = ArrayList<String>()
            if (d.sunset != null) {
                val format = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT)
                format.timeZone = TimeZone.getTimeZone("UTC")
                parts.add("sunset ${format.format(Date(d.sunset))}")
            }
            // The server writes the replacement as "<segment>/<key>". It is text from the server, so the logger redacts it.
            if (d.replacedBy != null) parts.add("use ${d.replacedBy}")
            return "prefbase: $segment.$key is deprecated${if (parts.isEmpty()) "" else " (${parts.joinToString(", ")})"}"
        }
    }
}

/** A user of the project. */
public class PrefbaseUser internal constructor(private val client: Prefbase, private val id: String) {
    /** One segment of this user. */
    public fun segment(name: String): PrefbaseSegment = PrefbaseSegment(client, client.slot(name, id))

    // No user id: a log line never holds one.
    override fun toString(): String = "PrefbaseUser(project=${client.project})"
}

/** One segment of one user, or one project-scope segment. Every call but [cached] blocks. */
public class PrefbaseSegment internal constructor(private val client: Prefbase, private val slot: Slot) {
    /**
     * Reads the segment. It does not throw while any fallback exists: the fresh value, else the copy in memory (even
     * when expired), else the copy on disk, else the defaults of `prefbase.json`. A fallback sets `stale = true`.
     * It throws [PrefbaseUnavailableException] when there is none.
     */
    public fun get(): SegmentState = client.read(slot, false)

    /**
     * Asks the server now, whatever the TTL says, and stores the answer in memory and on disk. It never throws: it
     * returns the fresh state, or null when the server gave no usable answer. Call it from a timer or a worker.
     */
    public fun refresh(): SegmentState? = try {
        client.read(slot, true).takeIf { !it.stale }
    } catch (e: Exception) {
        null
    }

    /**
     * Returns the best copy the SDK has, without a request: the copy in memory, else the copy on disk, else the
     * defaults of `prefbase.json`. `stale` is true unless the copy in memory is younger than the TTL. It returns null
     * when the SDK has none of these, and never throws. It may read one small file, once.
     */
    public fun cached(): SegmentState? = client.cached(slot)

    /** Writes values. It returns the new state, or throws [PrefbaseException] or [PrefbaseUnavailableException]. */
    @JvmOverloads
    public fun set(values: Map<String, Any?>, ifRevision: Long? = null): SegmentState = client.write(slot, values, null, ifRevision)

    /** Removes the values of these keys, so the defaults apply again. */
    public fun unset(vararg keys: String): SegmentState = client.write(slot, null, keys.toList(), null)

    /** The same as `unset(key)`. */
    public fun reset(key: String): SegmentState = client.write(slot, null, listOf(key), null)

    /** Sets and unsets in one request, so the server applies both or neither. A key may not be in both. */
    @JvmOverloads
    public fun update(set: Map<String, Any?>? = null, unset: List<String>? = null, ifRevision: Long? = null): SegmentState =
        client.write(slot, set, unset, ifRevision)

    /** Shows why the value of `key` is what it is. It never registers a user, and it does not fall back. */
    public fun explain(key: String): Explanation = client.explain(slot, key)

    /**
     * The options of a preference with an options function: the values a write may set now, with their labels. It
     * reads the project's definitions and keeps them like a segment: fresh within `ttlMillis`, else the server, else
     * the copy in memory (even expired), else the copy on disk, else the fallback list of `prefbase.json`. It returns
     * null when the preference has no options function, and throws [PrefbaseUnavailableException] when it has nothing
     * to give.
     */
    public fun options(key: String): Options? = client.options(slot, key)

    override fun toString(): String = "PrefbaseSegment(${slot.segment})"
}

/** One segment of one user, or one project-scope segment: what the SDK caches and requests. */
internal class Slot(val segment: String, val user: String?, val path: String, val id: String)

internal class Entry(val state: RawState, val etag: String?, @Volatile var checkedAt: Long)

internal class DefinitionsEntry(val body: Definitions, val checkedAt: Long)

/** A read answers with a state and whether it came from a fallback. */
internal class Outcome(val state: RawState, val stale: Boolean)

/** What the SDK keeps of a response: the status, the ETag and the parsed JSON body (null when there is none). */
internal class HttpResult(val status: Int, val etag: String?, val json: Any?)

/** The request never produced a response: a network error or a timeout. `reason` has the token removed. */
internal class NetworkError(val reason: String) : Exception(reason)

/** One request with the token, and the one retry of a GET. */
internal class Http(
    private val baseUrl: String,
    private val token: String,
    private val timeoutMillis: Int,
    private val transport: PrefbaseTransport,
) {
    /** Sends one request. A GET gets one quick retry on a network error and on 502, 503 and 504. It throws [NetworkError]. */
    fun request(method: String, path: String, headers: Map<String, String>, body: String?): HttpResult {
        if (method != "GET") return once(method, path, headers, body)
        var failure: NetworkError? = null
        var result: HttpResult? = null
        for (attempt in 0 until 2) {
            if (attempt > 0) {
                try {
                    Thread.sleep(RETRY_DELAY_MILLIS)
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
            }
            try {
                result = once(method, path, headers, body)
                failure = null
                if (result.status !in RETRY_STATUSES) return result
            } catch (e: NetworkError) {
                failure = e
                result = null
            }
        }
        failure?.let { throw it }
        return result ?: throw NetworkError("the request failed")
    }

    private fun once(method: String, path: String, headers: Map<String, String>, body: String?): HttpResult {
        val all = LinkedHashMap<String, String>()
        all["Authorization"] = "Bearer $token"
        all["Accept"] = "application/json"
        all.putAll(headers)
        val request = PrefbaseRequest(method, baseUrl + path, all, body?.toByteArray(Charsets.UTF_8), timeoutMillis)
        val response = try {
            transport.send(request)
        } catch (e: SocketTimeoutException) {
            throw NetworkError("the request timed out after $timeoutMillis ms")
        } catch (e: IOException) {
            throw NetworkError(describe(e))
        } catch (e: RuntimeException) {
            throw NetworkError(describe(e))
        }
        val json = if (response.body.isEmpty()) {
            null
        } else {
            try {
                Json.parse(response.body)
            } catch (e: IllegalArgumentException) {
                null
            }
        }
        return HttpResult(response.status, response.etag, json)
    }

    /** Describes a failure in one line. It keeps no exception, only text without the token. */
    private fun describe(e: Throwable): String {
        var text = "${e.javaClass.simpleName}: ${e.message}"
        val cause = e.cause
        if (cause != null) text += " (${cause.javaClass.simpleName}: ${cause.message})"
        return redact(text, token)
    }

    private companion object {
        const val RETRY_DELAY_MILLIS = 100L
        val RETRY_STATUSES = setOf(502, 503, 504)
    }
}
