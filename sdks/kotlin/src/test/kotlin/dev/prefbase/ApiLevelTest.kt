package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The library must run on Android API 24. The build compiles against the Java 8 API (`-Xjdk-release=1.8`), but
 * Android 24 lacks some of Java 8, and some names must never appear. This scans the library's sources for them.
 */
class ApiLevelTest {
    private val forbidden = mapOf(
        "java.nio.file" to "Android API 26",
        "java.time" to "Android API 26",
        "java.util.Base64" to "Android API 26",
        "java.net.http" to "not on Android",
        "android." to "the library has no Android dependency",
        "okhttp" to "no OkHttp",
        "kotlinx.coroutines" to "no coroutines",
        "List.of(" to "Android API 30",
        "Map.of(" to "Android API 30",
        "Set.of(" to "Android API 30",
        "ProcessHandle" to "Java 9",
    )

    @Test
    fun usesNoApiThatAndroid24Lacks() {
        val dir = File(System.getProperty("prefbase.sourceDir") ?: "src/main")
        val files = dir.walkTopDown().filter { it.isFile && it.name.endsWith(".kt") }.toList()
        assertTrue("no sources in $dir", files.isNotEmpty())
        val found = files.flatMap { file ->
            file.readLines().withIndex().flatMap { (i, line) ->
                // A comment may name an API to say why the code avoids it.
                val code = line.trim()
                if (code.startsWith("*") || code.startsWith("/*") || code.startsWith("//")) {
                    emptyList()
                } else {
                    forbidden.filterKeys { code.contains(it) }.map { (name, why) -> "${file.name}:${i + 1}: $name ($why)" }
                }
            }
        }
        assertEquals(emptyList<String>(), found)
    }
}
