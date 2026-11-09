package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ReadTest : SdkTest() {
    @Test
    fun getReturnsValuesSourcesMetaAndRevisionFromTheContractPath() {
        val server = server()
        val state = client(server).user("u1").segment("settings").get()
        assertEquals("light", state.string("theme"))
        assertEquals(14L, state.long("fontSize"))
        assertEquals(14, state.int("fontSize"))
        assertEquals(emptyList<Any?>(), state.list("tags"))
        assertEquals(Source.DEFAULT, state.sources["theme"])
        assertEquals(emptyMap<String, PreferenceMeta>(), state.meta)
        assertEquals(0L, state.revision)
        assertFalse(state.stale)

        assertEquals(1, server.requests.size)
        val request = server.requests[0]
        assertEquals("GET", request.method)
        assertEquals("/api/v1/projects/demo/users/u1/segments/settings", request.path)
        assertEquals("Bearer ${server.token}", request.headers["authorization"])
        assertEquals("application/json", request.headers["accept"])
    }

    @Test
    fun readsAProjectScopeSegmentFromItsOwnPath() {
        val server = server()
        assertEquals("Prefbase", client(server).segment("global").get().string("siteName"))
        assertEquals("/api/v1/projects/demo/segments/global", server.requests[0].path)
    }

    @Test
    fun encodesTheProjectTheUserAndTheSegmentAsEncodeUriComponentDoes() {
        val server = server(project = "demo.app-1")
        val user = "a/b ../c?d#eé"
        assertFalse(client(server).user(user).segment("settings").get().stale)
        assertEquals("/api/v1/projects/demo.app-1/users/a%2Fb%20..%2Fc%3Fd%23e%C3%A9/segments/settings", server.requests[0].path)
    }

    @Test
    fun keepsAPathPrefixInTheUrlAndIgnoresATrailingSlash() {
        val server = server()
        val seen = mutableListOf<String>()
        val transport = PrefbaseTransport { seen.add(it.url); UrlConnectionTransport().send(it) }
        client(server, url = "${server.url}/", transport = transport).segment("global").get()
        assertEquals("${server.url}/api/v1/projects/demo/segments/global", seen[0])
    }

    @Test
    fun returnsReadOnlyValues() {
        val server = server()
        val state = client(server).user("u1").segment("settings").get()
        assertThrows<UnsupportedOperationException> { (state.values as MutableMap<String, Any?>)["theme"] = "changed" }
        assertThrows<UnsupportedOperationException> { (state.list("tags") as MutableList<Any?>).add("x") }
    }

    @Test
    fun sharesOneRequestBetweenThreadsThatAskAtTheSameTime() {
        val server = server()
        server.script(Behavior.Delay(200))
        val segment = client(server).user("u1").segment("settings")
        val pool = Executors.newFixedThreadPool(8)
        val start = CountDownLatch(1)
        val results = (1..8).map { pool.submit<SegmentState> { start.await(); segment.get() } }
        start.countDown()
        val states = results.map { it.get(10, TimeUnit.SECONDS) }
        pool.shutdown()
        assertEquals(1, server.requests.size)
        assertTrue(states.all { it == states[0] && !it.stale })
    }

    @Test
    fun keepsParallelReadsOfManyUsersApartAndCorrect() {
        val server = server()
        val c = client(server)
        for (i in 0 until 20) server.setStored("settings", "u$i", "fontSize", 10L + i)
        val pool = Executors.newFixedThreadPool(10)
        val results = (0 until 200).map { n -> pool.submit<Pair<Int, Long?>> { val i = n % 20; i to c.user("u$i").segment("settings").get().long("fontSize") } }
        val answers = results.map { it.get(20, TimeUnit.SECONDS) }
        pool.shutdown()
        assertTrue(answers.all { (i, size) -> size == 10L + i })
        assertTrue("at most one request per user with a 30 s TTL, got ${server.requests.size}", server.requests.size <= 40)
    }
}

class CacheTest : SdkTest() {
    @Test
    fun answersFromMemoryInsideTheTtlAndAsksAgainAfterIt() {
        val clock = TestClock()
        val server = server()
        val segment = client(server, ttlMillis = 1000, clock = clock).user("u1").segment("settings")
        segment.get()
        clock.advance(999)
        segment.get()
        assertEquals(1, server.requests.size)
        clock.advance(2)
        segment.get()
        assertEquals(2, server.requests.size)
    }

    @Test
    fun sendsTheStoredEtagAfterTheTtlAndA304RenewsTheEntry() {
        val clock = TestClock()
        val server = server()
        val segment = client(server, ttlMillis = 1000, clock = clock).user("u1").segment("settings")
        segment.get()
        val etag = server.requests[0].etag
        assertTrue("$etag", Regex("^\"[A-Za-z0-9_-]{22}\"$").matches(etag ?: ""))

        clock.advance(1001)
        val renewed = segment.get()
        assertEquals(etag, server.requests[1].headers["if-none-match"])
        assertEquals(304, server.requests[1].status)
        assertEquals(14L, renewed.long("fontSize"))
        assertFalse(renewed.stale)

        // The 304 renewed the entry: the next read inside the TTL asks nobody.
        clock.advance(500)
        segment.get()
        assertEquals(2, server.requests.size)
        // And the entry expires a full TTL after the 304.
        clock.advance(501)
        segment.get()
        assertEquals(3, server.requests.size)
        assertEquals(etag, server.requests[2].headers["if-none-match"])
    }

