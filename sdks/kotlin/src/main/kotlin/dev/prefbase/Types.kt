package dev.prefbase

import java.util.Collections

/** Where a value comes from. */
public enum class Source(public val wire: String) {
    /** A value stored on the server for this user. */
    USER("user"),

    /** A value stored on the server for a project-scope segment. */
    PROJECT("project"),

    /** The default of the definition. After a failure it is the default of the app's own `prefbase.json`. */
    DEFAULT("default"),

    /** The server sent a value that does not fit the app's `prefbase.json`, so the SDK used the app's default. */
    INCOMPATIBLE("incompatible"),

    /** A source this SDK does not know, from a newer server. The value is the server's. */
    UNKNOWN("unknown");

    internal companion object {
        fun of(wire: String): Source = when (wire) {
            "user" -> USER
            "project" -> PROJECT
            "default" -> DEFAULT
            "incompatible" -> INCOMPATIBLE
            else -> UNKNOWN
        }
    }
}

/** A deprecated preference. The times are milliseconds since the epoch. */
public data class Deprecation(
    val since: Long,
    /** When it is planned to retire, or null. */
    val sunset: Long?,
    /** The preference that replaces it, as `"<segment>/<key>"`, or null. */
    val replacedBy: String?,
)

/** What the server says about one key, besides its value. */
public data class PreferenceMeta(
    val deprecated: Deprecation? = null,
    /** The server holds a stored value that no longer fits the current definition, and ignored it. */
    val invalidOverride: Boolean = false,
    /** This key is an old key that a rename left behind. It has the value of the current key, which this names. */
    val aliasOf: String? = null,
    /**
     * The stored value fits the definition, but the preference's options function no longer offers it. The value is
     * still served. A write that keeps it passes. A write that adds a value the options do not offer fails with
     * `not_offered`.
     */
    val notOffered: Boolean = false,
)

/**
 * Where the list of options, or a function's result in [Explanation.functions], comes from.
 */
public enum class FunctionSource(public val wire: String) {
    /** The function's result, and its last run succeeded. */
    FUNCTION("function"),

    /** No run has finished yet, so the server serves the fallback of the definition. */
    FALLBACK("fallback"),

    /** The last run failed, so the server serves the last good result, or the fallback when there is none. */
    FUNCTION_ERROR("function_error"),

    /** Only from `options(key)`: the fallback list of the app's `prefbase.json`, because the SDK could not reach the server. */
    SHIPPED("shipped"),

    /** A source this SDK does not know, from a newer server. */
    UNKNOWN("unknown");

    internal companion object {
        fun of(wire: Any?): FunctionSource = when (wire) {
            "function" -> FUNCTION
            "fallback" -> FALLBACK
            "function_error" -> FUNCTION_ERROR
            "shipped" -> SHIPPED
            else -> UNKNOWN
        }
    }
}

/**
 * One option: a value that a write may set, and the text to show when the function gives one. The value is JSON, as
 * the SDK holds it everywhere, and what it is depends on the preference's type:
 * - `int`, `double`, `string`, `bool`: a whole value, a `Long`, a `Double`, a `String` or a `Boolean`.
 * - a `list` of scalars: one item. A `list` of objects: one whole item, a read-only `Map<String, Any?>` of the
 *   element's fields.
 * - a `map`: one key, a `String`. Each entry's value still follows the element and the constraints.
 *
 * It is never null and never a list. A `Map` value goes back into `set` or `update` as it is.
 */
public data class OptionItem(val value: Any, val label: String? = null) {
    internal companion object {
        /**
         * Each item as an [OptionItem]. A bare scalar becomes one without a label. A `Map` is always `{ value, label? }`,
         * and its `value` is a scalar or an object. An item of another shape is left out.
         */
        fun itemsOf(list: List<*>): List<OptionItem> = Collections.unmodifiableList(
            list.mapNotNull { item ->
                val raw = if (item is Map<*, *>) item["value"] else item
                val value: Any = when (raw) {
                    is String, is Boolean -> raw
                    is Number -> Json.number(raw)
                    // An object of a list of objects. Json.parse gives read-only maps, and this keeps it read-only.
                    is Map<*, *> -> Collections.unmodifiableMap(raw)
                    else -> return@mapNotNull null
                }
                OptionItem(value, (item as? Map<*, *>)?.get("label") as? String)
            },
        )
    }
}

/**
 * The options of a preference with an options function: in [PreferenceDefinition.options] of `definitions()`, and the
 * answer of `options(key)`.
 */
