package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A real 422 body of the server (golden file 06, step 3). */
private val INVALID_TYPE = mapOf(
    "error" to "fontSize: expected int, from 8 to 40",
    "code" to "invalid_type",
    "key" to "fontSize",
    "expected" to "int, from 8 to 40",
    "hint" to "send a value that fits the preference's type and constraints",
)

class WriteTest : SdkTest() {
    @Test
    fun returnsTheNewStateAndUpdatesTheCacheAtOnce() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        val written = segment.set(mapOf("theme" to "dark", "fontSize" to 18))
        assertEquals("dark", written.string("theme"))
        assertEquals(18L, written.long("fontSize"))
        assertEquals(Source.USER, written.sources["theme"])
        assertEquals(Source.DEFAULT, written.sources["notifications"])
        assertEquals(1L, written.revision)
        assertFalse(written.stale)

        val request = server.requests[0]
        assertEquals("PATCH", request.method)
        assertEquals("application/json", request.headers["content-type"])
        assertEquals(mapOf("set" to mapOf("theme" to "dark", "fontSize" to 18L)), Json.parse(request.body))

        assertEquals("dark", segment.get().string("theme"))
        assertEquals(1, server.requests.size)
    }

    @Test
    fun storesTheEtagOfTheWriteSoTheNextConditionalReadCanBeA304() {
        val clock = TestClock()
        val server = server()
        val segment = client(server, ttlMillis = 1000, clock = clock).user("u1").segment("settings")
        segment.set(mapOf("fontSize" to 18))
        clock.advance(1001)
        assertEquals(18L, segment.get().long("fontSize"))
        assertEquals(server.requests[0].etag, server.requests[1].headers["if-none-match"])
        assertEquals(304, server.requests[1].status)
    }

    @Test
    fun unsetAndResetPutTheDefaultBack() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        segment.set(mapOf("theme" to "dark", "fontSize" to 18, "notifications" to false))
        val one = segment.reset("theme")
        assertEquals("light", one.string("theme"))
        assertEquals(Source.DEFAULT, one.sources["theme"])
        assertEquals(18L, one.long("fontSize"))
        val two = segment.unset("fontSize", "notifications")
        assertEquals(14L, two.long("fontSize"))
        assertEquals(true, two.boolean("notifications"))
        assertEquals(mapOf("unset" to listOf("theme")), Json.parse(server.requests[1].body))
        assertEquals(mapOf("unset" to listOf("fontSize", "notifications")), Json.parse(server.requests[2].body))
    }

    @Test
    fun writesAProjectScopeSegmentWithoutAUser() {
        val server = server()
        val state = client(server).segment("global").set(mapOf("siteName" to "Home"))
        assertEquals("Home", state.string("siteName"))
        assertEquals(Source.PROJECT, state.sources["siteName"])
        assertEquals("/api/v1/projects/demo/segments/global", server.requests[0].path)
    }

    @Test
    fun throwsPrefbaseExceptionWithStatusCodeKeyExpectedAndHint() {
        val server = server()
        server.script(Behavior.Status(422, INVALID_TYPE))
        val e = assertThrows<PrefbaseException> { client(server).user("u1").segment("settings").set(mapOf("fontSize" to 2.5)) }
        assertEquals(listOf(422, "invalid_type", "fontSize", "int, from 8 to 40"), listOf(e.status, e.code, e.key, e.expected))
        assertTrue(e.hint.contains("send"))
        assertTrue(e.message!!.contains("fontSize"))
        assertEquals(mapOf("set" to mapOf("fontSize" to 2.5)), Json.parse(server.requests[0].body))
    }

    @Test
    fun leavesTheCacheAsItWasAfterARefusal() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        segment.set(mapOf("fontSize" to 20))
        server.script(Behavior.Status(422, INVALID_TYPE))
        assertThrows<PrefbaseException> { segment.set(mapOf("fontSize" to 2.5)) }
        val state = segment.get()
        assertEquals(20L, state.long("fontSize"))
        assertEquals(1L, state.revision)
    }

    @Test
    fun throwsPrefbaseException401ForAWrongTokenAnd403ForAReadOnlyToken() {
        val server = server(readOnly = true)
        val wrong = assertThrows<PrefbaseException> { client(server, token = "pbp_wrong").user("u1").segment("settings").set(mapOf("fontSize" to 20)) }
        // The JDK's HttpURLConnection drops the body of a 401 to a write, because the write has a fixed length (no
        // resend). So on the JVM the code comes from the status. Android's connection keeps the body (not checked here).
        assertEquals(401, wrong.status)
        assertTrue(wrong.code, wrong.code == "unauthorized" || wrong.code == "http_401")
        assertEquals(401 to "unauthorized", client(server, token = "pbp_wrong").let { c ->
            assertThrows<PrefbaseException> { c.user("u1").segment("settings").explain("theme") }.let { it.status to it.code }
        })
        val ro = assertThrows<PrefbaseException> { client(server).user("u1").segment("settings").set(mapOf("fontSize" to 20)) }
        assertEquals(403 to "token_read_only", ro.status to ro.code)
    }

    @Test
    fun throwsPrefbaseExceptionForAStatusWithoutTheErrorBody() {
        val server = server()
        server.script(Behavior.Status(418))
        val e = assertThrows<PrefbaseException> { client(server).user("u1").segment("settings").set(mapOf("fontSize" to 20)) }
        assertEquals(listOf(418, "http_418", ""), listOf(e.status, e.code, e.hint))
    }

    @Test
    fun sendsIfMatchWithTheRevisionAndThrows412WhenTheSegmentMovedOn() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        assertEquals(1L, segment.set(mapOf("fontSize" to 20)).revision)
        assertEquals(2L, segment.set(mapOf("fontSize" to 21), ifRevision = 1).revision)
        assertEquals("\"1\"", server.requests.last().headers["if-match"])
        client(server).user("u1").segment("settings").set(mapOf("fontSize" to 30))
        val e = assertThrows<PrefbaseException> { segment.set(mapOf("fontSize" to 22), ifRevision = 2) }
        assertEquals(412 to "revision_mismatch", e.status to e.code)
    }

    @Test
    fun readsTheSegmentAgainAfterA412EvenInsideTheTtl() {
        val server = server()
        val segment = client(server, ttlMillis = 60_000).user("u1").segment("settings")
        segment.set(mapOf("fontSize" to 20))
        // An equal write from elsewhere moves the revision and leaves the values. The ETag covers the revision.
        client(server).user("u1").segment("settings").set(mapOf("fontSize" to 20))
        assertThrows<PrefbaseException> { segment.set(mapOf("fontSize" to 21), ifRevision = 1) }

        val state = segment.get()
        val read = server.requests.last()
        assertEquals("GET", read.method)
        assertEquals(server.requests[0].etag, read.headers["if-none-match"])
        assertEquals(200, read.status)
        assertEquals(2L, state.revision)
        val retry = segment.set(mapOf("fontSize" to 21), ifRevision = state.revision)
        assertEquals(21L to 3L, retry.long("fontSize") to retry.revision)
    }

    @Test
    fun setsAndUnsetsInOneRequestWithUpdate() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        segment.set(mapOf("theme" to "dark", "fontSize" to 20))
        val state = segment.update(set = mapOf("theme" to "light"), unset = listOf("fontSize"), ifRevision = 1)
        assertEquals("light" to 14L, state.string("theme") to state.long("fontSize"))
        assertEquals(2L, state.revision)
        assertEquals(mapOf("set" to mapOf("theme" to "light"), "unset" to listOf("fontSize")), Json.parse(server.requests.last().body))
        assertEquals("\"1\"", server.requests.last().headers["if-match"])
        val e = assertThrows<PrefbaseException> { segment.update(set = mapOf("theme" to "dark"), unset = listOf("theme")) }
        assertEquals(400 to "invalid_request", e.status to e.code)
    }

    @Test
    fun refusesAValueThatIsNotJsonBeforeAnyRequest() {
        val server = server()
        assertThrows<IllegalArgumentException> { client(server).user("u1").segment("settings").set(mapOf("theme" to Any())) }
        assertThrows<IllegalArgumentException> { client(server).user("u1").segment("settings").set(mapOf("ratio" to Double.NaN)) }
        assertEquals(0, server.requests.size)
    }
}

