"""The SDK against the real, built server (see real_server.py). It checks what a fake cannot: the server's own codes,
its ETag and 304, and its validation. Skipped, with the reason, when the server is not built."""

import unittest
from typing import Any, List, Mapping, Optional

from helpers import CollectLogger

import prefbase
from prefbase._http import Response, urllib_transport
from prefbase._warn import reset_warnings
from real_server import RealServer


class RealServerTest(unittest.TestCase):
    server: RealServer

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = RealServer()
        cls.addClassCleanup(cls.server.close)

    def setUp(self) -> None:
        reset_warnings()  # a warning is logged once per process, so each test starts without any
        self.addCleanup(reset_warnings)

    def client(self, token: Optional[str] = None, **options: Any) -> "prefbase.Prefbase":
        options.setdefault("logger", CollectLogger())
        return prefbase.Prefbase(url=self.server.url, token=token or self.server.rw_token, project="demo", **options)

    def test_reads_defaults_asks_with_the_etag_and_gets_a_304_from_the_real_server(self) -> None:
        statuses: List[int] = []

        def spy(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Response:
            response = urllib_transport(method, url, headers, body, timeout)
            statuses.append(response.status)
            return response

        segment = self.client(ttl=0, transport=spy).user("reader").segment("prefs")
        first = segment.get_all()
        self.assertEqual((first.values["theme"], first.values["font_size"], first.values["tags"], first.revision), ("light", 14, [], 0))
        self.assertEqual(first.sources["theme"], "default")
        self.assertFalse(first.stale)
        segment.get_all()
        self.assertEqual(statuses, [200, 304])

    def test_writes_reads_back_resets_and_checks_the_revision(self) -> None:
        segment = self.client().user("writer").segment("prefs")
        written = segment.set({"theme": "dark", "font_size": 18, "tags": ["a", "b"]})
        self.assertEqual((written.values["theme"], written.sources["theme"], written.revision), ("dark", "user", 1))
        self.assertEqual(segment.get_all().values["tags"], ["a", "b"])
        self.assertEqual(segment.reset("theme").values["theme"], "light")
        self.assertEqual(segment.unset("font_size", "tags").values["font_size"], 14)

        current = segment.get_all().revision
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.set({"font_size": 20}, if_revision=current + 5)
        self.assertEqual((raised.exception.status, raised.exception.code), (412, "revision_mismatch"))
        self.assertEqual(segment.set({"font_size": 20}, if_revision=segment.get_all().revision).values["font_size"], 20)

    def test_raises_the_real_servers_codes_for_values_that_do_not_fit(self) -> None:
        segment = self.client().user("invalid").segment("prefs")
        cases = [
            ({"font_size": 2.5}, 422, "invalid_type", "font_size"),
            ({"font_size": "18"}, 422, "invalid_type", "font_size"),
            ({"font_size": 99}, 422, "out_of_range", "font_size"),
            ({"theme": "neon"}, 422, "not_in_enum", "theme"),
            ({"tags": ["a", "b", "c", "d", "e", "f"]}, 422, "too_many_items", "tags"),
            ({"nope": 1}, 422, "unknown_preference", "nope"),
        ]
        for patch, status, code, key in cases:
            with self.subTest(patch=patch):
                with self.assertRaises(prefbase.PrefbaseError) as raised:
                    segment.set(patch)
                error = raised.exception
                self.assertEqual((error.status, error.code, error.key), (status, code, key))
                self.assertTrue(error.hint)
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.set({"font_size": 2.5})
        self.assertEqual(raised.exception.expected, "int, from 8 to 40")

    def test_explains_a_value_and_lists_the_definitions(self) -> None:
        client = self.client()
        segment = client.user("explained").segment("prefs")
        segment.set({"font_size": 22})
        explained = segment.explain("font_size")
        for field, expected in {"key": "font_size", "type": "int", "default": 14, "stored": 22, "stored_valid": True, "value": 22, "source": "user"}.items():
            self.assertEqual(explained[field], expected, field)
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.explain("nope")
        self.assertEqual((raised.exception.status, raised.exception.code), (404, "preference_not_found"))

        definitions = client.definitions()
        self.assertGreaterEqual(definitions["definition_version"], 1)
        prefs = next(s for s in definitions["segments"] if s["key"] == "prefs")["preferences"]
        old_mode = next(p for p in prefs if p["key"] == "old_mode")
        self.assertEqual((old_mode["state"], old_mode["deprecated"]["replacedBy"]), ("deprecated", "prefs/theme"))

    def test_reads_a_deprecated_preference_and_logs_it_once(self) -> None:
        logger = CollectLogger()
        state = self.client(logger=logger).user("deprecated").segment("prefs").get_all()
        self.assertEqual(state.meta["old_mode"]["deprecated"]["replacedBy"], "prefs/theme")
        self.assertEqual(len([line for line in logger.lines if "prefs.old_mode is deprecated" in line]), 1)
        self.assertIn("use prefs/theme", logger.lines[0])

    def test_reads_and_writes_a_project_scope_segment(self) -> None:
        site = self.client().segment("site")
        self.assertIsNone(site.get("motd"))
        state = site.set({"motd": "Back at 10:00"})
        self.assertEqual((state.values["motd"], state.sources["motd"]), ("Back at 10:00", "project"))
        self.assertIsNone(site.reset("motd").values["motd"])

    def test_a_read_only_token_reads_and_cannot_write_and_a_wrong_token_is_refused(self) -> None:
        read_only = self.client(self.server.ro_token).user("readonly").segment("prefs")
        self.assertEqual(read_only.get("font_size"), 14)
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            read_only.set({"font_size": 20})
        self.assertEqual((raised.exception.status, raised.exception.code), (403, "token_read_only"))

        wrong = self.client("pbp_" + "A" * 43).user("wrong").segment("prefs")
        with self.assertRaises(prefbase.PrefbaseError) as unauthorized:
            wrong.set({"font_size": 20})
        self.assertEqual((unauthorized.exception.status, unauthorized.exception.code), (401, "unauthorized"))
        with self.assertRaises(prefbase.PrefbaseUnavailableError):  # a read with nothing to fall back on
            wrong.get_all()

    def test_a_value_the_shipped_definition_does_not_allow_becomes_the_apps_default(self) -> None:
        # The app shipped an older prefbase.json whose enum had two members. The server has three.
        shipped = {
            "project": "demo",
            "definition_version": 1,
            "segments": [{"key": "prefs", "scope": "user", "preferences": [{"key": "theme", "type": "string", "nullable": False, "default": "light", "constraints": {"enum": ["light", "dark"]}}]}],
        }
        self.client().user("old-app").segment("prefs").set({"theme": "system"})
        logger = CollectLogger()
        state = self.client(definition=shipped, logger=logger).user("old-app").segment("prefs").get_all()
        self.assertEqual((state.values["theme"], state.sources["theme"]), ("light", "incompatible"))
        self.assertEqual(len(logger.lines), 1)
        self.assertNotIn("system", logger.lines[0])


if __name__ == "__main__":
    unittest.main()