public data class Options(
    /** The values a write may set now, with their labels. For a list, each item must be one of them. */
    val items: List<OptionItem>,
    /** Where the list comes from. [FunctionSource.SHIPPED] is the fallback of the app's `prefbase.json`. */
    val source: FunctionSource,
    /** When the function made the list, in milliseconds since the epoch. Null for a fallback list. */
    val fetchedAt: Long?,
    /** True when `items` is a fallback list (the server's or `prefbase.json`'s), not a function's result. */
    val fallback: Boolean,
    /**
     * True when the list may be out of date: the server marked it stale (past its TTL, or its last run failed), or the
     * SDK could not reach the server and answers from a stored copy or from `prefbase.json`.
     */
    val stale: Boolean,
) {
    internal companion object {
        /** The server's `{ items, source, fetchedAt, stale }`, or null when it is not that shape. */
        fun fromJson(o: Any?): Options? {
            if (o !is Map<*, *>) return null
            val items = o["items"] as? List<*> ?: return null
            if (o["source"] !is String) return null
            val fetchedAt = (o["fetchedAt"] as? Number)?.toLong()
            // The server sends a fetch time only with a function's result. Without one, the list is the fallback.
            return Options(OptionItem.itemsOf(items),FunctionSource.of(o["source"]), fetchedAt, fetchedAt == null, o["stale"] == true)
        }
    }
}

/**
 * One segment, as `get`, `set`, `unset`, `reset` and `update` return it. The maps are read-only. A value is a plain
 * JSON value: `null`, `Boolean`, `String`, `Long`, `Double`, `List<Any?>` or `Map<String, Any?>`.
 */
public data class SegmentState(
    val values: Map<String, Any?>,
    val sources: Map<String, Source>,
    val meta: Map<String, PreferenceMeta>,
    /** The revision of the segment. The ETag covers it, so a 304 means this revision is still the current one. */
    val revision: Long,
    /** True when the SDK could not reach the server and answers from a stored copy or from `prefbase.json`. */
    val stale: Boolean,
) {
    public fun string(key: String): String? = values[key] as? String

    public fun long(key: String): Long? = values[key] as? Long

    public fun int(key: String): Int? = long(key)?.takeIf { it >= Int.MIN_VALUE && it <= Int.MAX_VALUE }?.toInt()

    public fun double(key: String): Double? = (values[key] as? Number)?.toDouble()

    public fun boolean(key: String): Boolean? = values[key] as? Boolean

    @Suppress("UNCHECKED_CAST")
    public fun list(key: String): List<Any?>? = values[key] as? List<Any?>

    @Suppress("UNCHECKED_CAST")
    public fun map(key: String): Map<String, Any?>? = values[key] as? Map<String, Any?>
}

/** The answer of `explain`: why a key has its value. */
public data class Explanation(
    /** The key as asked. */
    val key: String,
    val state: String,
    val type: String,
    val default: Any?,
    val stored: Any?,
    val storedValid: Boolean?,
    val value: Any?,
    /** `user`, `project` or `default`. */
    val source: String,
    /** Set when `key` is an old key that a rename left behind: the current key. The rest explains that preference. */
    val aliasOf: String?,
    /** Only for a preference with functions: where each function's served result comes from, its age and its last error. */
    val functions: FunctionsExplanation? = null,
) {
    internal companion object {
        fun fromJson(body: Any?): Explanation? {
            if (body !is Map<*, *>) return null
            val key = body["key"] as? String ?: return null
            val functions = body["functions"] as? Map<*, *>
            return Explanation(
                key = key,
                state = body["state"] as? String ?: "",
                type = body["type"] as? String ?: "",
                default = body["default"],
                stored = body["stored"],
                storedValid = body["stored_valid"] as? Boolean,
                value = body["value"],
                source = body["source"] as? String ?: "",
                aliasOf = body["alias_of"] as? String,
                functions = functions?.let { FunctionsExplanation(FunctionExplanation.fromJson(it["options"]), FunctionExplanation.fromJson(it["default"])) },
            )
        }
    }
}

/** The functions of a preference in an [Explanation]. Each is null when the preference has no function of that kind. */
public data class FunctionsExplanation(val options: FunctionExplanation?, val default: FunctionExplanation?)

