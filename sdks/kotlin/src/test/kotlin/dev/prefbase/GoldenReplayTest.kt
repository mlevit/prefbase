package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * The golden contract files: what the server answers to `/api/v1` requests. The server's own test replays them
 * against the real app. Here they are replayed the other way round: a replay server answers every request with the
 * recorded response, and the SDK makes the requests. So the test fails when
 * - the SDK sends a request that differs from the recorded one (path, listed headers, body), or
 * - the SDK cannot read, or misreads, a recorded answer (a segment, a 304, an error body, the definitions).
 *
 * Most steps go through the SDK as they are. A step that the SDK would never send as it stands (a weak ETag, an
 * If-Match without quotes, a text/plain body, a bad token, a body with a key the contract does not know) goes through
 * the SDK too, but a transport around the default one swaps in the recorded header or body, so the SDK still reads
 * the answer. A step that has no SDK method at all is sent as plain HTTP and counted in RAW_STEPS.
 *
 * After each definitions step, the driver also calls `options(key)` for every preference of the answer, on a client
 * whose TTL keeps the answer fresh. The call must send no request (the replay server would count a step too many), and
 * must give the recorded `options`, or null.
 */
class GoldenReplayTest {
    @Test
    fun findsTheFiles() {
        assertTrue("found ${runs.size} files in $dir", runs.size >= 22)
    }

    @Test
    fun replaysEveryFileThroughTheSdk() {
        val failures = runs.values.filter { it.problems.isNotEmpty() || it.served != it.steps }
        assertTrue(
            failures.joinToString("\n") { "${it.name}: served ${it.served} of ${it.steps}\n  " + it.problems.joinToString("\n  ") },
            failures.isEmpty(),
        )
    }

    @Test
    fun sendsEveryStepThroughTheSdkExceptTheOnesThatHaveNoSdkMethod() {
        assertEquals(RAW_STEPS, runs.values.flatMap { it.raw }.sorted())
    }

    @Test
    fun warnsOncePerDeprecatedPreferenceWhenItReadsTheRecordedAnswersOfFile13() {
        assertEquals(
            listOf(
                "prefbase: prefs.legacy_mode is deprecated (sunset 2026-01-01, use prefs/theme)",
                "prefbase: site.maintenance is deprecated",
            ),
            runs["13-deprecated"]?.lines,
        )
    }

    @Test
    fun logsNoToken() {
        for (run in runs.values) {
            for (token in REPLAY_TOKENS.values) assertFalse("${run.name} logged a token", run.lines.joinToString("\n").contains(token))
        }
    }

    class Run(val name: String, val steps: Int, val served: Int, val problems: List<String>, val raw: List<String>, val lines: List<String>)

    companion object {
        private val dir = File(System.getProperty("prefbase.contractDir") ?: "../../server/test/fixtures/contract")

        /** The steps that no SDK method makes. Anything else that is added to a file must go through the SDK. */
        private val RAW_STEPS = listOf(
            "09-path-errors step 11", // GET /api/v1/projects/demo/nothing: a path that is no route
            "11-definitions step 2", // the SDK does not send If-None-Match for the definitions, so it never gets their 304
            "11-definitions step 3",
        )

        /** Every file, replayed once for the whole class. */
        private val runs: Map<String, Run> by lazy {
            val files = dir.listFiles { f -> Regex("^\\d+-.+\\.json$").matches(f.name) }?.sortedBy { it.name } ?: emptyList()
            files.associate { f ->
                val file = GoldenFile.load(f)
                file.name to replay(file)
            }
        }

        private fun replay(file: GoldenFile): Run {
            Warnings.reset()
            val driver = Driver(file)
            try {
                file.steps.forEachIndexed { i, step ->
                    val label = "${file.name} step ${i + 1}"
                    try {
                        driver.run(label, step)
                    } catch (e: Throwable) {
                        driver.server.problems.add("$label: ${e.message ?: e}")
                    }
                }
            } finally {
                driver.server.close()
                Warnings.reset()
            }
            return Run(file.name, file.steps.size, driver.server.served, driver.server.problems.toList(), driver.raw, driver.lines.lines.toList())
        }
    }

