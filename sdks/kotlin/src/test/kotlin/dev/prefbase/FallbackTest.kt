package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread

class FallbackTest : SdkTest() {
    @Test
    fun answersFromMemoryMarkedStaleWhenTheServerIsStoppedAndTheEntryHasExpired() {
        val clock = TestClock()
        val server = server()
        val lines = Lines()
        val segment = client(server, ttlMillis = 1000, logger = lines, clock = clock).user("u1").segment("settings")
        segment.set(mapOf("fontSize" to 22))
        server.stop()
        clock.advance(1001)

        val state = segment.get()
        assertEquals(22L, state.long("fontSize"))
        assertEquals(Source.USER, state.sources["fontSize"])
        assertTrue(state.stale)
        // One warning for the outage, not one per read.
        segment.get()
        segment.get()
        assertEquals(1, lines.lines.count { it.contains("cannot read segment") })
    }

    @Test
    fun isFreshAgainWhenTheServerComesBackAndWarnsAgainOnTheNextOutage() {
        val clock = TestClock()
        val server = server()
        val lines = Lines()
        val segment = client(server, ttlMillis = 1000, logger = lines, clock = clock).user("u1").segment("settings")
        segment.get()
        server.stop()
        clock.advance(1001)
        assertTrue(segment.get().stale)
        server.restart()
        assertFalse(segment.get().stale)
        server.stop()
        clock.advance(1001)
        assertTrue(segment.get().stale)
        assertEquals(2, lines.lines.count { it.contains("cannot read segment") })
    }

    @Test
    fun keepsTheEntrysEtagAcrossAFailureSoTheFirstAnswerAfterItCanBeA304() {
        val clock = TestClock()
        val server = server()
        val segment = client(server, ttlMillis = 1000, clock = clock).user("u1").segment("settings")
        segment.get()
        val etag = server.requests[0].etag
        server.always(Behavior.Status(503))
        clock.advance(1001)
        assertTrue(segment.get().stale)
        server.always(null)
        clock.advance(1001)
        assertFalse(segment.get().stale)
        assertEquals(etag, server.requests.last().headers["if-none-match"])
        assertEquals(304, server.requests.last().status)
    }

    @Test
    fun answersFromTheCopyOnDiskMarkedStaleAfterARestartWithTheServerStopped() {
        val server = server()
        val cacheDir = dir()
        client(server, cacheDir = cacheDir).user("u1").segment("settings").set(mapOf("theme" to "dark"))
        server.stop()
        // A new client: nothing in memory, as after a restart.
        val state = client(server, cacheDir = cacheDir).user("u1").segment("settings").get()
        assertEquals("dark", state.string("theme"))
        assertEquals(Source.USER, state.sources["theme"])
        assertEquals(1L, state.revision)
        assertTrue(state.stale)
    }

    @Test
    fun prefersTheCopyInMemoryToTheCopyOnDisk() {
        val clock = TestClock()
        val server = server()
        val cacheDir = dir()
        val segment = client(server, cacheDir = cacheDir, ttlMillis = 1000, clock = clock).user("u1").segment("settings")
        segment.set(mapOf("theme" to "dark"))
        // Another client wrote to disk later. This client's memory is still its own.
        client(server, cacheDir = cacheDir).user("u1").segment("settings").set(mapOf("theme" to "light", "fontSize" to 30))
        server.stop()
        clock.advance(1001)
        val state = segment.get()
        assertEquals("dark", state.string("theme"))
        assertTrue(state.stale)
    }

    @Test
    fun answersWithTheDefaultsOfPrefbaseJsonOnAColdStartWithNoCopy() {
        val server = server()
        val definition = server.shipped()
        server.stop()
        val state = client(server, definition = definition).user("u1").segment("settings").get()
        assertEquals(
            mapOf(
                "theme" to "light",
                "fontSize" to 14L,
                "notifications" to true,
                "timezone" to null,
                "ratio" to 1.5,
                "tags" to emptyList<Any?>(),
                "children" to emptyList<Any?>(),
                "limits" to emptyMap<String, Any?>(),
            ),
            state.values,
        )
        assertTrue(state.sources.values.all { it == Source.DEFAULT })
        assertEquals(0L, state.revision)
        assertTrue(state.stale)
    }

    @Test
    fun fallsBackInOrderMemoryThenDiskThenPrefbaseJsonThenUnavailable() {
        val server = server()
        val cacheDir = dir()
        val definition = server.shipped()
        client(server, cacheDir = cacheDir).user("u1").segment("settings").set(mapOf("fontSize" to 30))
        server.stop()
        assertEquals(30L, client(server, cacheDir = cacheDir, definition = definition).user("u1").segment("settings").get().long("fontSize"))
        assertEquals(14L, client(server, cacheDir = cacheDir, definition = definition).user("u2").segment("settings").get().long("fontSize"))
        assertThrows<PrefbaseUnavailableException> { client(server, cacheDir = cacheDir).user("u2").segment("settings").get() }
    }

    @Test
    fun throwsUnavailableForASegmentThatPrefbaseJsonDoesNotList() {
        val server = server()
        val definition = server.shipped()
        server.stop()
        assertThrows<PrefbaseUnavailableException> { client(server, definition = definition).segment("unlisted").get() }
    }