/** One function in an [Explanation]. */
public data class FunctionExplanation(
    val source: FunctionSource,
    /** When the served result was made, in milliseconds since the epoch. Null while the fallback is served. */
    val fetchedAt: Long?,
    /** How old the served result is, in milliseconds. Null while the fallback is served. */
    val ageMs: Long?,
    /** The result is past its TTL, or its last run failed. */
    val stale: Boolean,
    /** The code of the last failed run, such as `timeout`, or null. */
    val error: String?,
) {
    internal companion object {
        fun fromJson(f: Any?): FunctionExplanation? {
            if (f !is Map<*, *>) return null
            return FunctionExplanation(
                source = FunctionSource.of(f["source"]),
                fetchedAt = (f["fetchedAt"] as? Number)?.toLong(),
                ageMs = (f["ageMs"] as? Number)?.toLong(),
                stale = f["stale"] == true,
                error = f["error"] as? String,
            )
        }
    }
}

/** One named field of an object element. */
public data class Field(val type: String, val required: Boolean)

/** What a list item or a map value is: a scalar type, or `object` with named scalar fields. */
public data class Element(val type: String, val fields: Map<String, Field>?)

/** The rules of a value. `enum`, `min`, `max`, `pattern` and `maxLength` apply to a scalar, or to each item of a list or map of scalars. */
public data class Constraints(
    val enum: List<Any?>? = null,
    val min: Double? = null,
    val max: Double? = null,
    /** A regular expression. It is not anchored: write `^...$` to match the whole string. */
    val pattern: String? = null,
    /** The longest string, in Unicode code points. */
    val maxLength: Long? = null,
    val maxItems: Long? = null,
)

/** One preference: of the `prefbase.json` the app ships, or of `definitions()`. */
public data class PreferenceDefinition(
    val key: String,
    /** `int`, `double`, `string`, `bool`, `list`, `map` or `function`. The SDK does not check a type it does not know. */
    val type: String,
    val element: Element? = null,
    val nullable: Boolean = false,
    /** The value the app uses when it cannot reach the server, and when the server sends a value that does not fit. */
    val default: Any? = null,
    /** False when the file gives no `default`. Then the SDK has no fallback value for this key. */
    val hasDefault: Boolean = true,
    val constraints: Constraints? = null,
    /** `public` or `deprecated` in `definitions()`. A `prefbase.json` may leave it out. */
    val state: String? = null,
    val version: Long? = null,
    val description: String? = null,
    val deprecated: Deprecation? = null,
    /** Only for a preference with an options function: the options on offer, as `definitions()` sends them. */
    val options: Options? = null,
    /**
     * Only in a `prefbase.json` ([Definitions.parse]): the list that `options(key)` gives when the server and the copy
     * on disk are both gone. It is `functions.options.fallback` (what `prefbase export` writes), else `options.items`
     * (a saved `GET /definitions`). The SDK never reads a function's source, and never checks a value against this list.
     */
    val optionsFallback: List<OptionItem>? = null,
)

public data class SegmentDefinition(
    val key: String,
    /** `user` or `project`. */
    val scope: String,
    val preferences: List<PreferenceDefinition>,
)

/**
 * The published definitions of a project. It is the answer of `definitions()`, and the shape of the `prefbase.json`
 * an app ships (which adds `project`). Read a `prefbase.json` with [Definitions.parse].
 */
