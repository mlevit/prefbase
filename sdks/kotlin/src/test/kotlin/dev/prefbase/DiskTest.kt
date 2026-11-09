package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

private val KEY = CopyKey("demo", "u1", "settings")

private fun state(revision: Long, values: Map<String, Any?> = mapOf("fontSize" to 14L)) =
    RawState(values, values.mapValues { "default" }, emptyMap(), revision)

private fun mode(file: File): String = PosixFilePermissions.toString(Files.getPosixFilePermissions(file.toPath()))

class DiskTest : SdkTest() {
    @Test
    fun writesOneFilePerProjectUserAndSegmentReadableByItsOwnerOnlyInAFolderMadeOnDemand() {
        val server = server()
        val cacheDir = File(dir(), "deep/cache")
        val c = client(server, cacheDir = cacheDir)
        c.user("u1").segment("settings").get()
        c.user("u2").segment("settings").get()
        c.segment("global").get()

        val files = cacheDir.listFiles()!!.map { it.name }
        assertEquals(3, files.size)
        assertTrue(files.all { Regex("^[0-9a-f]{64}\\.json$").matches(it) })
        val file = Disk.path(cacheDir, KEY)
        assertEquals("rw-------", mode(file))
        assertEquals("rwx------", mode(cacheDir))

        val record = Json.parse(file.readText()) as Map<*, *>
        assertEquals(listOf(1L, "demo", "u1", "settings"), listOf(record["format"], record["project"], record["user"], record["segment"]))
        val saved = record["state"] as Map<*, *>
        assertEquals(0L, saved["revision"])
        assertEquals("light", (saved["values"] as Map<*, *>)["theme"])
        assertFalse(file.readText().contains(server.token))
    }

    @Test
    fun keepsAUserIdSuchAsDotDotInsideTheFolder() {
        val server = server()
        val root = dir()
        val cacheDir = File(root, "cache")
        client(server, cacheDir = cacheDir).user("../../x/../../etc/passwd").segment("settings").get()
        assertEquals(listOf("cache"), root.list()!!.toList())
        assertEquals(1, cacheDir.list()!!.size)
        assertFalse(cacheDir.list()!![0].contains("passwd"))
    }

    @Test
    fun savesTheStateAfterAWriteAndLeavesNoTemporaryFile() {
        val server = server()
        val cacheDir = dir()
        val segment = client(server, cacheDir = cacheDir).user("u1").segment("settings")
        segment.get()
        segment.set(mapOf("fontSize" to 30))
        val saved = Disk.read(cacheDir, KEY)
        assertEquals(30L, saved?.values?.get("fontSize"))
        assertEquals(1L, saved?.revision)
        assertTrue(cacheDir.list()!!.all { it.endsWith(".json") })
    }

    @Test
    fun isWrittenAtomicallyAReaderNeverSeesHalfAFile() {
        val cacheDir = dir()
        Disk.write(cacheDir, KEY, state(0), 0)
        val writing = AtomicBoolean(true)
        val writer = thread {
            for (i in 1..40) Disk.write(cacheDir, KEY, state(i.toLong(), mapOf("text" to "x".repeat(400_000))), 0)
            writing.set(false)
        }
        var reads = 0
        while (writing.get()) {
            assertNotNull(Disk.read(cacheDir, KEY))
            reads++
        }
        writer.join()
        assertTrue(reads > 0)
        assertEquals(40L, Disk.read(cacheDir, KEY)?.revision)
        assertEquals(emptyList<String>(), cacheDir.list()!!.filter { it.endsWith(".tmp") })
    }

    @Test
    fun removesItsTemporaryFileWhenTheWriteFails() {
        val cacheDir = dir()
        // A folder with a file in it where the copy goes: the rename cannot replace it.
        val target = Disk.path(cacheDir, KEY)
        target.mkdirs()
        File(target, "x").writeText("x")
        assertThrows<Exception> { Disk.write(cacheDir, KEY, state(0), 0) }
        assertEquals(listOf(target.name), cacheDir.list()!!.toList())
    }

    @Test
    fun keepsMemoryAndDiskTheSameWhenThreadsWriteOneSegmentAtTheSameTime() {
        val server = server()
        val cacheDir = dir()
        val segment = client(server, cacheDir = cacheDir).user("u1").segment("settings")
        val threads = (1..8).map { n -> thread { for (i in 0 until 5) segment.set(mapOf("fontSize" to 10 + n)) } }
        threads.forEach { it.join() }
        assertEquals(40, server.requests.count { it.method == "PATCH" && it.status == 200 })
        // As in the Node SDK, the answer handled last is the one kept. Memory and disk always keep the same one.
        val last = segment.get()
        val saved = Disk.read(cacheDir, KEY)
        assertEquals(last.revision, saved?.revision)
        assertEquals(last.values, saved?.values)
    }
}

