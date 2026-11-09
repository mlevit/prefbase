package dev.prefbase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every value is checked against the definition the app shipped (`prefbase.json`). */
class ShippedTest : SdkTest() {
    /** The app shipped `prefbase.json` before the server changed. Then the server stores a value the app cannot understand. */
    private fun oldApp(): Triple<FakeServer, Lines, PrefbaseSegment> {
        val server = server()
        val lines = Lines()
        val segment = client(server, definition = server.shipped(), logger = lines).user("u1").segment("settings")
        return Triple(server, lines, segment)
    }

    @Test
    fun replacesAWidenedEnumMemberWithTheAppsDefaultMarksItIncompatibleAndWarnsOnce() {
        val (server, lines, segment) = oldApp()
        // The server widens the enum and the user picks the new member.
        val theme = server.find("settings", "theme")
        theme.def = theme.def.copy(constraints = Constraints(enum = listOf("light", "dark", "system")))
        server.setStored("settings", "u1", "theme", "system")
        server.setStored("settings", "u1", "fontSize", 22L)

        val state = segment.get()
        assertEquals("light", state.string("theme"))
        assertEquals(Source.INCOMPATIBLE, state.sources["theme"])
        // The other keys are not touched.
        assertEquals(22L, state.long("fontSize"))
        assertEquals(Source.USER, state.sources["fontSize"])
        assertFalse(state.stale)

        assertEquals(Source.INCOMPATIBLE, segment.refresh()?.sources?.get("theme"))
        assertEquals(1, lines.lines.size)
        assertTrue(lines.lines[0].contains("settings.theme"))
        assertFalse(lines.lines[0].contains("system"))
    }

    @Test
    fun replacesANullForAKeyTheAppDoesNotAllowToBeNull() {
        val (server, _, segment) = oldApp()
        val size = server.find("settings", "fontSize")
        size.def = size.def.copy(nullable = true)
        server.setStored("settings", "u1", "fontSize", null)
        val state = segment.get()
        assertEquals(14L, state.long("fontSize"))
        assertEquals(Source.INCOMPATIBLE, state.sources["fontSize"])
    }

    @Test
    fun replaces2Point5WhereTheAppExpectsAnInt() {
        val (server, _, segment) = oldApp()
        server.find("settings", "fontSize").def = PreferenceDefinition(key = "fontSize", type = "double", default = 14L)
        server.setStored("settings", "u1", "fontSize", 2.5)
        val state = segment.get()
        assertEquals(14L, state.long("fontSize"))
        assertEquals(Source.INCOMPATIBLE, state.sources["fontSize"])
    }

    @Test
    fun replacesAChangedListItemABiggerListAndAWiderRange() {
        val (server, _, segment) = oldApp()
        server.find("settings", "tags").def = PreferenceDefinition(key = "tags", type = "list", element = Element("string", null), default = emptyList<Any?>(), constraints = Constraints(maxItems = 9))
        server.find("settings", "fontSize").def = PreferenceDefinition(key = "fontSize", type = "int", default = 14L, constraints = Constraints(min = 1.0, max = 99.0))
        server.find("settings", "children").def = PreferenceDefinition(
            key = "children",
            type = "list",
            element = Element("object", mapOf("name" to Field("string", true), "age" to Field("int", false), "email" to Field("string", false))),
            default = emptyList<Any?>(),
        )
        server.setStored("settings", "u1", "tags", listOf("a", "b", "c", "d", "e", "f"))
        server.setStored("settings", "u1", "fontSize", 60L)
        server.setStored("settings", "u1", "children", listOf(mapOf("name" to "Ann", "email" to "ann@example.com")))
        val state = segment.get()
        assertEquals(listOf(Source.INCOMPATIBLE, Source.INCOMPATIBLE, Source.INCOMPATIBLE), listOf("tags", "fontSize", "children").map { state.sources[it] })
        assertEquals(listOf<Any?>(emptyList<Any?>(), 14L, emptyList<Any?>()), listOf("tags", "fontSize", "children").map { state.values[it] })
    }

    @Test
    fun coversAValueThatWasFineWhenTheServerSentItAndIsStoredOnDisk() {
        val server = server()
        val cacheDir = dir()
        val definition = server.shipped()
        val theme = server.find("settings", "theme")
        theme.def = theme.def.copy(constraints = Constraints(enum = listOf("light", "dark", "system")))
        // A client without a definition, as if the app had shipped none, saves the value "system".
        client(server, cacheDir = cacheDir).user("u1").segment("settings").set(mapOf("theme" to "system"))
        server.stop()

        val lines = Lines()
        val state = client(server, cacheDir = cacheDir, definition = definition, logger = lines).user("u1").segment("settings").get()
        assertTrue(state.stale)
        assertEquals("light", state.string("theme"))
        assertEquals(Source.INCOMPATIBLE, state.sources["theme"])
        assertEquals(1, lines.lines.count { it.contains("settings.theme") })
    }

    @Test
    fun coversCachedAsWell() {
        val server = server()
        val cacheDir = dir()
        val definition = server.shipped()
        server.setStored("settings", "u1", "fontSize", 20L)
        val theme = server.find("settings", "theme")
        theme.def = theme.def.copy(constraints = Constraints(enum = listOf("light", "dark", "system")))
        server.setStored("settings", "u1", "theme", "system")
        client(server, cacheDir = cacheDir).user("u1").segment("settings").get()

        val state = client(server, cacheDir = cacheDir, definition = definition).user("u1").segment("settings").cached()
        assertEquals("light" to 20L, state?.string("theme") to state?.long("fontSize"))
        assertEquals(Source.INCOMPATIBLE to Source.USER, state?.sources?.get("theme") to state?.sources?.get("fontSize"))
        assertEquals(true, state?.stale)
    }

