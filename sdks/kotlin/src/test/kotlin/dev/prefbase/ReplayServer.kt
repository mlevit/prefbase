package dev.prefbase

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetSocketAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * The golden contract files (`server/test/fixtures/contract/NN-name.json`, format in the server's docs):
 * `{ name, steps: [{ request: { method, path, headers, body? }, response: { status, headers?, body? }, capture? }] }`.
 */
class GoldenStep(val request: Map<*, *>, val response: Map<*, *>, val capture: Map<*, *>?) {
    val method: String get() = request["method"] as String
    val path: String get() = request["path"] as String

    @Suppress("UNCHECKED_CAST")
    val headers: Map<String, String> get() = request["headers"] as Map<String, String>
    val status: Int get() = (response["status"] as Long).toInt()

    @Suppress("UNCHECKED_CAST")
    val responseHeaders: Map<String, String?> get() = (response["headers"] as Map<String, String?>?) ?: emptyMap()
}

class GoldenFile(val name: String, val steps: List<GoldenStep>) {
    companion object {
        fun load(file: File): GoldenFile {
            val tree = Json.parse(file.readText(Charsets.UTF_8)) as Map<*, *>
            val steps = (tree["steps"] as List<*>).map { s ->
                val step = s as Map<*, *>
                GoldenStep(step["request"] as Map<*, *>, step["response"] as Map<*, *>, step["capture"] as Map<*, *>?)
            }
            return GoldenFile(tree["name"] as String, steps)
        }
    }
}

/** The tokens a file names with `{{TOKEN}}` and the rest. The values are made up: the replay server accepts any. */
val REPLAY_TOKENS = mapOf(
    "TOKEN" to "pbp_replay_rw_token",
    "RO_TOKEN" to "pbp_replay_ro_token",
    "OTHER_TOKEN" to "pbp_replay_other_token",
    "REVOKED_TOKEN" to "pbp_replay_revoked_token",
    "ADMIN_TOKEN" to "pba_replay_admin_token",
)

/** Replaces each `{{name}}` with its value. It throws for a name it does not know, so a typo in a file fails the test. */
fun fill(text: String, vars: Map<String, String>): String = Regex("\\{\\{(\\w+)\\}\\}").replace(text) { m ->
    vars[m.groupValues[1]] ?: throw IllegalStateException("the golden file uses {{${m.groupValues[1]}}}, which no earlier step captured")
}

/** A header of a request or response record, by name without regard to case. */
fun <T> headerOf(headers: Map<String, T>, name: String): T? = headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

/**
 * A replay server for one golden file: each request that arrives must match the next step, and the answer is the
 * recorded response. A request that differs goes to `problems`, and the server still sends the recorded answer, so
 * the replay goes on and the test reports every difference at the end. It ignores `before`, which only the server's
 * own test acts on.
 */
class ReplayServer(private val file: GoldenFile) : AutoCloseable {
    val vars: MutableMap<String, String> = ConcurrentHashMap(REPLAY_TOKENS)
    val problems: MutableList<String> = CopyOnWriteArrayList()
    private val index = AtomicInteger()
    private val executor = Executors.newSingleThreadExecutor()
    private val server: HttpServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).also {
        it.executor = executor
        it.createContext("/") { exchange -> handle(exchange) }
        it.start()
    }
    val url: String = "http://127.0.0.1:${server.address.port}"

    /** How many requests arrived. */
    val served: Int get() = index.get()

    override fun close() {
        server.stop(0)
        executor.shutdownNow()
    }

    private fun handle(exchange: HttpExchange) {
        val body = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
        val at = index.getAndIncrement()
        val label = "${file.name} step ${at + 1}"
        val step = file.steps.getOrNull(at)
        if (step == null) {
            problems.add("$label: the file has no such step, but ${exchange.requestMethod} ${exchange.requestURI.rawPath} arrived")
            exchange.sendResponseHeaders(599, -1)
            exchange.close()
            return
        }
        try {
            compare(step, exchange, body, label)
        } catch (e: Exception) {
            problems.add("$label: $e")
        }
        for ((name, spec) in step.capture ?: emptyMap<String, String>()) {
            val value = capture(step, spec as String)
            if (value == null) problems.add("$label: nothing to capture for $name from $spec") else vars[name as String] = value
        }
        // A null header value means "the answer must not have it", so it is not sent.
        for ((name, value) in step.responseHeaders) if (value != null) exchange.responseHeaders.add(name, value)
        val answer = step.response["body"]
        if (!step.response.containsKey("body")) {
            exchange.sendResponseHeaders(step.status, -1)
        } else {
            val bytes = Json.write(answer).toByteArray(Charsets.UTF_8)
            exchange.responseHeaders.add("Content-Type", "application/json")
            exchange.sendResponseHeaders(step.status, bytes.size.toLong())
            exchange.responseBody.write(bytes)
        }
        exchange.close()
    }

    private fun compare(step: GoldenStep, exchange: HttpExchange, body: String, label: String) {
        val wantPath = fill(step.path, vars)
        val target = exchange.requestURI.rawPath + (exchange.requestURI.rawQuery?.let { "?$it" } ?: "")
        if (exchange.requestMethod != step.method) problems.add("$label: method ${exchange.requestMethod}, the file says ${step.method}")
        if (target != wantPath) problems.add("$label: path $target, the file says $wantPath")
        // Only the headers a file lists are compared.
        for ((name, value) in step.headers) {
            val want = fill(value, vars)
            val got = exchange.requestHeaders.getFirst(name)
            if (got != want) problems.add("$label: header $name is $got, the file says $want")
        }
        if (!step.request.containsKey("body")) {
            if (body.isNotEmpty()) problems.add("$label: the request has a body, the file says it has none")
        } else if (body.isEmpty() || Json.parse(body) != step.request["body"]) {
            problems.add("$label: body $body, the file says ${Json.write(step.request["body"])}")
        }
    }

    /** `headers.<name>` or `body.<dotted.path>` of the recorded response. */
    private fun capture(step: GoldenStep, spec: String): String? {
        if (spec.startsWith("headers.")) return headerOf(step.responseHeaders, spec.removePrefix("headers."))
        if (!spec.startsWith("body.")) return null
        var value: Any? = step.response["body"]
        for (part in spec.removePrefix("body.").split(".")) value = (value as? Map<*, *>)?.get(part) ?: return null
        return when (value) {
            is String, is Long, is Double, is Boolean -> value.toString()
            else -> null
        }
    }
}
