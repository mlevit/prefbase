package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.io.PrintWriter
import java.io.StringWriter

/** Everything a caller or a log could show about an object: its text and, for an exception, its printed stack trace. */
private fun everything(items: List<Any?>): String = items.joinToString("\n") { item ->
    if (item is Throwable) StringWriter().also { item.printStackTrace(PrintWriter(it)) }.toString() else item.toString()
}

private fun caught(block: () -> Any?): Any? = try {
    block()
} catch (e: Exception) {
    e
}

class SecrecyTest : SdkTest() {
    @Test
    fun isSentInTheAuthorizationHeaderAndNowhereElse() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        segment.get()
        segment.set(mapOf("fontSize" to 20))
        segment.explain("fontSize")
        client(server).definitions()
        assertTrue(server.requests.size > 3)
        for (request in server.requests) {
            assertEquals("Bearer ${server.token}", request.headers["authorization"])
            assertFalse(request.path.contains(server.token))
            assertFalse(request.body.contains(server.token))
            for ((name, value) in request.headers) if (name != "authorization") assertFalse(name, value.contains(server.token))
        }
    }

    @Test
    fun isInNoExceptionAndNoLogLineWhateverFails() {
        val server = server()
        val lines = Lines()
        val token = server.token
        val definition = server.shipped()
        val seen = mutableListOf<Any?>()

        // A server that repeats the token in its error body.
        val echo = client(server, definition = definition, logger = lines, token = "pbp_wrong")
        server.script(
            Behavior.Status(401, mapOf("error" to "bad token pbp_wrong", "code" to "unauthorized pbp_wrong", "hint" to "pbp_wrong is not valid")),
            Behavior.Status(403, mapOf("error" to "bad token pbp_wrong", "code" to "forbidden pbp_wrong", "hint" to "pbp_wrong", "key" to "pbp_wrong")),
        )
        seen.add(caught { echo.user("u1").segment("settings").get() })
        seen.add(caught { echo.user("u2").segment("settings").set(mapOf("fontSize" to 20)) })
        assertFalse(everything(seen), everything(seen).contains("pbp_wrong"))
        assertFalse(lines.lines.joinToString("\n").contains("pbp_wrong"))

        // A transport that puts the whole header into its exception, and into the exception's cause.
        val leaky = PrefbaseTransport { request ->
            val header = request.headers.toString()
            throw IOException("send failed: $header", IllegalStateException("socket closed, sent $header"))
        }
        val leaking = client(server, definition = definition, logger = lines, transport = leaky, ttlMillis = 0)
        seen.add(caught { leaking.user("u1").segment("settings").get() })
        seen.add(caught { leaking.user("u1").segment("settings").set(mapOf("fontSize" to 20)) })
        seen.add(caught { leaking.definitions() })
        seen.add(caught { leaking.user("u1").segment("settings").explain("theme") })
        seen.add(caught { client(server, logger = lines, transport = leaky).user("u9").segment("settings").get() })
        val runtime = PrefbaseTransport { request -> throw IllegalStateException("broken: ${request.headers}") }
        seen.add(caught { client(server, logger = lines, transport = runtime).user("u8").segment("settings").get() })

        // Down, timing out, 5xx, 4xx, and a body that is not a segment.
        val real = client(server, logger = lines, timeoutMillis = 80, ttlMillis = 0)
        server.script(Behavior.Hang, Behavior.Hang)
        seen.add(caught { real.user("u3").segment("settings").get() })
        server.always(Behavior.Status(503, mapOf("error" to "unavailable", "code" to "unavailable")))
        seen.add(caught { real.user("u3").segment("settings").set(mapOf("fontSize" to 20)) })
        server.always(Behavior.Status(200, mapOf("nonsense" to true)))
        seen.add(caught { real.user("u3").segment("settings").get() })
        server.always(Behavior.Status(422, mapOf("error" to "no", "code" to "invalid_type", "hint" to "x")))
        seen.add(caught { real.user("u3").segment("settings").set(mapOf("fontSize" to 2.5)) })
        server.always(null)
        server.stop()
        seen.add(caught { real.user("u3").segment("settings").set(mapOf("fontSize" to 20)) })
        seen.add(caught { real.user("u4").segment("settings").get() })

        assertTrue(lines.lines.size > 2)
        assertFalse(everything(seen), everything(seen).contains(token))
        assertFalse(lines.lines.joinToString("\n"), lines.lines.joinToString("\n").contains(token))
        // The scrubbed text is what stays.
        assertTrue(everything(seen).contains("[token]"))
    }

    @Test
    fun isNotInTheTextOfTheClientItsHandlesItsRequestsOrWhatTheyReturn() {
        val server = server()
        val sent = mutableListOf<PrefbaseRequest>()
        val recording = PrefbaseTransport { sent.add(it); UrlConnectionTransport().send(it) }
        val c = client(server, cacheDir = dir(), transport = recording)
        val segment = c.user("u1").segment("settings")
        val state = segment.set(mapOf("fontSize" to 20))
        assertFalse(everything(listOf(c, c.user("u1"), segment, state, sent)).contains(server.token))
        assertFalse(everything(listOf(c.user("secret-user"))).contains("secret-user"))
    }
}
