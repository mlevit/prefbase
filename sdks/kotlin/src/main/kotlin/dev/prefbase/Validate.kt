package dev.prefbase

import java.util.concurrent.ConcurrentHashMap
import java.util.regex.Pattern
import java.util.regex.PatternSyntaxException

/**
 * Checks a value against a preference of the app's `prefbase.json`. It mirrors the server's value rules, so the SDK
 * accepts what the server accepts and refuses what it refuses:
 *
 * - the types, exactly: an `int` refuses 2.5, strings and booleans. A `double` takes any finite number. A `bool`
 *   refuses 0 and 1. `null` fits only a `nullable` preference.
 * - `enum`, `min`, `max`, `pattern` and `maxLength` on a scalar, or on each item of a list or map of scalars.
 *   `maxItems` on a list or a map.
 * - a list or map element that is a scalar, or an object of named scalar fields (no unknown fields, no missing
 *   required fields, an optional field may be absent but never null).
 * - at most 64 KB of UTF-8 JSON, and a pattern without `maxLength` runs on at most 1024 characters.
 *
 * A `function` preference, and a type this SDK does not know, always fit. A pattern runs with `java.util.regex`, not
 * JavaScript, and a pattern that does not compile checks nothing.
 *
 * It returns a short reason, or null when the value fits. The reason never repeats the value or a map key.
 */
internal object Validator {
    const val MAX_VALUE_BYTES: Int = 64 * 1024
    const val PATTERN_INPUT_CAP: Int = 1024

    private val scalars = setOf("int", "double", "string", "bool")

    /** Compiled patterns. A pattern that does not compile maps to NO_PATTERN. */
    private val patterns = ConcurrentHashMap<String, Any>()
    private val NO_PATTERN = Any()

    fun check(pref: PreferenceDefinition, value: Any?): String? {
        val json = try {
            Json.write(value)
        } catch (e: IllegalArgumentException) {
            return "there is no JSON value"
        }
        if (json.toByteArray(Charsets.UTF_8).size > MAX_VALUE_BYTES) return "the value is larger than $MAX_VALUE_BYTES bytes of JSON"
        if (value == null) return if (pref.nullable) null else "null is not allowed"

        val c = pref.constraints
        return when (pref.type) {
            in scalars -> checkScalar(pref.type, value, c, "")
            "list" -> {
                if (value !is List<*>) return "the value is not a list"
                if (c?.maxItems != null && value.size > c.maxItems) return "the list has too many items"
                value.forEachIndexed { i, item -> checkItem(pref.element, item, c, "item $i: ")?.let { return it } }
                null
            }
            "map" -> {
                if (value !is Map<*, *>) return "the value is not a map"
                if (c?.maxItems != null && value.size > c.maxItems) return "the map has too many entries"
                for (item in value.values) checkItem(pref.element, item, c, "map entry: ")?.let { return it }
                null
            }
            else -> null
        }
    }

    private fun checkItem(el: Element?, item: Any?, c: Constraints?, where: String): String? {
        // An element the SDK cannot read is not checked, as a type it does not know.
        if (el == null) return null
        if (el.type in scalars) return checkScalar(el.type, item, c, where)
        if (el.type != "object") return null
        if (item !is Map<*, *>) return "${where}the item is not an object"
        val fields = el.fields ?: emptyMap()
        for (name in item.keys) {
            if (!fields.containsKey(name)) return "${where}the object has a field that the definition does not list"
        }
        for ((name, field) in fields) {
            val place = "${where}field ${Json.write(name)}: "
            if (!item.containsKey(name)) {
                if (field.required) return "${place}a required field is missing"
                continue
            }
            checkScalar(field.type, item[name], null, place)?.let { return it }
        }
        return null
    }

    private fun checkScalar(type: String, v: Any?, c: Constraints?, where: String): String? {
        if (!scalarFits(type, v)) return "${where}the value is not ${if (type == "int") "an int" else "a $type"}"
        if (c == null) return null
        if (c.enum != null && c.enum.none { same(it, v) }) return "${where}the value is not one of the allowed values"
        if (v is Number) {
            val d = v.toDouble()
            if ((c.min != null && d < c.min) || (c.max != null && d > c.max)) return "${where}the value is out of range"
        }
        if (v is String) {
            val length = v.codePointCount(0, v.length)
            if (c.maxLength != null && length > c.maxLength) return "${where}the string is too long"
            if (c.pattern != null) {
                if (c.maxLength == null && length > PATTERN_INPUT_CAP) return "${where}the string is too long for a pattern check"
                val re = compile(c.pattern)
                if (re != null && !re.matcher(v).find()) return "${where}the string does not match the pattern"
            }
        }
        return null
    }

    private fun scalarFits(type: String, v: Any?): Boolean = when (type) {
        "int" -> isSafeInteger(v)
        "double" -> v is Number && v.toDouble().let { !it.isNaN() && !it.isInfinite() }
        "string" -> v is String
        "bool" -> v is Boolean
        // A scalar type the SDK does not know: it cannot say the value is wrong.
        else -> true
    }

    /** JavaScript's `Number.isSafeInteger`. */
    private fun isSafeInteger(v: Any?): Boolean {
        if (v !is Number) return false
        val n = Json.number(v)
        return n is Long
    }

    /** Equal as JavaScript's `includes` sees it: numbers by value, anything else by `equals`. */
    private fun same(a: Any?, b: Any?): Boolean =
        if (a is Number && b is Number) a.toDouble() == b.toDouble() else a == b

    private fun compile(pattern: String): Pattern? {
        val re = patterns.getOrPut(pattern) {
            try {
                Pattern.compile(pattern)
            } catch (e: PatternSyntaxException) {
                NO_PATTERN
            }
        }
        return re as? Pattern
    }
}
