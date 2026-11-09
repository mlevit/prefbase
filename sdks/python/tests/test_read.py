import json
import threading
import unittest
from typing import Any, Mapping, Optional

from helpers import WorldCase

import prefbase
from fake_server import Delay
from prefbase._http import Response, urllib_transport


class GetTest(WorldCase):
    def test_returns_values_sources_meta_and_revision_and_sends_the_request_the_contract_says(self) -> None:
        server = self.server()
        state = self.client(server).user("u1").segment("settings").get_all()

        self.assertEqual(state.values["theme"], "light")
        self.assertEqual(state.values["font_size"], 14)
        self.assertEqual(state.values["tags"], [])
        self.assertEqual(state.sources["theme"], "default")
        self.assertEqual(state.meta, {})
        self.assertEqual(state.revision, 0)
        self.assertFalse(state.stale)

        self.assertEqual(len(server.requests), 1)
        request = server.requests[0]
        self.assertEqual(request["method"], "GET")
        self.assertEqual(request["path"], "/api/v1/projects/demo/users/u1/segments/settings")
        self.assertEqual(request["headers"]["authorization"], f"Bearer {server.token}")

    def test_get_returns_one_value_and_a_default_for_a_missing_key(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        self.assertEqual(segment.get("font_size"), 14)
        self.assertIsNone(segment.get("nope"))
        self.assertEqual(segment.get("nope", "fallback"), "fallback")
        self.assertEqual(len(server.requests), 1)

    def test_reads_a_project_scope_segment_from_its_own_path(self) -> None:
        server = self.server()
        state = self.client(server).segment("global").get_all()
        self.assertEqual(state.values["site_name"], "Prefbase")
        self.assertEqual(server.requests[0]["path"], "/api/v1/projects/demo/segments/global")

    def test_encodes_the_project_the_user_and_the_segment_in_the_path(self) -> None:
        server = self.server(project="demo.app-1")
        user = "a/b ../c?d#eé"
        state = self.client(server).user(user).segment("settings").get_all()
        self.assertFalse(state.stale)
        self.assertEqual(
            server.requests[0]["path"],
            "/api/v1/projects/demo.app-1/users/a%2Fb%20..%2Fc%3Fd%23e%C3%A9/segments/settings",
        )

    def test_keeps_a_path_prefix_in_the_url_and_ignores_a_trailing_slash(self) -> None:
        server = self.server()
        seen = []

        def spy(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Response:
            seen.append(url)
            return urllib_transport(method, url, headers, body, timeout)

        self.client(server, url=server.url + "/", transport=spy).segment("global").get_all()
        self.assertEqual(seen, [server.url + "/api/v1/projects/demo/segments/global"])

    def test_returns_its_own_copy_so_a_caller_cannot_change_the_cache(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        first = segment.get_all()
        first.values["tags"].append("changed")
        first.values["theme"] = "changed"
        first.meta["x"] = {}
        second = segment.get_all()
        self.assertEqual(second.values["tags"], [])
        self.assertEqual(second.values["theme"], "light")
        self.assertEqual(second.meta, {})

    def test_callers_that_ask_at_the_same_time_share_one_request(self) -> None:
        server = self.server()
        server.script(Delay(0.2))
        segment = self.client(server).user("u1").segment("settings")
        states = []
        threads = [threading.Thread(target=lambda: states.append(segment.get_all())) for _ in range(5)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(len(states), 5)
        self.assertEqual(len(server.requests), 1)
        self.assertTrue(all(not state.stale and state.values == states[0].values for state in states))


class MemoryCacheTest(WorldCase):
    def test_answers_from_memory_inside_the_ttl_and_asks_again_after_it(self) -> None:
        clock = self.clock()
        server = self.server()
        segment = self.client(server, ttl=1.0).user("u1").segment("settings")

        segment.get_all()
        clock.advance(0.999)
        segment.get_all()
        self.assertEqual(len(server.requests), 1)

        clock.advance(0.002)
        segment.get_all()
        self.assertEqual(len(server.requests), 2)

    def test_the_default_ttl_is_30_seconds(self) -> None:
        clock = self.clock()
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        segment.get_all()
        clock.advance(29.9)
        segment.get_all()
        self.assertEqual(len(server.requests), 1)
        clock.advance(0.2)
        segment.get_all()
        self.assertEqual(len(server.requests), 2)

    def test_sends_the_stored_etag_after_the_ttl_and_a_304_renews_the_entry(self) -> None:
        clock = self.clock()
        server = self.server()
        segment = self.client(server, ttl=1.0).user("u1").segment("settings")

        segment.get_all()
        etag = server.requests[0]["etag"]
        self.assertRegex(etag, r'^"[A-Za-z0-9_-]{22}"$')

        clock.advance(1.001)
        renewed = segment.get_all()
        self.assertEqual(server.requests[1]["headers"]["if-none-match"], etag)
        self.assertEqual(server.requests[1]["status"], 304)
        self.assertEqual(renewed.values["font_size"], 14)
        self.assertFalse(renewed.stale)

        # The 304 renewed the entry: the next read inside the TTL asks nobody.
        clock.advance(0.5)
        segment.get_all()
        self.assertEqual(len(server.requests), 2)

        # And the entry expires a full TTL after the 304.
        clock.advance(0.501)
        segment.get_all()
        self.assertEqual(len(server.requests), 3)
        self.assertEqual(server.requests[2]["headers"]["if-none-match"], etag)

    def test_returns_the_new_value_when_only_a_default_changed_never_a_304_with_the_old_one(self) -> None:
        # The stale-ETag bug: nobody wrote anything for this user, so the revision stays the same, but the default
        # changes. A client that kept the old ETag and trusted a 304 would show the old value for ever.
        clock = self.clock()
        server = self.server()
        segment = self.client(server, ttl=1.0).user("u1").segment("settings")

        before = segment.get_all()
        self.assertEqual(before.values["font_size"], 14)
        first_etag = server.requests[0]["etag"]

        server.set_default("settings", "font_size", 20)
        clock.advance(1.001)

        after = segment.get_all()
        self.assertEqual(after.values["font_size"], 20)
        self.assertEqual(after.sources["font_size"], "default")
        self.assertEqual(after.revision, before.revision)

        # The second request was conditional with the old ETag, and the server answered 200 with a new one.
        second = server.requests[1]
        self.assertEqual(second["headers"]["if-none-match"], first_etag)
        self.assertEqual(second["status"], 200)
        self.assertNotEqual(second["etag"], first_etag)

        # The new ETag is the one the SDK sends next.
        clock.advance(1.001)
        segment.get_all()
        self.assertEqual(server.requests[2]["headers"]["if-none-match"], second["etag"])
        self.assertEqual(server.requests[2]["status"], 304)

    def test_sends_no_conditional_header_on_the_first_read_and_none_when_the_response_had_no_etag(self) -> None:
        clock = self.clock()
        server = self.server()

        def bare(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Response:
            real = urllib_transport(method, url, headers, body, timeout)
            return Response(real.status, {k: v for k, v in real.headers.items() if k != "etag"}, real.body)

        segment = self.client(server, ttl=1.0, transport=bare).user("u1").segment("settings")
        segment.get_all()
        clock.advance(1.001)
        segment.get_all()
        self.assertNotIn("if-none-match", server.requests[0]["headers"])
        self.assertNotIn("if-none-match", server.requests[1]["headers"])

    def test_asks_the_server_on_every_read_when_ttl_is_0_with_the_stored_etag(self) -> None:
        server = self.server()
        segment = self.client(server, ttl=0).user("u1").segment("settings")
        segment.get_all()
        segment.get_all()
        self.assertEqual([r["status"] for r in server.requests], [200, 304])

    def test_keeps_separate_entries_per_user_and_per_segment(self) -> None:
        server = self.server()
        client = self.client(server)
        client.user("a").segment("settings").set({"font_size": 30})
        a = client.user("a").segment("settings").get_all()
        b = client.user("b").segment("settings").get_all()
        self.assertEqual(a.values["font_size"], 30)
        self.assertEqual(b.values["font_size"], 14)

    def test_keeps_at_most_1000_segments_in_memory_the_newest_ones(self) -> None:
        calls = []

        def answer(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Response:
            calls.append(url)
            return Response(200, {}, b'{"values":{},"sources":{},"meta":{},"revision":0}')

        client = prefbase.Prefbase(url="http://127.0.0.1:1", token="pbp_x", project="demo", transport=answer)
        for i in range(1005):
            client.user(f"u{i}").segment("s").get_all()
        self.assertEqual(len(calls), 1005)
        client.user("u1004").segment("s").get_all()
        self.assertEqual(len(calls), 1005)
        client.user("u0").segment("s").get_all()
        self.assertEqual(len(calls), 1006)

    def test_invalidate_drops_everything_in_memory_so_the_next_read_is_a_full_request(self) -> None:
        server = self.server()
        client = self.client(server)
        segment = client.user("u1").segment("settings")
        segment.get_all()
        client.invalidate()
        segment.get_all()
        self.assertEqual(len(server.requests), 2)
        self.assertNotIn("if-none-match", server.requests[1]["headers"])


class WriteAndCacheTest(WorldCase):
    def test_returns_the_new_state_and_updates_the_cache_at_once(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")

        written = segment.set({"theme": "dark", "font_size": 18})
        self.assertEqual(written.values["theme"], "dark")
        self.assertEqual(written.values["font_size"], 18)
        self.assertEqual(written.sources["theme"], "user")
        self.assertEqual(written.sources["notifications"], "default")
        self.assertEqual(written.revision, 1)
        self.assertFalse(written.stale)

        request = server.requests[0]
        self.assertEqual(request["method"], "PATCH")
        self.assertEqual(request["headers"]["content-type"], "application/json")
        self.assertEqual(json.loads(request["body"]), {"set": {"theme": "dark", "font_size": 18}})

        self.assertEqual(segment.get_all().values["theme"], "dark")
        self.assertEqual(len(server.requests), 1)

    def test_stores_the_etag_of_the_write_response_so_the_next_conditional_read_can_be_a_304(self) -> None:
        clock = self.clock()
        server = self.server()
        segment = self.client(server, ttl=1.0).user("u1").segment("settings")
        segment.set({"font_size": 18})
        clock.advance(1.001)
        read = segment.get_all()
        self.assertEqual(server.requests[1]["headers"]["if-none-match"], server.requests[0]["etag"])
        self.assertEqual(server.requests[1]["status"], 304)
        self.assertEqual(read.values["font_size"], 18)

    def test_unset_and_reset_put_the_default_back(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        segment.set({"theme": "dark", "font_size": 18, "notifications": False})

        one = segment.reset("theme")
        self.assertEqual(one.values["theme"], "light")
        self.assertEqual(one.sources["theme"], "default")
        self.assertEqual(one.values["font_size"], 18)

        two = segment.unset("font_size", "notifications")
        self.assertEqual(two.values["font_size"], 14)
        self.assertEqual(two.values["notifications"], True)
        self.assertEqual(json.loads(server.requests[1]["body"]), {"unset": ["theme"]})
        self.assertEqual(json.loads(server.requests[2]["body"]), {"unset": ["font_size", "notifications"]})

    def test_writes_a_project_scope_segment_without_a_user(self) -> None:
        server = self.server()
        state = self.client(server).segment("global").set({"site_name": "Home"})
        self.assertEqual(state.values["site_name"], "Home")
        self.assertEqual(state.sources["site_name"], "project")
        self.assertEqual(server.requests[0]["path"], "/api/v1/projects/demo/segments/global")

    def test_a_read_that_began_before_a_write_does_not_overwrite_the_newer_state_in_the_cache(self) -> None:
        server = self.server()
        slow = threading.Event()
        gate = threading.Event()

        def late_first_get(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Response:
            real = urllib_transport(method, url, headers, body, timeout)
            if method == "GET" and not slow.is_set():
                slow.set()
                gate.wait(5)  # The server has already answered with the old state.
            return real

        segment = self.client(server, transport=late_first_get).user("u1").segment("settings")
        result = []
        reader = threading.Thread(target=lambda: result.append(segment.get_all()))
        reader.start()
        self.assertTrue(slow.wait(5))
        segment.set({"font_size": 30})
        gate.set()
        reader.join(10)
        self.assertEqual(result[0].values["font_size"], 14)
        self.assertEqual(segment.get_all().values["font_size"], 30)
        self.assertEqual(len([r for r in server.requests if r["method"] == "GET"]), 1)


class DefinitionsAndExplainTest(WorldCase):
    def test_returns_the_published_definitions(self) -> None:
        server = self.server()
        defs = self.client(server).definitions()
        self.assertEqual(defs["definition_version"], 1)
        settings = next(s for s in defs["segments"] if s["key"] == "settings")
        self.assertEqual(settings["scope"], "user")
        theme = next(p for p in settings["preferences"] if p["key"] == "theme")
        self.assertEqual((theme["type"], theme["state"], theme["default"]), ("string", "public", "light"))
        self.assertEqual(server.requests[0]["path"], "/api/v1/projects/demo/definitions")

    def test_explains_why_a_user_sees_a_value(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        segment.set({"font_size": 18})
        explained = segment.explain("font_size")
        for field, expected in {"key": "font_size", "type": "int", "default": 14, "stored": 18, "stored_valid": True, "value": 18, "source": "user"}.items():
            self.assertEqual(explained[field], expected, field)
        self.assertEqual(server.requests[1]["path"], "/api/v1/projects/demo/users/u1/segments/settings/explain/font_size")

        project: Any = self.client(server).segment("global").explain("site_name")
        self.assertEqual((project["source"], project["stored"], project["stored_valid"]), ("default", None, None))

    def test_raises_the_servers_error_for_a_key_that_does_not_exist(self) -> None:
        server = self.server()
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            self.client(server).user("u1").segment("settings").explain("nope")
        self.assertEqual((raised.exception.status, raised.exception.code, raised.exception.key), (404, "preference_not_found", "nope"))


if __name__ == "__main__":
    unittest.main()