class DamagedCopyTest : SdkTest() {
    private val damage: List<Pair<String, (String) -> String>> = listOf(
        "an empty file" to { _ -> "" },
        "text that is not JSON" to { _ -> "this is not json" },
        "a file cut in half" to { valid -> valid.substring(0, valid.length / 2) },
        "a JSON array" to { _ -> "[]" },
        "a record of another format" to { valid -> valid.replace("\"format\":1", "\"format\":2") },
        "a record of another user" to { valid -> valid.replace("\"user\":\"u1\"", "\"user\":\"u2\"") },
        "a record of another segment" to { valid -> valid.replace("\"segment\":\"settings\"", "\"segment\":\"global\"") },
        "a record without a state" to { _ -> "{\"format\":1,\"project\":\"demo\",\"user\":\"u1\",\"segment\":\"settings\"}" },
        "a state of the wrong shape" to { _ -> "{\"format\":1,\"project\":\"demo\",\"user\":\"u1\",\"segment\":\"settings\",\"state\":{\"values\":[],\"sources\":{},\"meta\":{},\"revision\":1}}" },
        "a state with a text revision" to { _ -> "{\"format\":1,\"project\":\"demo\",\"user\":\"u1\",\"segment\":\"settings\",\"state\":{\"values\":{},\"sources\":{},\"meta\":{},\"revision\":\"1\"}}" },
    )

    @Test
    fun ignoresADamagedCopyAndFallsBackToPrefbaseJson() {
        for ((name, damageIt) in damage) {
            val server = server()
            val cacheDir = dir()
            val definition = server.shipped()
            client(server, cacheDir = cacheDir).user("u1").segment("settings").set(mapOf("fontSize" to 33))
            val file = Disk.path(cacheDir, KEY)
            file.writeText(damageIt(file.readText()))
            server.stop()

            val c = client(server, cacheDir = cacheDir, definition = definition)
            val read = c.user("u1").segment("settings").get()
            assertEquals(name, 14L, read.long("fontSize"))
            assertTrue(name, read.stale)
            assertEquals(name, 14L, c.user("u1").segment("settings").cached()?.long("fontSize"))
            // Without prefbase.json there is nothing left.
            val bare = client(server, cacheDir = cacheDir).user("u1").segment("settings")
            assertThrows<PrefbaseUnavailableException> { bare.get() }
            assertNull(name, bare.cached())
        }
    }

    @Test
    fun replacesADamagedCopyAtTheNextGoodRead() {
        val server = server()
        val cacheDir = dir()
        Disk.path(cacheDir, KEY).writeText("garbage")
        client(server, cacheDir = cacheDir).user("u1").segment("settings").get()
        assertEquals(0L, Disk.read(cacheDir, KEY)?.revision)
    }

    @Test
    fun failsNoReadAndNoWriteWhenTheFolderCannotBeMadeAndWarnsOnce() {
        val server = server()
        val blocker = File(dir(), "file").also { it.writeText("x") }
        val lines = Lines()
        val segment = client(server, cacheDir = File(blocker, "cache"), logger = lines).user("u1").segment("settings")
        assertFalse(segment.get().stale)
        assertEquals(20L, segment.set(mapOf("fontSize" to 20)).long("fontSize"))
        client(server, cacheDir = File(blocker, "cache"), logger = lines).user("u2").segment("settings").get()
        assertEquals(1, lines.lines.size)
        assertTrue(lines.lines[0].contains("cannot save the copy on disk"))
    }
}

class CachedTest : SdkTest() {
    @Test
    fun readsTheCopyOnDiskWithoutTheNetwork() {
        val server = server()
        val cacheDir = dir()
        client(server, cacheDir = cacheDir).user("u1").segment("settings").set(mapOf("theme" to "dark"))
        server.requests.clear()
        val fresh = client(server, cacheDir = cacheDir).user("u1").segment("settings")
        val state = fresh.cached()
        assertEquals("dark", state?.string("theme"))
        assertEquals(Source.USER, state?.sources?.get("theme"))
        assertEquals(true, state?.stale)
        assertEquals(0, server.requests.size)
        // The copy is an expired entry, so the first get still asks the server.
        fresh.get()
        assertEquals(1, server.requests.size)
    }

    @Test
    fun fallsBackToTheDefaultsOfPrefbaseJsonWithOrWithoutACacheDir() {
        val server = server()
        val definition = server.shipped()
        for (cacheDir in listOf(null, dir())) {
            val state = client(server, definition = definition, cacheDir = cacheDir).user("u1").segment("settings").cached()
            assertEquals(14L, state?.long("fontSize"))
            assertEquals(Source.DEFAULT, state?.sources?.get("fontSize"))
            assertEquals(0L, state?.revision)
            assertEquals(true, state?.stale)
        }
        assertEquals(0, server.requests.size)
    }

    @Test
    fun returnsNullWhenThereIsNeitherACopyNorADefinitionForTheSegment() {
        val server = server()
        assertNull(client(server).user("u1").segment("settings").cached())
        assertNull(client(server, definition = server.shipped()).segment("unlisted").cached())
    }

    @Test
    fun isFreshAfterAGetInsideTheTtl() {
        val server = server()
        val segment = client(server).user("u1").segment("settings")
        segment.get()
        assertEquals(false, segment.cached()?.stale)
    }

    @Test
    fun worksForAProjectScopeSegment() {
        val server = server()
        val cacheDir = dir()
        client(server, cacheDir = cacheDir).segment("global").set(mapOf("siteName" to "Home"))
        assertEquals("Home", client(server, cacheDir = cacheDir).segment("global").cached()?.string("siteName"))
    }

    @Test
    fun neverThrowsNotForACacheDirThatIsAFile() {
        val server = server()
        val file = File(dir(), "file").also { it.writeText("x") }
        assertEquals(14L, client(server, cacheDir = file, definition = server.shipped()).user("u1").segment("settings").cached()?.long("fontSize"))
        assertNull(client(server, cacheDir = File(file, "sub")).user("u1").segment("settings").cached())
    }
}
