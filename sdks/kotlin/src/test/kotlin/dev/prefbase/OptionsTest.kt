package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val FETCHED_AT = 1_762_400_000_000L

/** What the genre function returned: the options on offer. */
private val GENRES = Options(
    items = listOf(OptionItem("drama", "Drama"), OptionItem("western", "Western")),
    source = FunctionSource.FUNCTION,
    fetchedAt = FETCHED_AT,
    fallback = false,
    stale = false,
)

/** A segment with one preference that has an options function, and one without. */
private fun media(): MutableList<FakeSegment> = mutableListOf(
    FakeSegment(
        "media",
        "user",
        mutableListOf(
            pref("genres", "list", emptyList<Any?>(), element = Element("string", null), constraints = Constraints(maxItems = 5)).also { it.options = GENRES },
            pref("rows", "int", 3L, constraints = Constraints(min = 1.0, max = 10.0)),
        ),
    ),
)

/**
 * The prefbase.json of the app, as `prefbase export` writes it: the fallback list is in `functions.options`, next to the
 * source, which the SDK never reads. `options` replaces `functions` with a saved `GET /definitions` shape.
 */
private fun shipped(
    fallback: String = """["drama", { "value": "comedy", "label": "Comedy" }]""",
    maxItems: Int = 5,
    options: String? = null,
): Definitions {
    val functions = options?.let { "\"options\": $it" }
        ?: """"functions": { "options": { "source": "async function run(ctx) { return []; }", "ttlSeconds": 3600, "fallback": $fallback } }"""
    return Definitions.parse(
        """
        { "project": "demo", "definition_version": 1, "segments": [ { "key": "media", "scope": "user", "preferences": [
          { "key": "genres", "type": "list", "element": { "type": "string" }, "nullable": false, "default": [],
            "constraints": { "maxItems": $maxItems }, $functions },
          { "key": "rows", "type": "int", "nullable": false, "default": 3, "constraints": { "min": 1, "max": 10 } }
        ] } ] }
        """,
    )
}

private fun definitionRequests(server: FakeServer): Int = server.requests.count { it.path.endsWith("/definitions") }

class OptionsTest : SdkTest() {
    @Test
    fun givesTheOptionsOnOfferWithTheirLabelsFromOneDefinitionsRequestAndAsksAgainAfterTheTtl() {
        val clock = TestClock()
        val server = server(segments = media())
        val genres = client(server, ttlMillis = 1000, clock = clock).user("u1").segment("media")

        assertEquals(GENRES, genres.options("genres"))
        genres.options("genres")
        assertEquals(1, definitionRequests(server))

        // The function's result is past its TTL on the server: the list says so.
        server.setOptions("media", "genres", GENRES.copy(stale = true))
        clock.advance(1001)
        assertEquals(GENRES.copy(stale = true), genres.options("genres"))
        assertEquals(2, definitionRequests(server))
    }

    @Test
    fun sharesOneRequestBetweenThreadsThatAskAtTheSameTime() {
        val server = server(segments = media())
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val held = PrefbaseTransport { request ->
            entered.countDown()
            release.await(5, TimeUnit.SECONDS)
            UrlConnectionTransport().send(request)
        }
        // ttlMillis 0: without the shared request, each call would send its own.
        val segment = client(server, ttlMillis = 0, transport = held).user("u1").segment("media")
        val got = CopyOnWriteArrayList<Pair<String, Options?>>()
        val first = thread { got.add("genres" to segment.options("genres")) }
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val others = listOf(thread { got.add("genres" to segment.options("genres")) }, thread { got.add("rows" to segment.options("rows")) })
        // Both wait: on the request in flight, or (if they sent their own) in the held transport, where the server counts it.
        val deadline = System.currentTimeMillis() + 5_000
        while (others.any { it.state != Thread.State.WAITING && it.state != Thread.State.TIMED_WAITING } && System.currentTimeMillis() < deadline) Thread.yield()
        release.countDown()
        (others + first).forEach { it.join(5_000) }
        assertEquals(1, definitionRequests(server))
        assertEquals(setOf("genres" to GENRES, "rows" to null), got.toSet())
        assertEquals(3, got.size)
    }

    @Test
    fun isNullForAPreferenceWithoutAnOptionsFunctionAndForAKeyTheServerDoesNotList() {
        val server = server(segments = media())
        assertNull(client(server).user("u1").segment("media").options("rows"))
        assertNull(client(server).segment("nothing").options("genres"))
    }

    @Test
    fun marksTheServersFallbackListAsTheFallbackBeforeTheFirstRunAndAfterAFailedRunWithNoGoodResult() {
        val server = server(segments = media())
        val c = client(server, ttlMillis = 0)
        val fallback = listOf(OptionItem("drama", "Drama"), OptionItem("comedy"))
        server.setOptions("media", "genres", Options(fallback, FunctionSource.FALLBACK, null, fallback = true, stale = false))
        assertEquals(Options(fallback, FunctionSource.FALLBACK, null, fallback = true, stale = false), c.segment("media").options("genres"))
        server.setOptions("media", "genres", Options(fallback, FunctionSource.FUNCTION_ERROR, null, fallback = true, stale = false))
        assertEquals(Options(fallback, FunctionSource.FUNCTION_ERROR, null, fallback = true, stale = false), c.segment("media").options("genres"))
        // A failed run after a good one: the server serves the last good result, marked stale.
        server.setOptions("media", "genres", GENRES.copy(source = FunctionSource.FUNCTION_ERROR, stale = true))
        assertEquals(GENRES.copy(source = FunctionSource.FUNCTION_ERROR, stale = true), c.segment("media").options("genres"))
    }