    @Test
    fun fallsBackOnAStatusTheServerShouldNotSendWithTheCodeInTheWarningAndNoRetry() {
        val server = server()
        val lines = Lines()
        server.always(Behavior.Status(401, mapOf("error" to "missing or invalid token", "code" to "unauthorized", "hint" to "x")))
        val state = client(server, definition = server.shipped(), logger = lines).user("u1").segment("settings").get()
        assertTrue(state.stale)
        assertEquals(1, lines.lines.size)
        assertTrue(lines.lines[0], lines.lines[0].contains("401 unauthorized"))
        // A 401 is not retried: the token will not get better in 100 ms.
        assertEquals(1, server.requests.size)
    }

    @Test
    fun fallsBackOnA200WhoseBodyIsNotASegment() {
        val server = server()
        server.always(Behavior.Status(200, mapOf("hello" to "world")))
        assertThrows<PrefbaseUnavailableException> { client(server).user("u1").segment("settings").get() }
    }

    @Test
    fun saysWhyWhenNothingIsLeftToFallBackOn() {
        val server = server()
        server.always(Behavior.Status(404, mapOf("error" to "no such segment", "code" to "segment_not_found", "hint" to "x")))
        val e = assertThrows<PrefbaseUnavailableException> { client(server).user("u1").segment("settings").get() }
        assertTrue(e.reason, e.reason.contains("404 segment_not_found"))
    }

    @Test
    fun survivesALoggerThatThrows() {
        val server = server()
        server.always(Behavior.Status(503))
        val throwing = PrefbaseLogger { throw IllegalStateException("logger broke") }
        assertTrue(client(server, definition = server.shipped(), logger = throwing).user("u1").segment("settings").get().stale)
    }
}

class RetryTest : SdkTest() {
    @Test
    fun retriesAGetOnceOn502503And504() {
        for (status in listOf(502, 503, 504)) {
            val server = server()
            server.script(Behavior.Status(status))
            assertFalse(client(server).user("u1").segment("settings").get().stale)
            assertEquals(listOf(status, 200), server.requests.map { it.status })
        }
    }

    @Test
    fun retriesAGetOnADroppedConnection() {
        val server = server()
        server.script(Behavior.Drop)
        assertFalse(client(server).user("u1").segment("settings").get().stale)
        assertEquals(2, server.requests.size)
    }

    @Test
    fun retriesOnlyOnce() {
        val server = server()
        server.always(Behavior.Status(503))
        assertTrue(client(server, definition = server.shipped()).user("u1").segment("settings").get().stale)
        assertEquals(2, server.requests.size)
    }

    @Test
    fun doesNotRetryA500() {
        val server = server()
        server.always(Behavior.Status(500, mapOf("error" to "internal error", "code" to "internal")))
        assertTrue(client(server, definition = server.shipped()).user("u1").segment("settings").get().stale)
        assertEquals(1, server.requests.size)
    }

    @Test
    fun givesUpOnAServerThatDoesNotAnswerAfterTheTimeoutAndFallsBack() {
        val server = server()
        server.always(Behavior.Hang)
        val started = System.currentTimeMillis()
        val state = client(server, definition = server.shipped(), timeoutMillis = 100).user("u1").segment("settings").get()
        assertTrue(state.stale)
        assertEquals(14L, state.long("fontSize"))
        // Two attempts of 100 ms and the short wait between them.
        assertTrue(System.currentTimeMillis() - started < 1500)
        assertEquals(2, server.requests.size)
    }

    @Test
    fun namesTheTimeoutWhenThereIsNothingToFallBackOn() {
        val server = server()
        server.always(Behavior.Hang)
        val e = assertThrows<PrefbaseUnavailableException> { client(server, timeoutMillis = 80).user("u1").segment("settings").get() }
        assertTrue(e.reason, e.reason.contains("timed out after 80 ms"))
    }

    @Test
    fun timesOutAServerThatStallsWhileItSendsTheBody() {
        // A server that sends the headers and half a body, then nothing.
        val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val worker = thread(isDaemon = true) {
            try {
                while (true) {
                    val s = socket.accept()
                    s.getInputStream().read(ByteArray(4096))
                    s.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"values\":".toByteArray())
                    s.getOutputStream().flush()
                }
            } catch (e: Exception) {
                // closed
            }
        }
        try {
            val c = Prefbase("http://127.0.0.1:${socket.localPort}", "pbp_x", "demo", timeoutMillis = 100, logger = PrefbaseLogger { })
            val started = System.currentTimeMillis()
            assertThrows<PrefbaseUnavailableException> { c.user("u1").segment("settings").get() }
            assertTrue(System.currentTimeMillis() - started < 2000)
        } finally {
            socket.close()
            worker.join(1000)
        }
    }

    @Test
    fun answersAReadWhenTheConnectionIsRefused() {
        val server = server()
        server.stop()
        val e = assertThrows<PrefbaseUnavailableException> { client(server).user("u1").segment("settings").get() }
        assertTrue(e.reason, e.reason.contains("ConnectException"))
    }
}
