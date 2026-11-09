package dev.prefbase

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom

/** What identifies one copy. The user is null for a project-scope segment. */
internal class CopyKey(val project: String, val user: String?, val segment: String)

/**
 * The last-known-good copy of each segment, one file each, in the folder the app gives (`cacheDir`). It uses
 * `java.io.File` only, because `java.nio.file` needs Android API 26.
 */
internal object Disk {
    private const val FORMAT = 1L
    private val random = SecureRandom()

    /**
     * The file of one copy. The name is a hash, because a user id is up to 256 arbitrary characters and could hold
     * `/` or `..`. The file repeats the key, and a read refuses a file for another key.
     */
    fun path(cacheDir: File, key: CopyKey): File = File(cacheDir, "${sha256Hex(Json.write(listOf(key.project, key.user, key.segment)))}.json")

    /**
     * The file of the copy of a project's definitions, which keeps the last options. Its hash input is a list of two,
     * and a segment's is a list of three, so the two names never meet.
     */
    fun definitionsPath(cacheDir: File, project: String): File = File(cacheDir, "${sha256Hex(Json.write(listOf(project, "definitions")))}.json")

    /**
     * Saves a copy. The write is atomic on Android and on Unix: a temporary file in the same folder, `fsync`, then a
     * rename over the old file. The file is readable by its owner only, and so is a folder this makes. It throws
     * when the disk refuses.
     */
    fun write(cacheDir: File, key: CopyKey, state: RawState, now: Long) {
        val record = linkedMapOf(
            "format" to FORMAT,
            "project" to key.project,
            "user" to key.user,
            "segment" to key.segment,
            "savedAt" to now,
            "state" to state.toJson(),
        )
        writeAtomic(cacheDir, path(cacheDir, key), record)
    }

    /** Saves the body of the last definitions the server sent, as [write] saves a segment. */
    fun writeDefinitions(cacheDir: File, project: String, body: Any?, now: Long) {
        val record = linkedMapOf("format" to FORMAT, "kind" to "definitions", "project" to project, "savedAt" to now, "definitions" to body)
        writeAtomic(cacheDir, definitionsPath(cacheDir, project), record)
    }

    /** Reads the copy of the definitions. A missing, unreadable or damaged file gives null. */
    fun readDefinitions(cacheDir: File, project: String): Definitions? = try {
        val record = Json.parse(definitionsPath(cacheDir, project).readText(Charsets.UTF_8))
        if (record is Map<*, *> && record["format"] == FORMAT && record["kind"] == "definitions" && record["project"] == project) {
            Definitions.fromJson(record["definitions"], shipped = false) { throw IllegalArgumentException(it) }
        } else {
            null
        }
    } catch (e: Exception) {
        null
    }

    private fun writeAtomic(cacheDir: File, file: File, record: Map<String, Any?>) {
        val bytes = Json.write(record).toByteArray(Charsets.UTF_8)
        if (!cacheDir.isDirectory) {
            if (!cacheDir.mkdirs() && !cacheDir.isDirectory) throw IOException("cannot make the folder")
            ownerOnly(cacheDir, directory = true)
        }
        val temp = File(cacheDir, "${file.name}.${randomHex()}.tmp")
        try {
            if (!temp.createNewFile()) throw IOException("the temporary file exists")
            ownerOnly(temp, directory = false)
            FileOutputStream(temp).use { out ->
                out.write(bytes)
                out.fd.sync()
            }
            // On Windows a rename does not replace a file, so the old copy goes first there. That one case is not atomic.
            if (!temp.renameTo(file) && !(file.isFile && file.delete() && temp.renameTo(file))) {
                throw IOException("cannot rename the temporary file")
            }
        } catch (e: Exception) {
            temp.delete()
            throw e
        }
    }

    /** Reads a copy. A missing, unreadable or damaged file gives null. */
    fun read(cacheDir: File, key: CopyKey): RawState? = try {
        val record = Json.parse(path(cacheDir, key).readText(Charsets.UTF_8))
        if (record is Map<*, *> && record["format"] == FORMAT && record["project"] == key.project &&
            record.containsKey("user") && record["user"] == key.user && record["segment"] == key.segment
        ) {
            RawState.parse(record["state"])
        } else {
            null
        }
    } catch (e: Exception) {
        null
    }

    private fun ownerOnly(file: File, directory: Boolean) {
        file.setReadable(false, false)
        file.setReadable(true, true)
        file.setWritable(false, false)
        file.setWritable(true, true)
        file.setExecutable(false, false)
        if (directory) file.setExecutable(true, true)
    }

    private fun sha256Hex(text: String): String =
        MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    private fun randomHex(): String {
        val bytes = ByteArray(8)
        random.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }
}
