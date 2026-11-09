package dev.prefbase

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.URI
import java.security.MessageDigest
import java.util.Base64
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

const val TOKEN = "pbp_test_token_0123456789abcdef"

/** `options`: a preference with an options function, and the options on offer, as the definitions send them. */
class FakePref(val key: String, var def: PreferenceDefinition, var state: String = "public", var deprecated: Deprecation? = null, var options: Options? = null)

class FakeSegment(val key: String, val scope: String, var preferences: MutableList<FakePref>)

/** What the server does with the next request instead of answering it. */
sealed class Behavior {
    data class Status(val status: Int, val body: Any? = null) : Behavior()
    object Drop : Behavior()
    object Hang : Behavior()
    data class Delay(val ms: Long) : Behavior()
}

class Recorded(val method: String, val path: String, val headers: Map<String, String>, val body: String) {
    /** What the server answered. Null until it has answered (and for a dropped or hung request). */
    @Volatile var status: Int? = null

    @Volatile var etag: String? = null
}

fun pref(key: String, type: String, default: Any?, nullable: Boolean = false, element: Element? = null, constraints: Constraints? = null) =
    FakePref(key, PreferenceDefinition(key = key, type = type, element = element, nullable = nullable, default = default, constraints = constraints))

val PERSON = Element("object", mapOf("name" to Field("string", true), "age" to Field("int", false)))

/** The definitions most tests use. */
fun standardSegments(): MutableList<FakeSegment> = mutableListOf(
    FakeSegment(
        "settings",
        "user",
        mutableListOf(
            pref("theme", "string", "light", constraints = Constraints(enum = listOf("light", "dark"))),
            pref("fontSize", "int", 14L, constraints = Constraints(min = 8.0, max = 40.0)),
            pref("notifications", "bool", true),
            pref("timezone", "string", null, nullable = true),
            pref("ratio", "double", 1.5),
            pref("tags", "list", emptyList<Any?>(), element = Element("string", null), constraints = Constraints(maxItems = 5)),
            pref("children", "list", emptyList<Any?>(), element = PERSON),
            pref("limits", "map", emptyMap<String, Any?>(), element = Element("int", null)),
        ),
    ),
    FakeSegment("global", "project", mutableListOf(pref("siteName", "string", "Prefbase"))),
)

/**
 * A fake Prefbase server for the SDK tests. It speaks the `/api/v1` contract: bearer auth (401, 403), the segment
 * GET with an ETag that is a hash of the whole body and 304 on a matching `If-None-Match`, PATCH with `If-Match`
 * (412), `definitions` and `explain`. It stores a write without checking its values: a test that needs a 422 scripts
 * one. The one check is the options of a preference: a value they do not offer is refused with 422 `not_offered` on a
 * write, and marked `not_offered` on a read. It records every request. Each request runs on its own thread, so a hung
 * request blocks nothing else.
 */