class UndeliveredWriteTest : SdkTest() {
    @Test
    fun throwsUnavailableWhenTheServerIsDownAndQueuesNothing() {
        val server = server()
        val cacheDir = dir()
        val segment = client(server, cacheDir = cacheDir).user("u1").segment("settings")
        segment.get()
        server.stop()
        val e = assertThrows<PrefbaseUnavailableException> { segment.set(mapOf("fontSize" to 22)) }
        assertTrue(e.reason.isNotEmpty())
        assertNull(e.status)

        // Nothing was kept: the cache and the copy on disk show the old value, and the server never gets the write later.
        assertEquals(14L, segment.get().long("fontSize"))
        server.restart()
        Thread.sleep(300)
        assertEquals(0, server.requests.count { it.method == "PATCH" })
        assertEquals(14L, client(server).user("u1").segment("settings").get().long("fontSize"))
    }

    @Test
    fun isNotRetriedOnANetworkErrorNotEvenByTheConnection() {
        val server = server()
        server.always(Behavior.Drop)
        assertThrows<PrefbaseUnavailableException> { client(server).user("u1").segment("settings").set(mapOf("fontSize" to 22)) }
        assertEquals(1, server.requests.size)
    }

    @Test
    fun throwsUnavailableAfterTheTimeoutOnce() {
        val server = server()
        server.always(Behavior.Hang)
        val e = assertThrows<PrefbaseUnavailableException> { client(server, timeoutMillis = 100).user("u1").segment("settings").set(mapOf("fontSize" to 22)) }
        assertTrue(e.reason, e.reason.contains("timed out after 100 ms"))
        assertEquals(1, server.requests.size)
    }