    @Test
    fun usesTheDefinitionsThatDefinitionsReadWithNoRequestOfItsOwnWithinTheTtl() {
        val server = server(segments = media())
        val c = client(server)
        val defs = c.definitions()
        val prefs = defs.segments.single { it.key == "media" }.preferences
        assertEquals(GENRES, prefs.single { it.key == "genres" }.options)
        assertNull(prefs.single { it.key == "rows" }.options)
        // Only a prefbase.json has a fallback list.
        assertNull(prefs.single { it.key == "genres" }.optionsFallback)
        assertEquals(GENRES.items, c.user("u1").segment("media").options("genres")?.items)
        assertEquals(1, definitionRequests(server))
    }

    @Test
    fun asksTheServerAgainAfterInvalidate() {
        val server = server(segments = media())
        val c = client(server)
        c.segment("media").options("genres")
        c.invalidate()
        c.segment("media").options("genres")
        assertEquals(2, definitionRequests(server))
    }
}

class OptionsFallbackTest : SdkTest() {
    @Test
    fun answersFromMemoryMarkedStaleWhenTheServerIsGoneAndWarnsOnce() {
        val clock = TestClock()
        val server = server(segments = media())
        val lines = Lines()
        val genres = client(server, ttlMillis = 1000, logger = lines, clock = clock).user("u1").segment("media")
        genres.options("genres")
        server.stop()
        clock.advance(1001)

        assertEquals(GENRES.copy(stale = true), genres.options("genres"))
        genres.options("genres")
        assertEquals(1, lines.lines.count { it.contains("cannot read the definitions") })
    }

    @Test
    fun offersTheListFromTheCopyOnDiskAfterARestartWithTheServerDown() {
        val server = server(segments = media())
        val cacheDir = dir()
        client(server, cacheDir = cacheDir).user("u1").segment("media").options("genres")
        server.stop()

        // A new client: nothing in memory, as after a restart.
        val genres = client(server, cacheDir = cacheDir, definition = shipped()).user("u1").segment("media")
        assertEquals(GENRES.copy(stale = true), genres.options("genres"))
        assertNull(genres.options("rows"))
    }

    @Test
    fun offersTheFallbackOfPrefbaseJsonWhenTheServerAndTheCopyOnDiskAreBothGone() {
        val server = server(segments = media())
        server.stop()
        val c = client(server, cacheDir = dir(), definition = shipped())
        assertEquals(
            Options(listOf(OptionItem("drama"), OptionItem("comedy", "Comedy")), FunctionSource.SHIPPED, null, fallback = true, stale = true),
            c.user("u1").segment("media").options("genres"),
        )
        // The file lists rows without options.
        assertNull(c.user("u1").segment("media").options("rows"))
        // The file does not list it: there is nothing to give.
        assertThrows<PrefbaseUnavailableException> { c.segment("other").options("genres") }
    }

    @Test
    fun fallsBackOnARefusalOfTheDefinitionsAndNamesItsCodeInTheWarning() {
        val server = server(segments = media())
        server.always(Behavior.Status(401, mapOf("error" to "missing or invalid token", "code" to "unauthorized", "hint" to "x")))
        val lines = Lines()
        val options = client(server, definition = shipped(), logger = lines).user("u1").segment("media").options("genres")
        assertEquals(FunctionSource.SHIPPED, options?.source)
        assertTrue(lines.lines.joinToString(), lines.lines.single().contains("401 unauthorized"))
    }

    @Test
    fun skipsADamagedCopyOnDiskAndOffersTheFallbackOfPrefbaseJson() {
        val server = server(segments = media())
        server.stop()
        val cacheDir = dir()
        Disk.definitionsPath(cacheDir, "demo").writeText(
            """{"format":1,"kind":"definitions","project":"demo","savedAt":0,"definitions":{"definition_version":1,"segments":[{"key":"media","preferences":"damaged"}]}}""",
        )
        val options = client(server, cacheDir = cacheDir, definition = shipped()).user("u1").segment("media").options("genres")
        assertEquals(FunctionSource.SHIPPED, options?.source)
        assertEquals(true, options?.fallback)
        assertEquals(true, options?.stale)
    }

    @Test
    fun alsoReadsTheFallbackFromASavedGetDefinitions() {
        val server = server(segments = media())
        server.stop()
        val definition = shipped(options = """{ "items": [{ "value": "drama", "label": "Drama" }] }""")
        assertEquals(
            Options(listOf(OptionItem("drama", "Drama")), FunctionSource.SHIPPED, null, fallback = true, stale = true),
            client(server, definition = definition).user("u1").segment("media").options("genres"),
        )
    }

