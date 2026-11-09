package dev.prefbase

import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/** Where the SDK's warnings go. On Android, pass `PrefbaseLogger { Log.w("prefbase", it) }`. */
public fun interface PrefbaseLogger {
    public fun warn(message: String)

    public companion object {
        /** The default: one line on standard error. */
        @JvmField
        public val STDERR: PrefbaseLogger = PrefbaseLogger { System.err.println(it) }
    }
}

/** Warnings that the SDK logs once per process, such as a deprecated preference. */
internal object Warnings {
    private val seen: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())

    /** Logs a warning once per `id` in this process. */
    fun once(logger: PrefbaseLogger, id: String, message: String) {
        if (seen.add(id)) warn(logger, message)
    }

    /** Logs a warning. A logger that throws never breaks a read. */
    fun warn(logger: PrefbaseLogger, message: String) {
        try {
            logger.warn(message)
        } catch (e: Exception) {
            // A broken logger is not a reason to fail a read.
        }
    }

    /** Forgets every id, so a test can see a warning again. */
    fun reset() {
        seen.clear()
    }
}