class FakeServer(
    val token: String = TOKEN,
    val project: String = "demo",
    val segments: MutableList<FakeSegment> = standardSegments(),
    private val readOnly: Boolean = false,
) : AutoCloseable {
    val requests = CopyOnWriteArrayList<Recorded>()

    @Volatile var definitionVersion = 1L
    private val scripted = ConcurrentLinkedQueue<Behavior>()

    @Volatile private var permanent: Behavior? = null
    private val stored = ConcurrentHashMap<String, MutableMap<String, Any?>>()
    private val revisions = ConcurrentHashMap<String, Long>()
    private val executor = Executors.newCachedThreadPool()
    private val released = CountDownLatch(1)
    private var server: HttpServer = bind(0)
    val port: Int = server.address.port
    val url: String get() = "http://127.0.0.1:$port"

    /** The next requests get these behaviors, one each, in order. */
    fun script(vararg behaviors: Behavior) {
        scripted.addAll(behaviors)
    }

    /** Every request gets this behavior until it is set to null. */
    fun always(behavior: Behavior?) {
        permanent = behavior
    }

    fun find(segment: String, key: String): FakePref =
        segments.first { it.key == segment }.preferences.first { it.key == key }

    /** Changes the default of a published preference. */
    fun setDefault(segment: String, key: String, value: Any?) {
        val p = find(segment, key)
        p.def = p.def.copy(default = value)
    }

    /** Stores a value without a check, as an older definition would have allowed it. */
    fun setStored(segment: String, user: String?, key: String, value: Any?) {
        slotOf(segment, user)[key] = value
    }

    /** Changes the options on offer of a preference, as a function's new result would. */
    fun setOptions(segment: String, key: String, options: Options) {
        find(segment, key).options = options
    }

    /** Stops listening. A request then gets "connection refused". */
    fun stop() {
        server.stop(0)
    }

    /** Listens again on the same port. */
    fun restart() {
        server = bind(port)
    }

    override fun close() {
        server.stop(0)
        released.countDown()
        executor.shutdownNow()
        executor.awaitTermination(5, TimeUnit.SECONDS)
    }

    private fun bind(port: Int): HttpServer {
        var last: Exception? = null
        repeat(50) {
            try {
                val s = HttpServer.create(InetSocketAddress("127.0.0.1", port), 0)
                s.executor = executor
                s.createContext("/") { handle(it) }
                s.start()
                return s
            } catch (e: java.net.BindException) {
                last = e
                Thread.sleep(20)
            }
        }
        throw last!!
    }

    // A stored value may be null, which a ConcurrentHashMap cannot hold.
    private fun slotOf(segment: String, user: String?): MutableMap<String, Any?> =
        stored.computeIfAbsent("$segment|${user ?: ""}") { Collections.synchronizedMap(LinkedHashMap()) }

    private fun served(segment: FakeSegment): List<FakePref> = segment.preferences.filter { it.state == "public" || it.state == "deprecated" }

    /** The segment as a reader gets it. A stored value that no longer fits is ignored. */
    private fun resolve(segment: FakeSegment, user: String?): Map<String, Any?> {
        val slot = slotOf(segment.key, user)
        val values = LinkedHashMap<String, Any?>()
        val sources = LinkedHashMap<String, Any?>()
        val meta = LinkedHashMap<String, Any?>()
        for (p in served(segment)) {
            var value = p.def.default
            var source = "default"
            if (slot.containsKey(p.key)) {
                val candidate = slot[p.key]
                if (Validator.check(p.def, candidate) == null) {
                    value = candidate
                    source = segment.scope
                    // A stored value that the options no longer offer is still served, and marked.
                    if (!offered(p, candidate)) meta[p.key] = mapOf("not_offered" to true)
                } else {
                    meta[p.key] = mapOf("invalid_override" to true)
                }
            }
            values[p.key] = value
            sources[p.key] = source
            if (p.state == "deprecated") {
                val d = p.deprecated ?: Deprecation(1_700_000_000_000L, null, null)
                @Suppress("UNCHECKED_CAST")
                val m = LinkedHashMap((meta[p.key] as Map<String, Any?>?) ?: emptyMap())
                m["deprecated"] = mapOf("since" to d.since, "sunset" to d.sunset, "replacedBy" to d.replacedBy)
                meta[p.key] = m
            }
        }
        val revision = revisions["${segment.key}|${user ?: ""}"] ?: 0L
        return linkedMapOf("values" to values, "sources" to sources, "meta" to meta, "revision" to revision)
    }

    private fun handle(exchange: HttpExchange) {
        val body = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
        val headers = exchange.requestHeaders.entries.associate { (k, v) -> k.lowercase() to v.joinToString(",") }
        val record = Recorded(exchange.requestMethod, exchange.requestURI.rawPath, headers, body)
        requests.add(record)
        when (val behavior = scripted.poll() ?: permanent) {
            is Behavior.Drop -> return exchange.close()
            is Behavior.Hang -> {
                released.await()
                return exchange.close()
            }
            is Behavior.Status -> return send(exchange, record, behavior.status, behavior.body)
            is Behavior.Delay -> Thread.sleep(behavior.ms)
            null -> Unit
        }
        try {
            synchronized(this) { route(exchange, record, body) }
        } catch (e: Exception) {
            send(exchange, record, 500, mapOf("error" to "internal error", "code" to "internal"))
            System.err.println("fake server bug: $e")
        }
    }

    private fun send(exchange: HttpExchange, record: Recorded, status: Int, body: Any?, etag: String? = null) {
        val bytes = if (body == null) ByteArray(0) else Json.write(body).toByteArray(Charsets.UTF_8)
        // Recorded before the client can see the answer, so a test reads it without a race.
        record.status = status
        record.etag = etag
        if (body != null) exchange.responseHeaders.add("Content-Type", "application/json")
        exchange.responseHeaders.add("Cache-Control", "no-cache")
        if (etag != null) exchange.responseHeaders.add("ETag", etag)
        exchange.sendResponseHeaders(status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
        if (bytes.isNotEmpty()) exchange.responseBody.write(bytes)
        exchange.close()
    }

    private fun fail(exchange: HttpExchange, record: Recorded, status: Int, code: String, error: String, hint: String, key: String? = null, expected: String? = null) {
        val body = linkedMapOf<String, Any?>("error" to error, "code" to code)
        if (key != null) body["key"] = key
        if (expected != null) body["expected"] = expected
        body["hint"] = hint
        send(exchange, record, status, body)
    }

    private fun route(exchange: HttpExchange, record: Recorded, body: String) {
        val method = exchange.requestMethod
        if (record.headers["authorization"] != "Bearer $token") {
            return fail(exchange, record, 401, "unauthorized", "missing or invalid token", "send Authorization: Bearer <project token>")
        }
        val parts = record.path.split("/").filter { it.isNotEmpty() }.map { java.net.URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }
        if (parts.size < 4 || parts[0] != "api" || parts[1] != "v1" || parts[2] != "projects") {
            return fail(exchange, record, 404, "not_found", "no such route", "see /openapi.json")
        }
        if (parts[3] != project) return fail(exchange, record, 403, "forbidden_project", "this token belongs to another project", "use the token of this project")
        if (readOnly && method != "GET") return fail(exchange, record, 403, "token_read_only", "this token is read only", "use a read-write token")
        val rest = parts.drop(4)
        if (rest == listOf("definitions") && method == "GET") return definitions(exchange, record)
        var user: String? = null
        var tail = rest
        if (rest.size >= 2 && rest[0] == "users") {
            user = rest[1]
            tail = rest.drop(2)
        }
        if (tail.size < 2 || tail[0] != "segments") return fail(exchange, record, 404, "not_found", "no such route", "see /openapi.json")
        val segment = segments.firstOrNull { it.key == tail[1] }
            ?: return fail(exchange, record, 404, "segment_not_found", "the project has no such segment", "list the segments with GET /definitions")
        if (segment.scope == "project" && user != null) return fail(exchange, record, 400, "user_not_allowed", "a project-scope segment takes no user", "remove the user from the path")
        if (segment.scope == "user" && user == null) return fail(exchange, record, 400, "user_required", "a user-scope segment needs a user", "use /users/{user}/segments/{segment}")
        if (tail.size == 4 && tail[2] == "explain" && method == "GET") return explain(exchange, record, segment, user, tail[3])
        if (tail.size != 2) return fail(exchange, record, 404, "not_found", "no such route", "see /openapi.json")
        when (method) {
            "GET" -> {
                val resolved = resolve(segment, user)
                val etag = etagOf(resolved)
                if (matches(record.headers["if-none-match"], etag)) return send(exchange, record, 304, null, etag)
                send(exchange, record, 200, resolved, etag)
            }
            "PATCH" -> patch(exchange, record, segment, user, body)
            else -> fail(exchange, record, 404, "not_found", "no such route", "see /openapi.json")
        }
    }

    private fun patch(exchange: HttpExchange, record: Recorded, segment: FakeSegment, user: String?, text: String) {
        if (record.headers["content-type"]?.startsWith("application/json") != true) {
            return fail(exchange, record, 415, "unsupported_media_type", "send application/json", "set Content-Type: application/json")
        }
        val change = try {
            Json.parse(text) as Map<*, *>
        } catch (e: Exception) {
            return fail(exchange, record, 400, "invalid_request", "the body is not JSON", "send { set?, unset? }")
        }
        val set = (change["set"] as? Map<*, *>) ?: emptyMap<String, Any?>()
        val unset = (change["unset"] as? List<*>) ?: emptyList<Any?>()
        if (set.isEmpty() && unset.isEmpty()) return fail(exchange, record, 400, "invalid_request", "the write changes nothing", "send set or unset")
        if (unset.any { set.containsKey(it) }) return fail(exchange, record, 400, "invalid_request", "a key is in both set and unset", "put each key in set or in unset, not both")
        val id = "${segment.key}|${user ?: ""}"
        val revision = revisions[id] ?: 0L
        val ifMatch = record.headers["if-match"]
        if (ifMatch != null && ifMatch != "*") {
            if (!Regex("^\"\\d+\"$").matches(ifMatch)) return fail(exchange, record, 400, "invalid_request", "If-Match is the revision as a quoted whole number", "send the revision of the last read")
            if (ifMatch != "\"$revision\"") return fail(exchange, record, 412, "revision_mismatch", "the segment changed since you read it", "read it again and retry")
        }
        for ((key, value) in set) {
            val p = served(segment).firstOrNull { it.key == key }
                ?: return fail(exchange, record, 422, "unknown_preference", "the segment has no such preference", "list the preferences with GET /definitions", key as String)
            if (!offered(p, value)) {
                return fail(
                    exchange,
                    record,
                    422,
                    "not_offered",
                    "$key: the value is not one of the options on offer",
                    "read the project's definitions for the options of this preference, and send one of them",
                    key as String,
                    "one of the options in the definitions",
                )
            }
        }
        val slot = slotOf(segment.key, user)
        for ((key, value) in set) slot[key as String] = value
        for (key in unset) slot.remove(key)
        revisions[id] = revision + 1
        val resolved = resolve(segment, user)
        send(exchange, record, 200, resolved, etagOf(resolved))
    }

    private fun explain(exchange: HttpExchange, record: Recorded, segment: FakeSegment, user: String?, key: String) {
        val p = served(segment).firstOrNull { it.key == key }
            ?: return fail(exchange, record, 404, "preference_not_found", "the segment has no such preference", "list the preferences with GET /definitions", key)
        val slot = slotOf(segment.key, user)
        val has = slot.containsKey(key)
        val resolved = resolve(segment, user)
        val values = resolved["values"] as Map<*, *>
        val sources = resolved["sources"] as Map<*, *>
        send(
            exchange,
            record,
            200,
            linkedMapOf(
                "key" to key,
                "state" to p.state,
                "type" to p.def.type,
                "default" to p.def.default,
                "stored" to (if (has) slot[key] else null),
                "stored_valid" to (if (has) Validator.check(p.def, slot[key]) == null else null),
                "value" to values[key],
                "source" to (if (sources[key] == "default") "default" else segment.scope),
            ),
        )
    }

    private fun definitions(exchange: HttpExchange, record: Recorded) {
        val body = linkedMapOf(
            "definition_version" to definitionVersion,
            "segments" to segments.map { s ->
                linkedMapOf(
                    "key" to s.key,
                    "scope" to s.scope,
                    "preferences" to served(s).map { p -> wire(p.def.copy(state = p.state, version = 1, deprecated = p.deprecated, options = p.options)) },
                )
            },
        )
        val etag = etagOf(body)
        if (matches(record.headers["if-none-match"], etag)) return send(exchange, record, 304, null, etag)
        send(exchange, record, 200, body, etag)
    }

    /** A `prefbase.json` the way an app ships it: the server's definitions without state, version and description. */
    fun shipped(definitionVersion: Long = this.definitionVersion): Definitions = Definitions.parse(
        Json.write(
            linkedMapOf(
                "project" to project,
                "definition_version" to definitionVersion,
                "segments" to segments.map { s -> linkedMapOf("key" to s.key, "scope" to s.scope, "preferences" to s.preferences.map { wire(it.def) }) },
            ),
        ),
    )

    companion object {
        /** The ETag of a body: a hash of the whole body in canonical JSON, in quotes, as the server makes it. */
        fun etagOf(body: Any?): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(canonical(body).toByteArray(Charsets.UTF_8))
            return "\"" + Base64.getUrlEncoder().withoutPadding().encodeToString(digest).substring(0, 22) + "\""
        }

        private fun canonical(value: Any?): String = when (value) {
            is Map<*, *> -> value.keys.map { it as String }.sorted().joinToString(",", "{", "}") { "${Json.write(it)}:${canonical(value[it])}" }
            is List<*> -> value.joinToString(",", "[", "]") { canonical(it) }
            else -> Json.write(value)
        }

        /** `If-None-Match`: `*`, or tags separated by commas. The comparison is weak, so `W/"x"` matches `"x"`. */
        fun matches(header: String?, etag: String): Boolean {
            if (header == null) return false
            val tags = header.split(",").map { it.trim() }
            return tags.contains("*") || tags.any { it.removePrefix("W/") == etag }
        }

        fun pathOf(url: String): String = URI(url).rawPath

        /** True when a value is on offer: a preference without options offers every value, and a list's every item must be offered. */
        fun offered(p: FakePref, value: Any?): Boolean {
            val o = p.options ?: return true
            if (value == null) return true
            val on = o.items.map { Json.write(it.value) }.toSet()
            return if (value is List<*>) value.all { Json.write(it) in on } else Json.write(value) in on
        }
    }
}

