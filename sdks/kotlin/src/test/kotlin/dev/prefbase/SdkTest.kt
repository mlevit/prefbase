package dev.prefbase

import org.junit.After
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList

/** A logger that keeps what it is given. */
class Lines : PrefbaseLogger {
    val lines: MutableList<String> = CopyOnWriteArrayList()

    override fun warn(message: String) {
        lines.add(message)
    }
}

/** A clock that moves only when a test moves it. Sockets and timeouts stay real. */
class TestClock(var now: Long = 1_800_000_000_000L) : () -> Long {
    override fun invoke(): Long = now

    fun advance(ms: Long) {
        now += ms
    }
}

/** Starts fake servers, makes folders and clients, and cleans up after each test. */
abstract class SdkTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val servers = mutableListOf<FakeServer>()

    @After
    fun cleanUp() {
        Warnings.reset()
        servers.forEach { it.close() }
        servers.clear()
    }

    fun server(readOnly: Boolean = false, project: String = "demo", segments: MutableList<FakeSegment> = standardSegments()): FakeServer =
        FakeServer(project = project, segments = segments, readOnly = readOnly).also { servers.add(it) }

    fun dir(): File = tmp.newFolder()

    fun client(
        server: FakeServer,
        definition: Definitions? = null,
        cacheDir: File? = null,
        ttlMillis: Long = 30_000,
        timeoutMillis: Int = 2_000,
        logger: PrefbaseLogger = PrefbaseLogger { },
        transport: PrefbaseTransport = UrlConnectionTransport(),
        clock: () -> Long = System::currentTimeMillis,
        token: String = server.token,
        url: String = server.url,
    ): Prefbase = Prefbase(url, token, server.project, definition, cacheDir, ttlMillis, timeoutMillis, logger, transport, clock)
}