    @Test
    fun keepsObjectOptionsAndMapKeysOfPrefbaseJsonAsReadOnlyJsonAndLeavesOutABareObjectAndAList() {
        val server = server(segments = media())
        server.stop()
        val definition = Definitions.parse(
            """
            { "project": "demo", "definition_version": 1, "segments": [ { "key": "media", "scope": "user", "preferences": [
              { "key": "labels", "type": "map", "element": { "type": "string" }, "nullable": false, "default": {},
                "functions": { "options": { "fallback": ["work", { "value": "home", "label": "Home" }] } } },
              { "key": "contacts", "type": "list", "nullable": false, "default": [],
                "element": { "type": "object", "fields": { "id": { "type": "int", "required": true }, "name": { "type": "string", "required": true } } },
                "functions": { "options": { "fallback": [{ "value": { "id": 1, "name": "Ann" }, "label": "Ann" }, { "id": 2, "name": "Bob" }, { "value": ["x"] }] } } }
            ] } ] }
            """,
        )
        val media = client(server, definition = definition).user("u1").segment("media")
        assertEquals(listOf(OptionItem("work"), OptionItem("home", "Home")), media.options("labels")?.items)
        val contacts = media.options("contacts")?.items
        assertEquals(listOf(OptionItem(mapOf("id" to 1L, "name" to "Ann"), "Ann")), contacts)
        @Suppress("UNCHECKED_CAST")
        val ann = contacts?.single()?.value as MutableMap<String, Any?>
        assertThrows<UnsupportedOperationException> { ann["name"] = "changed" }
    }

    @Test
    fun keepsTheDefinitionsInAFileOfTheirOwnThatOnlyItsOwnerCanRead() {
        val server = server(segments = media())
        val cacheDir = dir()
        val segment = client(server, cacheDir = cacheDir).user("u1").segment("media")
        segment.get()
        segment.options("genres")

        val file = Disk.definitionsPath(cacheDir, "demo")
        assertNotEquals(Disk.path(cacheDir, CopyKey("demo", "u1", "media")), file)
        assertEquals(setOf(file.name, Disk.path(cacheDir, CopyKey("demo", "u1", "media")).name), cacheDir.list()!!.toSet())
        assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(file.toPath())))
        val record = Json.parse(file.readText()) as Map<*, *>
        assertEquals(listOf(1L, "definitions", "demo"), listOf(record["format"], record["kind"], record["project"]))
        assertFalse(file.readText().contains(server.token))
        assertEquals(GENRES, Disk.readDefinitions(cacheDir, "demo")?.segments?.single()?.preferences?.first()?.options)

        // A segment's copy in the place of the definitions is not read as them, nor the other way round.
        val swapped = dir()
        Disk.path(cacheDir, CopyKey("demo", "u1", "media")).copyTo(Disk.definitionsPath(swapped, "demo"))
        file.copyTo(Disk.path(swapped, CopyKey("demo", "u1", "media")))
        assertNull(Disk.readDefinitions(swapped, "demo"))
        assertNull(Disk.read(swapped, CopyKey("demo", "u1", "media")))
    }
}

class OptionValuesTest : SdkTest() {
    @Test
    fun carriesNotOfferedFromTheServerAndChecksOnlyTheTypeAndTheConstraintsAgainstPrefbaseJson() {
        val server = server(segments = media())
        // The user chose comedy when the options offered it. They no longer do.
        server.setStored("media", "u1", "genres", listOf("comedy"))
        val lines = Lines()
        val state = client(server, definition = shipped(fallback = """["drama"]"""), logger = lines).user("u1").segment("media").get()
        assertEquals(listOf("comedy"), state.list("genres"))
        assertEquals(Source.USER, state.sources["genres"])
        assertEquals(PreferenceMeta(notOffered = true), state.meta["genres"])
        // The SDK did not treat the fallback list as an enum.
        assertEquals(emptyList<String>(), lines.lines)
    }

    @Test
    fun stillReplacesAValueThatBreaksTheConstraintsOfPrefbaseJson() {
        val server = server(segments = media())
        server.setStored("media", "u1", "genres", listOf("drama", "western", "noir"))
        val state = client(server, definition = shipped(maxItems = 2)).user("u1").segment("media").get()
        assertEquals(emptyList<Any?>(), state.list("genres"))
        assertEquals(Source.INCOMPATIBLE, state.sources["genres"])
    }

    @Test
    fun throwsPrefbaseExceptionNotOfferedForAWriteOfAValueThatIsNotOnOffer() {
        val server = server(segments = media())
        val genres = client(server).user("u1").segment("media")
        val e = assertThrows<PrefbaseException> { genres.set(mapOf("genres" to listOf("comedy"))) }
        assertEquals(listOf<Any?>(422, "not_offered", "genres", "one of the options in the definitions"), listOf(e.status, e.code, e.key, e.expected))
        assertEquals(listOf("western"), genres.set(mapOf("genres" to listOf("western"))).list("genres"))
    }
}