    /** Drives the SDK through one file. */
    private class Driver(file: GoldenFile) {
        val server = ReplayServer(file)
        val lines = Lines()
        val raw = mutableListOf<String>()

        /** What the next request of the SDK gets in place of its own header (null: no such header) or body. */
        @Volatile var headers: Map<String, String?> = emptyMap()

        @Volatile var body: String? = null
        private val overriding = PrefbaseTransport { request ->
            val sent = LinkedHashMap(request.headers)
            for ((name, value) in headers) {
                sent.keys.removeAll { it.equals(name, ignoreCase = true) }
                if (value != null) sent[name] = value
            }
            val bytes = body?.toByteArray(Charsets.UTF_8) ?: request.body
            UrlConnectionTransport().send(PrefbaseRequest(request.method, request.url, sent, bytes, request.timeoutMillis))
        }
        private val clients = HashMap<String, Prefbase>()

        /** The ETag the SDK holds for a slot, from the recorded answers. */
        private val etags = HashMap<String, String>()

        /** The last 200 body of a slot. */
        private val bodies = HashMap<String, Map<*, *>?>()

        private fun clientFor(project: String, token: String): Pair<String, Prefbase> {
            val key = "$project|$token"
            // ttlMillis 0: every get() asks the replay server, as every step of a file is a request.
            val client = clients.getOrPut(key) { Prefbase(server.url, token, project, ttlMillis = 0, logger = lines, transport = overriding) }
            return key to client
        }

        /**
         * A client for the definitions steps. definitions() always asks the server. Its TTL keeps the answer fresh, so
         * options(key) answers from it with no request: a request would be a step too many for the replay server.
         */
        private val definitionsClients = HashMap<String, Prefbase>()

        private fun definitionsClientFor(project: String, token: String): Prefbase = definitionsClients.getOrPut("$project|$token") {
            Prefbase(server.url, token, project, ttlMillis = 60_000, logger = lines, transport = overriding)
        }