    @Test
    fun coversAWriteAnswerToo() {
        val (server, _, segment) = oldApp()
        val theme = server.find("settings", "theme")
        theme.def = theme.def.copy(constraints = Constraints(enum = listOf("light", "dark", "system")))
        server.setStored("settings", "u1", "theme", "system")
        val state = segment.set(mapOf("fontSize" to 18))
        assertEquals("light" to 18L, state.string("theme") to state.long("fontSize"))
        assertEquals(Source.INCOMPATIBLE, state.sources["theme"])
    }

    @Test
    fun passesAKeyTheAppDoesNotKnowThroughUnchanged() {
        val (server, _, segment) = oldApp()
        server.segments[0].preferences.add(pref("accent", "string", "blue"))
        server.setStored("settings", "u1", "accent", "green")
        val state = segment.get()
        assertEquals("green", state.string("accent"))
        assertEquals(Source.USER, state.sources["accent"])
    }

    @Test
    fun givesAKeyTheAppListsButTheServerNoLongerSendsTheAppsOwnDefault() {
        val (server, _, segment) = oldApp()
        server.find("settings", "notifications").state = "retired"
        val state = segment.get()
        assertEquals(true, state.boolean("notifications"))
        assertEquals(Source.DEFAULT, state.sources["notifications"])
    }

    @Test
    fun doesNothingWithoutADefinition() {
        val server = server()
        server.setStored("settings", "u1", "fontSize", 22L)
        val state = client(server).user("u1").segment("settings").get()
        assertEquals(22L, state.long("fontSize"))
        assertEquals(Source.USER, state.sources["fontSize"])
    }

    @Test
    fun refusesAPrefbaseJsonThatIsNotShapedLikeOneWithoutRepeatingIt() {
        fun problem(text: String): String = assertThrows<IllegalArgumentException> { Definitions.parse(text) }.message!!
        assertTrue(problem("{}").contains("segments"))
        assertTrue(problem("{\"definition_version\":\"1\",\"segments\":[]}").contains("definition_version"))
        assertTrue(problem("{\"definition_version\":1,\"segments\":[{\"key\":\"s\",\"preferences\":[{\"key\":\"a\"}]}]}").contains("segments[0].preferences[0]"))
        assertFalse(problem("not json at all, secret-x").contains("secret-x"))
        assertEquals(0, Definitions.parse("{\"definition_version\":1,\"segments\":[]}").segments.size)
    }
}

class DeprecationTest : SdkTest() {
    @Test
    fun logsOneWarningPerDeprecatedKeyWithTheSunsetDateAndTheReplacement() {
        val clock = TestClock()
        val server = server()
        val lines = Lines()
        val theme = server.find("settings", "theme")
        theme.state = "deprecated"
        theme.deprecated = Deprecation(1_793_491_200_000L, 1_801_353_600_000L, "settings/appearance")

        val segment = client(server, logger = lines, ttlMillis = 1000, clock = clock).user("u1").segment("settings")
        val first = segment.get()
        assertEquals("settings/appearance", first.meta["theme"]?.deprecated?.replacedBy)
        clock.advance(1001)
        segment.get()
        client(server, logger = lines).user("u2").segment("settings").get()
        assertEquals(listOf("prefbase: settings.theme is deprecated (sunset 2027-01-31, use settings/appearance)"), lines.lines)
    }

    @Test
    fun warnsOncePerKeyAndSaysNothingForAPreferenceThatIsNotDeprecated() {
        val server = server()
        val lines = Lines()
        server.find("settings", "theme").state = "deprecated"
        server.find("settings", "fontSize").state = "deprecated"
        client(server, logger = lines).user("u1").segment("settings").get()
        assertEquals(listOf("settings.fontSize", "settings.theme"), lines.lines.map { it.split(" ")[1] }.sorted())
    }

    @Test
    fun logsOnceThatPrefbaseJsonIsBehindWhenTheServersDefinitionVersionIsHigher() {
        val server = server()
        val lines = Lines()
        val definition = server.shipped()
        server.definitionVersion = 4
        val c = client(server, definition = definition, logger = lines)
        c.definitions()
        c.definitions()
        assertEquals(1, lines.lines.size)
        assertTrue(lines.lines[0].contains("definition version 4"))
        assertTrue(lines.lines[0].contains("prefbase.json is at 1"))
    }

    @Test
    fun logsNothingWhenTheVersionIsTheSameOrWhenTheAppShipsNoPrefbaseJson() {
        val server = server()
        val lines = Lines()
        client(server, definition = server.shipped(), logger = lines).definitions()
        client(server, logger = lines).definitions()
        assertEquals(emptyList<String>(), lines.lines)
    }

    @Test
    fun carriesAliasOf() {
        val server = server()
        server.always(
            Behavior.Status(
                200,
                mapOf(
                    "values" to mapOf("colour" to "dark", "theme" to "dark"),
                    "sources" to mapOf("colour" to "user", "theme" to "user"),
                    "meta" to mapOf("theme" to mapOf("alias_of" to "colour")),
                    "revision" to 1,
                ),
            ),
        )
        val state = client(server).user("u1").segment("settings").get()
        assertEquals(PreferenceMeta(aliasOf = "colour"), state.meta["theme"])
        assertEquals(state.values["colour"], state.values["theme"])
    }
}
