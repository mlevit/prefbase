import datetime
import json
import unittest
from typing import Any, Dict

from helpers import CollectLogger, WorldCase, find_preference, shipped_from

import prefbase
from prefbase._http import Response


class ShippedDefinitionTest(WorldCase):
    """Every value is checked against the definition the app shipped."""

    def old_app(self) -> Any:
        """The app shipped prefbase.json before the server changed. Then the server stores a value the app cannot understand."""
        server = self.server()
        definition = shipped_from(server)
        logger = CollectLogger()
        segment = self.client(server, definition=definition, logger=logger).user("u1").segment("settings")
        return server, definition, logger, segment

    def test_replaces_a_new_enum_member_with_the_apps_default_marks_it_incompatible_and_warns_once(self) -> None:
        server, _, logger, segment = self.old_app()
        # The server widens the enum and the user picks the new member.
        theme = find_preference(server, "settings", "theme")
        theme["def"] = {**theme["def"], "constraints": {"enum": ["light", "dark", "system"]}}
        server.set_stored("settings", "u1", "theme", "system")
        server.set_stored("settings", "u1", "font_size", 22)

        state = segment.get_all()
        self.assertEqual(state.values["theme"], "light")
        self.assertEqual(state.sources["theme"], "incompatible")
        # The other keys are not touched.
        self.assertEqual(state.values["font_size"], 22)
        self.assertEqual(state.sources["font_size"], "user")
        self.assertFalse(state.stale)

        again = segment.get_all()
        self.assertEqual(again.sources["theme"], "incompatible")
        self.assertEqual(len(logger.lines), 1)
        self.assertIn("settings.theme", logger.lines[0])
        self.assertNotIn("system", logger.lines[0])

    def test_replaces_a_null_for_a_key_the_app_does_not_allow_to_be_null(self) -> None:
        server, _, _, segment = self.old_app()
        size = find_preference(server, "settings", "font_size")
        size["def"] = {**size["def"], "nullable": True}
        server.set_stored("settings", "u1", "font_size", None)

        state = segment.get_all()
        self.assertEqual(state.values["font_size"], 14)
        self.assertEqual(state.sources["font_size"], "incompatible")

    def test_replaces_2_5_where_the_app_expects_an_int(self) -> None:
        server, _, _, segment = self.old_app()
        find_preference(server, "settings", "font_size")["def"] = {"type": "double", "default": 14}
        server.set_stored("settings", "u1", "font_size", 2.5)

        state = segment.get_all()
        self.assertEqual(state.values["font_size"], 14)
        self.assertEqual(state.sources["font_size"], "incompatible")

    def test_replaces_a_changed_list_item_a_bigger_list_and_a_wider_range(self) -> None:
        server, _, _, segment = self.old_app()
        find_preference(server, "settings", "tags")["def"] = {"type": "list", "element": {"type": "string"}, "default": [], "constraints": {"maxItems": 9}}
        find_preference(server, "settings", "font_size")["def"] = {"type": "int", "default": 14, "constraints": {"min": 1, "max": 99}}
        find_preference(server, "settings", "children")["def"] = {
            "type": "list",
            "element": {"type": "object", "fields": {"name": {"type": "string", "required": True}, "age": {"type": "int"}, "email": {"type": "string"}}},
            "default": [],
        }
        server.set_stored("settings", "u1", "tags", ["a", "b", "c", "d", "e", "f"])
        server.set_stored("settings", "u1", "font_size", 60)
        server.set_stored("settings", "u1", "children", [{"name": "Ann", "email": "ann@example.com"}])

        state = segment.get_all()
        for key in ("tags", "font_size", "children"):
            self.assertEqual(state.sources[key], "incompatible", key)
        self.assertEqual((state.values["tags"], state.values["font_size"], state.values["children"]), ([], 14, []))

    def test_covers_a_value_that_was_fine_when_the_server_sent_it_and_is_stored_on_disk(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        # A client without a definition, as if the app had shipped none, saves the value "system".
        definition = shipped_from(server)
        theme = find_preference(server, "settings", "theme")
        theme["def"] = {**theme["def"], "constraints": {"enum": ["light", "dark", "system"]}}
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").set({"theme": "system"})
        server.stop()

        logger = CollectLogger()
        state = self.client(server, cache_dir=cache_dir, definition=definition, logger=logger).user("u1").segment("settings").get_all()
        self.assertTrue(state.stale)
        self.assertEqual(state.values["theme"], "light")
        self.assertEqual(state.sources["theme"], "incompatible")
        self.assertEqual(len([l for l in logger.lines if "settings.theme" in l]), 1)

    def test_covers_a_write_response_too(self) -> None:
        server, _, _, segment = self.old_app()
        theme = find_preference(server, "settings", "theme")
        theme["def"] = {**theme["def"], "constraints": {"enum": ["light", "dark", "system"]}}
        server.set_stored("settings", "u1", "theme", "system")
        state = segment.set({"font_size": 18})
        self.assertEqual((state.values["theme"], state.values["font_size"]), ("light", 18))
        self.assertEqual(state.sources["theme"], "incompatible")

    def test_passes_a_key_the_app_does_not_know_through_unchanged(self) -> None:
        server, _, _, segment = self.old_app()
        server.segments[0]["preferences"].append({"key": "accent", "def": {"type": "string", "default": "blue"}})
        server.set_stored("settings", "u1", "accent", "green")
        state = segment.get_all()
        self.assertEqual(state.values["accent"], "green")
        self.assertEqual(state.sources["accent"], "user")

    def test_gives_a_key_the_app_lists_but_the_server_no_longer_sends_the_apps_own_default(self) -> None:
        server, _, _, segment = self.old_app()
        find_preference(server, "settings", "notifications")["state"] = "retired"
        state = segment.get_all()
        self.assertEqual(state.values["notifications"], True)
        self.assertEqual(state.sources["notifications"], "default")

    def test_does_nothing_without_a_definition_the_servers_values_pass_through(self) -> None:
        server = self.server()
        server.set_stored("settings", "u1", "font_size", 22)
        state = self.client(server).user("u1").segment("settings").get_all()
        self.assertEqual((state.values["font_size"], state.sources["font_size"]), (22, "user"))

    def test_rejects_a_prefbase_json_that_is_not_shaped_like_one_without_repeating_it(self) -> None:
        def create(definition: Any) -> None:
            prefbase.Prefbase(url="http://127.0.0.1:1", token="pbp_x", project="demo", definition=definition)

        with self.assertRaisesRegex(ValueError, "segments"):
            create({})
        with self.assertRaisesRegex(ValueError, "definition_version"):
            create({"definition_version": "1", "segments": []})
        with self.assertRaisesRegex(ValueError, r"segments\[0\]\.preferences\[0\]"):
            create({"definition_version": 1, "segments": [{"key": "s", "preferences": [{"key": "a"}]}]})
        create({"definition_version": 1, "segments": []})

    def test_a_malformed_constraint_in_the_shipped_file_never_breaks_a_read(self) -> None:
        server = self.server()
        definition = shipped_from(server)
        definition["segments"][0]["preferences"][1]["constraints"] = {"min": "eight", "max": [40]}
        state = self.client(server, definition=definition).user("u1").segment("settings").get_all()
        self.assertEqual(state.values["font_size"], 14)


class DeprecationAndVersionTest(WorldCase):
    def test_logs_one_warning_per_deprecated_key_with_the_sunset_date_and_the_replacement(self) -> None:
        clock = self.clock()
        server = self.server()
        logger = CollectLogger()
        pref = find_preference(server, "settings", "theme")
        pref["state"] = "deprecated"
        pref["deprecated"] = {
            "since": int(datetime.datetime(2026, 11, 1, tzinfo=datetime.timezone.utc).timestamp() * 1000),
            "sunset": int(datetime.datetime(2027, 1, 31, tzinfo=datetime.timezone.utc).timestamp() * 1000),
            "replacedBy": "settings/appearance",
        }

        segment = self.client(server, logger=logger, ttl=1.0).user("u1").segment("settings")
        first = segment.get_all()
        self.assertEqual(first.meta["theme"]["deprecated"]["replacedBy"], "settings/appearance")
        clock.advance(1.001)
        segment.get_all()
        self.client(server, logger=logger).user("u2").segment("settings").get_all()

        self.assertEqual(logger.lines, ["prefbase: settings.theme is deprecated (sunset 2027-01-31, use settings/appearance)"])

    def test_warns_once_per_key_and_says_nothing_for_a_preference_that_is_not_deprecated(self) -> None:
        server = self.server()
        logger = CollectLogger()
        for key in ("theme", "font_size"):
            find_preference(server, "settings", key)["state"] = "deprecated"
        self.client(server, logger=logger).user("u1").segment("settings").get_all()
        self.assertEqual(sorted(line.split(" ")[1] for line in logger.lines), ["settings.font_size", "settings.theme"])

    def test_logs_once_that_prefbase_json_is_behind_when_the_servers_definition_version_is_higher(self) -> None:
        server = self.server()
        logger = CollectLogger()
        definition = shipped_from(server)
        server.definition_version = 4
        client = self.client(server, definition=definition, logger=logger)
        client.definitions()
        client.definitions()
        self.assertEqual(len(logger.lines), 1)
        self.assertIn("definition version 4", logger.lines[0])
        self.assertIn("prefbase.json is at 1", logger.lines[0])

    def test_logs_nothing_when_the_version_is_the_same_or_when_the_app_ships_no_prefbase_json(self) -> None:
        server = self.server()
        logger = CollectLogger()
        self.client(server, definition=shipped_from(server), logger=logger).definitions()
        self.client(server, logger=logger).definitions()
        self.assertEqual(logger.lines, [])

    def test_carries_alias_of_in_meta(self) -> None:
        # A rename leaves the old key behind with the value of the new one: meta[old].alias_of names the new key.
        body: Dict[str, Any] = {
            "values": {"colour": "dark", "theme": "dark"},
            "sources": {"colour": "user", "theme": "user"},
            "meta": {"colour": {"alias_of": "theme"}},
            "revision": 2,
        }
        client = prefbase.Prefbase(
            url="http://127.0.0.1:1",
            token="pbp_x",
            project="demo",
            transport=lambda *args: Response(200, {}, json.dumps(body).encode("utf-8")),
        )
        state = client.user("u1").segment("prefs").get_all()
        self.assertEqual(state.meta, {"colour": {"alias_of": "theme"}})
        self.assertEqual(state.values["colour"], state.values["theme"])


if __name__ == "__main__":
    unittest.main()