    @Test
    fun throwsUnavailableWithTheStatusForA5xxOnce() {
        for (status in listOf(500, 502, 503)) {
            val server = server()
            server.always(Behavior.Status(status, mapOf("error" to "internal error", "code" to "internal")))
            val e = assertThrows<PrefbaseUnavailableException> { client(server).user("u1").segment("settings").set(mapOf("fontSize" to 22)) }
            assertEquals(status, e.status)
            assertEquals(1, server.requests.size)
        }
    }

    @Test
    fun throwsUnavailableForA200WhoseBodyIsNotASegment() {
        val server = server()
        server.always(Behavior.Status(200, mapOf("ok" to true)))
        assertThrows<PrefbaseUnavailableException> { client(server).user("u1").segment("settings").set(mapOf("fontSize" to 22)) }
    }

    @Test
    fun makesDefinitionsAndExplainThrowTooAsTheyAreNotReadsThatFallBack() {
        val server = server()
        server.stop()
        val c = client(server)
        assertThrows<PrefbaseUnavailableException> { c.definitions() }
        assertThrows<PrefbaseUnavailableException> { c.user("u1").segment("settings").explain("theme") }
    }
}

class JvmTransportTest : SdkTest() {
    @Test
    fun saysWhyAWriteOverHttpsCannotGoThroughTheJdksConnection() {
        // The JDK's HTTPS connection keeps the method where reflection cannot reach it. Nothing is sent.
        val c = Prefbase("https://127.0.0.1:1", "pbp_x", "demo", logger = PrefbaseLogger { })
        val e = assertThrows<PrefbaseUnavailableException> { c.segment("global").set(mapOf("siteName" to "x")) }
        assertTrue(e.reason, e.reason.contains("cannot send PATCH"))
    }

    /** The transport of the README, "On the JVM", word for word. */
    @Test
    fun writesThroughTheJavaNetHttpTransportOfTheReadme() {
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
        val server = server()
        val segment = client(server, transport = transport, ttlMillis = 0).user("u1").segment("settings")
        assertEquals(18L, segment.set(mapOf("fontSize" to 18)).long("fontSize"))
        assertEquals(18L, segment.get().long("fontSize"))
        assertEquals(listOf("PATCH" to 200, "GET" to 304), server.requests.map { it.method to it.status })
    }
}

class DefinitionsAndExplainTest : SdkTest() {
    @Test
    fun returnsThePublishedDefinitions() {
        val server = server()
        val defs = client(server).definitions()
        assertEquals(1L, defs.definitionVersion)
        val settings = defs.segments.first { it.key == "settings" }
        assertEquals("user", settings.scope)
        val theme = settings.preferences.first { it.key == "theme" }
        assertEquals(listOf("string", "public", "light"), listOf(theme.type, theme.state, theme.default))
        assertEquals(listOf("light", "dark"), theme.constraints?.enum)
        assertEquals(PERSON, settings.preferences.first { it.key == "children" }.element)
        assertEquals("/api/v1/projects/demo/definitions", server.requests[0].path)
    }

    @Test
    fun explainsWhyAUserSeesAValue() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        segment.set(mapOf("fontSize" to 18))
        val explained = segment.explain("fontSize")
        assertEquals(Explanation("fontSize", "public", "int", 14L, 18L, true, 18L, "user", null), explained)
        assertEquals("/api/v1/projects/demo/users/u1/segments/settings/explain/fontSize", server.requests[1].path)
        val project = client(server).segment("global").explain("siteName")
        assertEquals(listOf("default", null, null), listOf(project.source, project.stored, project.storedValid))
    }

    @Test
    fun throwsTheServersErrorForExplainOfAKeyThatDoesNotExist() {
        val server = server()
        val e = assertThrows<PrefbaseException> { client(server).user("u1").segment("settings").explain("nope") }
        assertEquals(listOf(404, "preference_not_found", "nope"), listOf(e.status, e.code, e.key))
    }
}
