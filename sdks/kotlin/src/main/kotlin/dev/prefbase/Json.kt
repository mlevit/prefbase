package dev.prefbase

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener
import java.math.BigDecimal
import java.math.BigInteger
import java.util.Collections

/**
 * The SDK holds JSON as plain Kotlin values:
 * - `null`, a `Boolean` or a `String`,
 * - a `Long` for a whole number of at most 2^53 - 1, and a `Double` for any other number,
 * - a read-only `List<Any?>` or `Map<String, Any?>`.
 *
 * A whole number such as `2.0` becomes the `Long` 2, as JavaScript reads it. So the SDK checks a value the way the
 * server does. org.json reads the text, so the platform's copy serves on Android. The SDK writes JSON itself, because
 * the two copies of org.json write numbers differently.
 */
internal object Json {
    /** The largest whole number that JavaScript holds exactly: `Number.MAX_SAFE_INTEGER`. */
    const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L

    /**
     * Parses JSON text into plain values. It throws `IllegalArgumentException` for text that is not JSON. org.json
     * is lenient: it reads a word without quotes as a string. This refuses that at the top level, where an HTML page
     * or plain text would land. Inside an object it stays lenient.
     */
    fun parse(text: String): Any? {
        val tokener = JSONTokener(text)
        val value = try {
            val first = tokener.nextValue()
            if (tokener.nextClean() != 0.toChar()) throw IllegalArgumentException("text after the JSON value")
            first
        } catch (e: JSONException) {
            throw IllegalArgumentException("not JSON")
        }
        if (value is String && !text.trimStart().startsWith("\"")) throw IllegalArgumentException("not JSON")
        return fromOrgJson(value)
    }

    /** Turns org.json values into plain values. */
    fun fromOrgJson(value: Any?): Any? = when {
        value == null || value === JSONObject.NULL -> null
        value is JSONObject -> {
            val out = LinkedHashMap<String, Any?>()
            val keys = value.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                out[key] = fromOrgJson(value.opt(key))
            }
            Collections.unmodifiableMap(out)
        }
        value is JSONArray -> {
            val out = ArrayList<Any?>(value.length())
            for (i in 0 until value.length()) out.add(fromOrgJson(value.opt(i)))
            Collections.unmodifiableList(out)
        }
        value is Number -> number(value)
        value is Boolean || value is String -> value
        else -> value.toString()
    }

    /** A number as JavaScript holds it: a `Long` when it is whole and safe, else a `Double`. */
    fun number(n: Number): Any {
        val d = when (n) {
            is Long, is Int, is Short, is Byte -> {
                val l = n.toLong()
                return if (l >= -MAX_SAFE_INTEGER && l <= MAX_SAFE_INTEGER) l else l.toDouble()
            }
            is BigInteger -> n.toDouble()
            is BigDecimal -> n.toDouble()
            else -> n.toDouble()
        }
        return if (isWhole(d) && d >= -MAX_SAFE_INTEGER && d <= MAX_SAFE_INTEGER) d.toLong() else d
    }

    private fun isWhole(d: Double): Boolean = !d.isNaN() && !d.isInfinite() && d == Math.floor(d)

    /**
     * Writes a value as JSON. It accepts the plain values above, any `Number`, an `Iterable`, an array, a `Map` with
     * string keys, and org.json's own objects. It throws `IllegalArgumentException` for anything else, and for a
     * number that is not finite.
     */
    fun write(value: Any?): String = StringBuilder().also { append(it, value) }.toString()

    private fun append(out: StringBuilder, value: Any?) {
        when (value) {
            null -> out.append("null")
            JSONObject.NULL -> out.append("null")
            is String -> quote(out, value)
            is Boolean -> out.append(value.toString())
            is Long, is Int, is Short, is Byte, is BigInteger -> out.append(value.toString())
            is BigDecimal -> out.append(value.toString())
            is Number -> {
                val d = value.toDouble()
                require(!d.isNaN() && !d.isInfinite()) { "prefbase: a number in JSON must be finite" }
                // JavaScript writes 18.0 as 18, and so does this.
                out.append(if (isWhole(d) && Math.abs(d) < 1e15) d.toLong().toString() else d.toString())
            }
            is JSONObject, is JSONArray -> append(out, fromOrgJson(value))
            is Map<*, *> -> {
                out.append('{')
                var first = true
                for ((key, item) in value) {
                    require(key is String) { "prefbase: a JSON object needs string keys" }
                    if (!first) out.append(',')
                    first = false
                    quote(out, key)
                    out.append(':')
                    append(out, item)
                }
                out.append('}')
            }
            is Iterable<*> -> appendList(out, value)
            is Array<*> -> appendList(out, value.asList())
            else -> throw IllegalArgumentException("prefbase: a value of type ${value.javaClass.name} is not JSON")
        }
    }

    private fun appendList(out: StringBuilder, items: Iterable<*>) {
        out.append('[')
        var first = true
        for (item in items) {
            if (!first) out.append(',')
            first = false
            append(out, item)
        }
        out.append(']')
    }

    private fun quote(out: StringBuilder, s: String) {
        out.append('"')
        var i = 0
        while (i < s.length) {
            val c = s[i]
            when {
                c == '"' -> out.append("\\\"")
                c == '\\' -> out.append("\\\\")
                c == '\n' -> out.append("\\n")
                c == '\r' -> out.append("\\r")
                c == '\t' -> out.append("\\t")
                c == '\b' -> out.append("\\b")
                c == '\u000C' -> out.append("\\f")
                c < ' ' -> out.append(escape(c))
                Character.isHighSurrogate(c) && i + 1 < s.length && Character.isLowSurrogate(s[i + 1]) -> {
                    out.append(c).append(s[i + 1])
                    i++
                }
                // A lone surrogate cannot be UTF-8, so it is escaped, as JavaScript's JSON.stringify does.
                Character.isSurrogate(c) -> out.append(escape(c))
                else -> out.append(c)
            }
            i++
        }
        out.append('"')
    }

    private fun escape(c: Char): String = "\\u" + Integer.toHexString(c.code or 0x10000).substring(1)
}
