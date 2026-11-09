package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/** A preference from the JSON of its definition, as a `prefbase.json` holds it. */
private fun def(json: String): PreferenceDefinition =
    Definitions.parse("{\"definition_version\":1,\"segments\":[{\"key\":\"s\",\"preferences\":[{\"key\":\"k\",$json}]}]}").segments[0].preferences[0]

private const val PERSON_JSON = "\"element\":{\"type\":\"object\",\"fields\":{\"name\":{\"type\":\"string\",\"required\":true},\"age\":{\"type\":\"int\"}}}"

class ValidatorTest {
    /** [name, definition, value as JSON, does it fit]. The same table as the Node SDK's, which checks it against the server's validator. */
    private val cases: List<List<Any>> = listOf(
        listOf("int: a whole number", "\"type\":\"int\",\"default\":1", "5", true),
        listOf("int: 2.5", "\"type\":\"int\",\"default\":1", "2.5", false),
        listOf("int: 2.0 is whole, as in JavaScript", "\"type\":\"int\",\"default\":1", "2.0", true),
        listOf("int: a string", "\"type\":\"int\",\"default\":1", "\"5\"", false),
        listOf("int: a boolean", "\"type\":\"int\",\"default\":1", "true", false),
        listOf("int: past the safe range", "\"type\":\"int\",\"default\":1", "1e20", false),
        listOf("int: one past the safe range", "\"type\":\"int\",\"default\":1", "9007199254740993", false),
        listOf("int: null when not nullable", "\"type\":\"int\",\"default\":1", "null", false),
        listOf("int: null when nullable", "\"type\":\"int\",\"nullable\":true,\"default\":null", "null", true),
        listOf("int: below min", "\"type\":\"int\",\"default\":8,\"constraints\":{\"min\":8,\"max\":40}", "7", false),
        listOf("int: at min", "\"type\":\"int\",\"default\":8,\"constraints\":{\"min\":8,\"max\":40}", "8", true),
        listOf("int: at max", "\"type\":\"int\",\"default\":8,\"constraints\":{\"min\":8,\"max\":40}", "40", true),
        listOf("int: above max", "\"type\":\"int\",\"default\":8,\"constraints\":{\"min\":8,\"max\":40}", "41", false),
        listOf("int: enum member", "\"type\":\"int\",\"default\":1,\"constraints\":{\"enum\":[1,2,3]}", "2", true),
        listOf("int: not in enum", "\"type\":\"int\",\"default\":1,\"constraints\":{\"enum\":[1,2,3]}", "4", false),
        listOf("double: a fraction", "\"type\":\"double\",\"default\":1", "2.5", true),
        listOf("double: a whole number", "\"type\":\"double\",\"default\":1", "3", true),
        listOf("double: a string", "\"type\":\"double\",\"default\":1", "\"2.5\"", false),
        listOf("double: above max", "\"type\":\"double\",\"default\":0,\"constraints\":{\"max\":1.5}", "1.6", false),
        listOf("double: enum member", "\"type\":\"double\",\"default\":0.5,\"constraints\":{\"enum\":[0.5,1]}", "0.5", true),
        listOf("bool: true", "\"type\":\"bool\",\"default\":true", "false", true),
        listOf("bool: 0", "\"type\":\"bool\",\"default\":true", "0", false),
        listOf("bool: 1", "\"type\":\"bool\",\"default\":true", "1", false),
        listOf("bool: a string", "\"type\":\"bool\",\"default\":true", "\"true\"", false),
        listOf("string: a string", "\"type\":\"string\",\"default\":\"\"", "\"a\"", true),
        listOf("string: a number", "\"type\":\"string\",\"default\":\"\"", "1", false),
        listOf("string: null when not nullable", "\"type\":\"string\",\"default\":\"\"", "null", false),
        listOf("string: enum member", "\"type\":\"string\",\"default\":\"light\",\"constraints\":{\"enum\":[\"light\",\"dark\"]}", "\"dark\"", true),
        listOf("string: a new enum member", "\"type\":\"string\",\"default\":\"light\",\"constraints\":{\"enum\":[\"light\",\"dark\"]}", "\"system\"", false),
        listOf("string: at maxLength", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"maxLength\":3}", "\"abc\"", true),
        listOf("string: over maxLength", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"maxLength\":3}", "\"abcd\"", false),
        listOf("string: maxLength counts code points", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"maxLength\":1}", "\"\uD83D\uDE00\"", true),
        listOf("string: two code points over maxLength 1", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"maxLength\":1}", "\"\uD83D\uDE00\uD83D\uDE00\"", false),
        listOf("string: pattern match", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"pattern\":\"^[0-2][0-9]:[0-5][0-9]$\"}", "\"08:30\"", true),
        listOf("string: pattern mismatch", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"pattern\":\"^[0-2][0-9]:[0-5][0-9]$\"}", "\"8:30\"", false),
        listOf("string: a pattern is not anchored", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"pattern\":\"b\"}", "\"abc\"", true),
        listOf("string: pattern without maxLength caps the input", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"pattern\":\"^a+$\"}", "\"${"a".repeat(1025)}\"", false),
        listOf("string: pattern at the cap", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"pattern\":\"^a+$\"}", "\"${"a".repeat(1024)}\"", true),
        listOf("string: maxLength raises the pattern cap", "\"type\":\"string\",\"default\":\"\",\"constraints\":{\"pattern\":\"^a+$\",\"maxLength\":2000}", "\"${"a".repeat(1025)}\"", true),
        listOf("string: over the size cap", "\"type\":\"string\",\"default\":\"\"", "\"${"a".repeat(65 * 1024)}\"", false),
        listOf("list: empty", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[]", "[]", true),
        listOf("list: a string", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[]", "\"a\"", false),
        listOf("list: a wrong item", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[]", "[\"a\",1]", false),
        listOf("list: null item", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[]", "[\"a\",null]", false),
        listOf("list: null when not nullable", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[]", "null", false),
        listOf("list: null when nullable", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"nullable\":true,\"default\":null", "null", true),
        listOf("list: at maxItems", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[],\"constraints\":{\"maxItems\":2}", "[\"a\",\"b\"]", true),
        listOf("list: over maxItems", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[],\"constraints\":{\"maxItems\":2}", "[\"a\",\"b\",\"c\"]", false),
        listOf("list: item enum", "\"type\":\"list\",\"element\":{\"type\":\"string\"},\"default\":[],\"constraints\":{\"enum\":[\"a\",\"b\"]}", "[\"a\",\"c\"]", false),
        listOf("list: item range", "\"type\":\"list\",\"element\":{\"type\":\"int\"},\"default\":[],\"constraints\":{\"min\":1}", "[1,0]", false),
        listOf("list of objects: a valid item", "\"type\":\"list\",$PERSON_JSON,\"default\":[]", "[{\"name\":\"a\"},{\"name\":\"b\",\"age\":3}]", true),
        listOf("list of objects: a missing required field", "\"type\":\"list\",$PERSON_JSON,\"default\":[]", "[{\"age\":3}]", false),
        listOf("list of objects: an unknown field", "\"type\":\"list\",$PERSON_JSON,\"default\":[]", "[{\"name\":\"a\",\"extra\":1}]", false),
        listOf("list of objects: a null optional field", "\"type\":\"list\",$PERSON_JSON,\"default\":[]", "[{\"name\":\"a\",\"age\":null}]", false),
        listOf("list of objects: a wrong field type", "\"type\":\"list\",$PERSON_JSON,\"default\":[]", "[{\"name\":\"a\",\"age\":2.5}]", false),
        listOf("list of objects: a scalar item", "\"type\":\"list\",$PERSON_JSON,\"default\":[]", "[\"a\"]", false),
        listOf("list of objects: an array item", "\"type\":\"list\",$PERSON_JSON,\"default\":[]", "[[]]", false),
        listOf("map: empty", "\"type\":\"map\",\"element\":{\"type\":\"int\"},\"default\":{}", "{}", true),
        listOf("map: valid entries", "\"type\":\"map\",\"element\":{\"type\":\"int\"},\"default\":{}", "{\"a\":1,\"b\":2}", true),
        listOf("map: a wrong entry", "\"type\":\"map\",\"element\":{\"type\":\"int\"},\"default\":{}", "{\"a\":\"x\"}", false),
        listOf("map: a list", "\"type\":\"map\",\"element\":{\"type\":\"int\"},\"default\":{}", "[]", false),
        listOf("map: over maxItems", "\"type\":\"map\",\"element\":{\"type\":\"int\"},\"default\":{},\"constraints\":{\"maxItems\":1}", "{\"a\":1,\"b\":2}", false),
        listOf("map of objects: a valid entry", "\"type\":\"map\",$PERSON_JSON,\"default\":{}", "{\"x\":{\"name\":\"a\"}}", true),
        listOf("map of objects: a bad entry", "\"type\":\"map\",$PERSON_JSON,\"default\":{}", "{\"x\":{\"age\":1}}", false),
    )

    @Test
    fun checksEveryCaseAsTheServerDoes() {
        val wrong = cases.filter { (_, definition, value, fits) -> (Validator.check(def(definition as String), Json.parse(value as String)) == null) != fits }
        assertEquals(emptyList<String>(), wrong.map { it[0] })
    }

    @Test
    fun refusesANumberThatIsNotFinite() {
        val double = def("\"type\":\"double\",\"default\":1")
        assertNotNull(Validator.check(double, Double.NaN))
        assertNotNull(Validator.check(double, Double.POSITIVE_INFINITY))
    }

    @Test
    fun neverRepeatsTheValueOrAMapKeyInItsReason() {
        assertFalse(Validator.check(def("\"type\":\"string\",\"default\":\"\",\"constraints\":{\"enum\":[\"a\"]}"), "a-secret-value")!!.contains("a-secret-value"))
        assertFalse(Validator.check(def("\"type\":\"map\",\"element\":{\"type\":\"int\"},\"default\":{}"), mapOf("alice@example.com" to "x"))!!.contains("alice"))
        assertFalse(Validator.check(def("\"type\":\"list\",$PERSON_JSON,\"default\":[]"), listOf(mapOf("name" to "a", "bob@example.com" to 1)))!!.contains("bob"))
    }

    @Test
    fun passesAFunctionPreferenceAndATypeItDoesNotKnow() {
        assertNull(Validator.check(def("\"type\":\"function\",\"default\":null"), 42L))
        assertNull(Validator.check(def("\"type\":\"color\",\"default\":\"\""), mapOf("any" to "thing")))
    }

    @Test
    fun passesAListWhoseElementItCannotReadButStillNeedsAList() {
        val pref = def("\"type\":\"list\",\"element\":{\"type\":\"quaternion\"},\"default\":[]")
        assertNull(Validator.check(pref, listOf(1L, "a")))
        assertNotNull(Validator.check(pref, "a"))
    }

    @Test
    fun skipsAPatternThatDoesNotCompile() {
        assertNull(Validator.check(def("\"type\":\"string\",\"default\":\"\",\"constraints\":{\"pattern\":\"(\"}"), "anything"))
    }
}

class JsonTest {
    @Test
    fun readsNumbersAsJavaScriptDoes() {
        assertEquals(listOf(2L, 2.5, 2L, 0L, 9007199254740991L, 9.007199254740992E15, 1e20), Json.parse("[2, 2.5, 2.0, -0, 9007199254740991, 9007199254740993, 1e20]"))
    }

    @Test
    fun writesJsonThatReadsBackTheSame() {
        val value = mapOf("a" to listOf(1, 2.5, 18.0, null, true, "x\"y\\z\n\u0001\uD83D\uDE00"), "b" to emptyMap<String, Any?>(), "c" to 1e20)
        assertEquals("{\"a\":[1,2.5,18,null,true,\"x\\\"y\\\\z\\n\\u0001\uD83D\uDE00\"],\"b\":{},\"c\":1.0E20}", Json.write(value))
        assertEquals(Json.parse(Json.write(value)), Json.parse("{\"a\":[1,2.5,18,null,true,\"x\\\"y\\\\z\\n\\u0001\uD83D\uDE00\"],\"b\":{},\"c\":1e20}"))
        assertEquals("\"\\ud800\"", Json.write("\uD800"))
    }

    @Test
    fun refusesTextThatIsNotJson() {
        for (text in listOf("", "{", "{\"a\":1} x", "this is not json")) assertThrows<IllegalArgumentException> { Json.parse(text) }
    }

    @Test
    fun encodesAPathPartAsEncodeUriComponent() {
        assertEquals("team%2Fa%20b%40example.com%3F%C3%A9", encodePathPart("team/a b@example.com?é"))
        assertEquals("a%00b", encodePathPart("a\u0000b"))
        assertEquals("AZaz09-_.!~*'()", encodePathPart("AZaz09-_.!~*'()"))
        assertEquals("%2B%25%23%26%3D", encodePathPart("+%#&="))
    }
}