public data class Definitions(
    val project: String?,
    val definitionVersion: Long,
    val segments: List<SegmentDefinition>,
) {
    public companion object {
        /**
         * Reads a `prefbase.json`, such as the text of an Android asset. It throws `IllegalArgumentException` for
         * text that is not shaped like one. The message does not repeat the text.
         */
        @JvmStatic
        public fun parse(json: String): Definitions {
            val tree = try {
                Json.parse(json)
            } catch (e: IllegalArgumentException) {
                bad("it is not JSON")
            }
            return fromJson(tree, shipped = true) { problem -> bad(problem) }
        }

        private fun bad(problem: String): Nothing =
            throw IllegalArgumentException("prefbase: the definition is not a prefbase.json: $problem")

        /** `shipped`: the body is a `prefbase.json`, so each preference also gets its `optionsFallback`. */
        internal fun fromJson(body: Any?, shipped: Boolean, fail: (String) -> Nothing): Definitions {
            if (body !is Map<*, *> || body["segments"] !is List<*>) fail("it needs a segments list")
            val version = body["definition_version"] as? Number ?: fail("it needs a definition_version number")
            val segments = (body["segments"] as List<*>).mapIndexed { i, segment ->
                if (segment !is Map<*, *> || segment["key"] !is String || segment["preferences"] !is List<*>) {
                    fail("segments[$i] needs a key and a preferences list")
                }
                val prefs = (segment["preferences"] as List<*>).mapIndexed { j, pref ->
                    if (pref !is Map<*, *> || pref["key"] !is String || pref["type"] !is String) {
                        fail("segments[$i].preferences[$j] needs a key and a type")
                    }
                    preference(pref, shipped)
                }
                SegmentDefinition(segment["key"] as String, segment["scope"] as? String ?: "user", readOnly(prefs))
            }
            return Definitions(body["project"] as? String, version.toLong(), readOnly(segments))
        }

        private fun preference(p: Map<*, *>, shipped: Boolean): PreferenceDefinition = PreferenceDefinition(
            key = p["key"] as String,
            type = p["type"] as String,
            element = element(p["element"]),
            nullable = p["nullable"] == true,
            default = p["default"],
            hasDefault = p.containsKey("default"),
            constraints = constraints(p["constraints"]),
            state = p["state"] as? String,
            version = (p["version"] as? Number)?.toLong(),
            description = p["description"] as? String,
            deprecated = deprecation(p["deprecated"]),
            options = Options.fromJson(p["options"]),
            optionsFallback = if (shipped) optionsFallback(p) else null,
        )

        /** `functions.options.fallback`, else `options.items`, else null. */
        private fun optionsFallback(p: Map<*, *>): List<OptionItem>? {
            val fromFunction = ((p["functions"] as? Map<*, *>)?.get("options") as? Map<*, *>)?.get("fallback") as? List<*>
            val list = fromFunction ?: (p["options"] as? Map<*, *>)?.get("items") as? List<*> ?: return null
            return OptionItem.itemsOf(list)
        }

        /** An element the SDK cannot read is null, and then it is not checked. */
        private fun element(e: Any?): Element? {
            if (e !is Map<*, *>) return null
            val type = e["type"] as? String ?: return null
            val fields = (e["fields"] as? Map<*, *>)?.entries?.mapNotNull { (name, field) ->
                val f = field as? Map<*, *> ?: return@mapNotNull null
                val fieldType = f["type"] as? String ?: return@mapNotNull null
                (name as String) to Field(fieldType, f["required"] == true)
            }?.toMap()
            return Element(type, fields?.let { Collections.unmodifiableMap(it) })
        }

        private fun constraints(c: Any?): Constraints? {
            if (c !is Map<*, *>) return null
            return Constraints(
                enum = c["enum"] as? List<*>,
                min = (c["min"] as? Number)?.toDouble(),
                max = (c["max"] as? Number)?.toDouble(),
                pattern = c["pattern"] as? String,
                maxLength = (c["maxLength"] as? Number)?.toLong(),
                maxItems = (c["maxItems"] as? Number)?.toLong(),
            )
        }

        internal fun deprecation(d: Any?): Deprecation? {
            if (d !is Map<*, *>) return null
            return Deprecation(
                since = (d["since"] as? Number)?.toLong() ?: 0L,
                sunset = (d["sunset"] as? Number)?.toLong(),
                replacedBy = d["replacedBy"] as? String,
            )
        }

        private fun <T> readOnly(list: List<T>): List<T> = Collections.unmodifiableList(list)
    }
}

/** A segment as the server sent it, before the SDK checks it against the app's `prefbase.json`. Memory and disk keep this. */
internal class RawState(
    val values: Map<String, Any?>,
    val sources: Map<String, String>,
    /** The server's `meta`, as JSON. */
    val meta: Map<String, Any?>,
    val revision: Long,
) {
    fun toJson(): Map<String, Any?> = linkedMapOf("values" to values, "sources" to sources, "meta" to meta, "revision" to revision)

    companion object {
        /** The body as a segment when it has the shape of one, and null otherwise (an HTML page, an error body). */
        @Suppress("UNCHECKED_CAST")
        fun parse(body: Any?): RawState? {
            if (body !is Map<*, *>) return null
            val values = body["values"] as? Map<String, Any?> ?: return null
            val sources = body["sources"] as? Map<String, Any?> ?: return null
            val meta = body["meta"] as? Map<String, Any?> ?: return null
            val revision = body["revision"] as? Long ?: return null
            if (!sources.values.all { it is String }) return null
            return RawState(values, sources as Map<String, String>, meta, revision)
        }
    }
}