        fun run(label: String, step: GoldenStep) {
            headers = emptyMap()
            body = null
            val path = fill(step.path, server.vars)
            val route = Route.parse(path)
            val hasConditional = headerOf(step.headers, "if-none-match") != null
            if (route == null || (route.kind == "definitions" && (hasConditional || step.status == 304))) {
                raw.add(label)
                val connection = URL(server.url + path).openConnection() as HttpURLConnection
                connection.requestMethod = step.method
                for ((name, value) in step.headers) connection.setRequestProperty(name, fill(value, server.vars))
                val status = connection.responseCode
                (if (status >= 400) connection.errorStream else connection.inputStream)?.use { it.readBytes() }
                assertEquals(label, step.status, status)
                return
            }

            // Headers and a body that the SDK does not make by itself.
            val swap = LinkedHashMap<String, String?>()
            var token = fill("{{TOKEN}}", server.vars)
            val auth = headerOf(step.headers, "authorization")
            if (auth == null) {
                swap["Authorization"] = null
            } else {
                val value = fill(auth, server.vars)
                val bearer = Regex("^Bearer (\\S+)$").find(value)
                if (bearer != null) token = bearer.groupValues[1] else swap["Authorization"] = value
            }
            for ((name, value) in step.headers) {
                if (name.lowercase() !in listOf("authorization", "if-none-match", "if-match", "content-type")) swap[name] = fill(value, server.vars)
            }

            val (clientKey, client) = clientFor(route.project, token)
            val slot = "$clientKey|$path"
            val recordedEtag = headerOf(step.responseHeaders, "etag")
            val answer = step.response["body"] as Map<*, *>?

            if (route.kind == "definitions") {
                headers = swap
                val defs = definitionsClientFor(route.project, token)
                if (step.status != 200) return expectRefusal(label, step.status, answer) { defs.definitions() }
                assertEquals(label, answer, wireOf(defs.definitions()))
                // Each preference: options(key) reads its options from the definitions above, or gives null.
                for (seg in answer?.get("segments") as List<*>) {
                    val segment = seg as Map<*, *>
                    for (p in segment["preferences"] as List<*>) {
                        val pref = p as Map<*, *>
                        val o = pref["options"] as Map<*, *>?
                        val want = o?.let { linkedMapOf("items" to it["items"], "source" to it["source"], "fetchedAt" to it["fetchedAt"], "fallback" to (it["fetchedAt"] == null), "stale" to it["stale"]) }
                        val got = defs.segment(segment["key"] as String).options(pref["key"] as String)?.let { wire(it) + ("fallback" to it.fallback) }
                        assertEquals("$label options of ${pref["key"]}", Json.parse(Json.write(want)), Json.parse(Json.write(got)))
                    }
                }
                return
            }
            val segment = if (route.user == null) client.segment(route.segment) else client.user(route.user).segment(route.segment)

            if (route.kind == "explain") {
                headers = swap
                if (step.status == 200) assertEquals(label, answer, wireOf(segment.explain(route.key!!))) else expectRefusal(label, step.status, answer) { segment.explain(route.key!!) }
                return
            }

            if (step.method == "GET") {
                val conditional = headerOf(step.headers, "if-none-match")
                if (conditional == null) {
                    // The SDK would send the ETag it holds. The file's request has none, so the SDK starts again.
                    client.invalidate()
                    etags.keys.removeAll { it.startsWith("$clientKey|") }
                } else {
                    val wanted = fill(conditional, server.vars)
                    if (etags[slot] != wanted) swap["If-None-Match"] = wanted
                }
                headers = swap
                when (step.status) {
                    200 -> {
                        expectState(label, answer, segment.get())
                        if (recordedEtag == null) etags.remove(slot) else etags[slot] = recordedEtag
                        bodies[slot] = answer
                    }
                    304 -> expectState(label, bodies[slot], segment.get())
                    else -> {
                        // A read does not throw a refusal: it falls back, and with nothing to fall back on it is unavailable.
                        try {
                            assertTrue(label, segment.get().stale)
                        } catch (e: PrefbaseUnavailableException) {
                            val reason = "${step.status} ${answer?.get("code")}"
                            assertTrue("$label: ${e.reason} names $reason", e.reason.contains(reason))
                        }
                    }
                }
                return
            }

            // PATCH
            val contentType = headerOf(step.headers, "content-type")
            if (contentType != null && contentType != "application/json") swap["Content-Type"] = contentType
            var ifRevision: Long? = null
            headerOf(step.headers, "if-match")?.let { ifMatch ->
                val value = fill(ifMatch, server.vars)
                val quoted = Regex("^\"(\\d+)\"$").find(value)
                if (quoted == null) swap["If-Match"] = value else ifRevision = quoted.groupValues[1].toLong()
            }
            val sent = step.request["body"] as Map<*, *>?
            val known = sent != null && sent.keys.all { it == "set" || it == "unset" }
            if (!known) body = Json.write(sent)
            headers = swap
            @Suppress("UNCHECKED_CAST")
            val set = if (known) sent["set"] as Map<String, Any?>? else emptyMap()
            @Suppress("UNCHECKED_CAST")
            val unset = if (known) sent["unset"] as List<String>? else null
            if (step.status == 200) {
                expectState(label, answer, segment.update(set, unset, ifRevision))
                if (recordedEtag == null) etags.remove(slot) else etags[slot] = recordedEtag
                bodies[slot] = answer
            } else {
                expectRefusal(label, step.status, answer) { segment.update(set, unset, ifRevision) }
            }
        }
    }