    /** The cached conditional path: a plain GET would pass even with a stale-ETag bug. */
    @Test
    fun returnsTheNewValueWhenOnlyADefaultChangedNeverA304WithTheOldOne() {
        val clock = TestClock()
        val server = server()
        val segment = client(server, ttlMillis = 1000, clock = clock).user("u1").segment("settings")
        val before = segment.get()
        assertEquals(14L, before.long("fontSize"))
        val firstEtag = server.requests[0].etag

        // Nobody wrote anything for this user: the revision stays the same, but the default changes.
        server.setDefault("settings", "fontSize", 20L)
        clock.advance(1001)
        val after = segment.get()
        assertEquals(20L, after.long("fontSize"))
        assertEquals(Source.DEFAULT, after.sources["fontSize"])
        assertEquals(before.revision, after.revision)

        // The second request was conditional with the old ETag, and the server answered 200 with a new one.
        val second = server.requests[1]
        assertEquals(firstEtag, second.headers["if-none-match"])
        assertEquals(200, second.status)
        assertNotEquals(firstEtag, second.etag)

        // The new ETag is the one the SDK sends next.
        clock.advance(1001)
        segment.get()
        assertEquals(second.etag, server.requests[2].headers["if-none-match"])
        assertEquals(304, server.requests[2].status)
    }

    @Test
    fun sendsNoConditionalHeaderOnTheFirstReadNorWhenTheAnswerHadNoEtag() {
        val clock = TestClock()
        val server = server()
        val bare = PrefbaseTransport { r -> UrlConnectionTransport().send(r).let { PrefbaseResponse(it.status, null, it.body) } }
        val segment = client(server, ttlMillis = 1000, clock = clock, transport = bare).user("u1").segment("settings")
        segment.get()
        clock.advance(1001)
        segment.get()
        assertNull(server.requests[0].headers["if-none-match"])
        assertNull(server.requests[1].headers["if-none-match"])
    }

    @Test
    fun asksOnEveryReadWhenTtlIsZeroWithTheStoredEtag() {
        val server = server()
        val segment = client(server, ttlMillis = 0).user("u1").segment("settings")
        segment.get()
        segment.get()
        assertEquals(listOf(200, 304), server.requests.map { it.status })
    }

    @Test
    fun keepsSeparateEntriesPerUserAndPerSegment() {
        val server = server()
        val c = client(server)
        c.user("a").segment("settings").set(mapOf("fontSize" to 30))
        assertEquals(30L, c.user("a").segment("settings").get().long("fontSize"))
        assertEquals(14L, c.user("b").segment("settings").get().long("fontSize"))
    }

    @Test
    fun doesNotTrustAnEntryAsFreshWhenTheClockWentBack() {
        val clock = TestClock()
        val server = server()
        val segment = client(server, ttlMillis = 10_000, clock = clock).user("u1").segment("settings")
        segment.get()
        clock.advance(-5000)
        segment.get()
        assertEquals(2, server.requests.size)
    }

    @Test
    fun keepsAtMost1000SegmentsInMemoryTheNewestOnes() {
        val calls = AtomicInteger()
        val answer = PrefbaseTransport { calls.incrementAndGet(); PrefbaseResponse(200, "\"x\"", "{\"values\":{},\"sources\":{},\"meta\":{},\"revision\":0}") }
        val c = Prefbase("http://127.0.0.1:1", "pbp_x", "demo", logger = PrefbaseLogger { }, transport = answer)
        for (i in 0 until 1005) c.user("u$i").segment("s").get()
        assertEquals(1005, calls.get())
        c.user("u1004").segment("s").get()
        assertEquals(1005, calls.get())
        c.user("u0").segment("s").get()
        assertEquals(1006, calls.get())
    }

    @Test
    fun dropsEverythingInMemoryOnInvalidateSoTheNextReadIsAFullRequest() {
        val server = server()
        val c = client(server)
        val segment = c.user("u1").segment("settings")
        segment.get()
        c.invalidate()
        segment.get()
        assertEquals(2, server.requests.size)
        assertNull(server.requests[1].headers["if-none-match"])
    }

    @Test
    fun refreshAsksNowWhateverTheTtlSays() {
        val server = server()
        val segment = client(server, ttlMillis = 60_000).user("u1").segment("settings")
        segment.get()
        server.setStored("settings", "u1", "fontSize", 22L)
        assertEquals(22L, segment.refresh()?.long("fontSize"))
        assertEquals(2, server.requests.size)
        server.stop()
        assertNull(segment.refresh())
        assertEquals(22L, segment.cached()?.long("fontSize"))
    }
}

inline fun <reified T : Throwable> assertThrows(block: () -> Unit): T {
    try {
        block()
    } catch (e: Throwable) {
        if (e is T) return e
        throw AssertionError("expected ${T::class.java.simpleName}, got $e", e)
    }
    throw AssertionError("expected ${T::class.java.simpleName}, nothing was thrown")
}