/** Options as the server's definitions send them: `{ items, source, fetchedAt, stale }`, without `fallback`. */
fun wire(o: Options): Map<String, Any?> = linkedMapOf(
    "items" to o.items.map { i -> if (i.label == null) mapOf("value" to i.value) else linkedMapOf("value" to i.value, "label" to i.label) },
    "source" to o.source.wire,
    "fetchedAt" to o.fetchedAt,
    "stale" to o.stale,
)

/** A preference definition as the server's JSON writes it. Fields the definition does not have are left out. */
fun wire(p: PreferenceDefinition): Map<String, Any?> {
    val out = linkedMapOf<String, Any?>("key" to p.key)
    if (p.state != null) out["state"] = p.state
    if (p.version != null) out["version"] = p.version
    out["type"] = p.type
    p.element?.let { e ->
        val el = linkedMapOf<String, Any?>("type" to e.type)
        e.fields?.let { fields -> el["fields"] = fields.mapValues { (_, f) -> if (f.required) mapOf("type" to f.type, "required" to true) else mapOf("type" to f.type) } }
        out["element"] = el
    }
    out["nullable"] = p.nullable
    if (p.hasDefault) out["default"] = p.default
    p.constraints?.let { c ->
        val m = linkedMapOf<String, Any?>()
        c.enum?.let { m["enum"] = it }
        c.min?.let { m["min"] = it }
        c.max?.let { m["max"] = it }
        c.pattern?.let { m["pattern"] = it }
        c.maxLength?.let { m["maxLength"] = it }
        c.maxItems?.let { m["maxItems"] = it }
        out["constraints"] = m
    }
    if (p.description != null) out["description"] = p.description
    p.deprecated?.let { d -> out["deprecated"] = linkedMapOf("since" to d.since, "sunset" to d.sunset, "replacedBy" to d.replacedBy) }
    p.options?.let { out["options"] = wire(it) }
    // Through JSON and back, so numbers compare as the server's do (8.0 is 8).
    @Suppress("UNCHECKED_CAST")
    return Json.parse(Json.write(out)) as Map<String, Any?>
}