    /** The call a step's path stands for, or null when no SDK method makes that request. */
    private class Route(val kind: String, val project: String, val user: String?, val segment: String, val key: String?) {
        companion object {
            private fun dec(part: String): String = java.net.URLDecoder.decode(part.replace("+", "%2B"), "UTF-8")

            fun parse(path: String): Route? {
                Regex("^/api/v1/projects/([^/]+)/users/([^/]+)/segments/([^/]+)(?:/explain/([^/]+))?$").find(path)?.let { m ->
                    val key = m.groups[4]?.value
                    return Route(if (key == null) "segment" else "explain", dec(m.groupValues[1]), dec(m.groupValues[2]), dec(m.groupValues[3]), key?.let(::dec))
                }
                Regex("^/api/v1/projects/([^/]+)/segments/([^/]+)(?:/explain/([^/]+))?$").find(path)?.let { m ->
                    val key = m.groups[3]?.value
                    return Route(if (key == null) "segment" else "explain", dec(m.groupValues[1]), null, dec(m.groupValues[2]), key?.let(::dec))
                }
                Regex("^/api/v1/projects/([^/]+)/definitions$").find(path)?.let { m -> return Route("definitions", dec(m.groupValues[1]), null, "", null) }
                return null
            }
        }
    }
}

/** The state the SDK returns is the recorded body, and it did not come from a fallback. */
fun expectState(label: String, body: Map<*, *>?, state: SegmentState) {
    val got = linkedMapOf(
        "values" to state.values,
        "sources" to state.sources.mapValues { it.value.wire },
        "meta" to state.meta.mapValues { wireOf(it.value) },
        "revision" to state.revision,
    )
    val want = linkedMapOf("values" to body?.get("values"), "sources" to body?.get("sources"), "meta" to body?.get("meta"), "revision" to body?.get("revision"))
    assertEquals(label, Json.parse(Json.write(want)), Json.parse(Json.write(got)))
    assertFalse("$label: stale", state.stale)
}

/** The call throws a [PrefbaseException] with the fields of the recorded error body. */
fun expectRefusal(label: String, status: Int, body: Map<*, *>?, call: () -> Any?) {
    try {
        call()
        fail("$label: expected a refusal $status")
    } catch (e: PrefbaseException) {
        assertEquals(
            label,
            listOf(status, body?.get("code"), body?.get("error"), body?.get("hint") ?: "", body?.get("key"), body?.get("expected")),
            listOf(e.status, e.code, e.message, e.hint, e.key, e.expected),
        )
    }
}

fun wireOf(meta: PreferenceMeta): Map<String, Any?> {
    val out = linkedMapOf<String, Any?>()
    meta.deprecated?.let { d -> out["deprecated"] = linkedMapOf("since" to d.since, "sunset" to d.sunset, "replacedBy" to d.replacedBy) }
    if (meta.invalidOverride) out["invalid_override"] = true
    meta.aliasOf?.let { out["alias_of"] = it }
    if (meta.notOffered) out["not_offered"] = true
    return out
}

fun wireOf(f: FunctionExplanation): Map<String, Any?> =
    linkedMapOf("source" to f.source.wire, "fetchedAt" to f.fetchedAt, "ageMs" to f.ageMs, "stale" to f.stale, "error" to f.error)

fun wireOf(e: Explanation): Map<*, *> {
    val out = linkedMapOf(
        "key" to e.key,
        "state" to e.state,
        "type" to e.type,
        "default" to e.default,
        "stored" to e.stored,
        "stored_valid" to e.storedValid,
        "value" to e.value,
        "source" to e.source,
    )
    e.aliasOf?.let { out["alias_of"] = it }
    e.functions?.let { f ->
        val functions = linkedMapOf<String, Any?>()
        f.options?.let { functions["options"] = wireOf(it) }
        f.default?.let { functions["default"] = wireOf(it) }
        out["functions"] = functions
    }
    return Json.parse(Json.write(out)) as Map<*, *>
}

fun wireOf(d: Definitions): Map<*, *> = Json.parse(
    Json.write(
        linkedMapOf(
            "definition_version" to d.definitionVersion,
            "segments" to d.segments.map { s -> linkedMapOf("key" to s.key, "scope" to s.scope, "preferences" to s.preferences.map { wire(it) }) },
        ),
    ),
) as Map<*, *>
