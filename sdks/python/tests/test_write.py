import json
import time
import unittest
from typing import Mapping, Optional

from helpers import CollectLogger, WorldCase

import prefbase
from fake_server import Drop, Hang, Status
from prefbase._http import Response


class RefusedWriteTest(WorldCase):
    def test_raises_prefbase_error_with_status_code_key_expected_and_hint_for_a_value_that_does_not_fit(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.set({"font_size": 2.5})
        error = raised.exception
        self.assertEqual((error.status, error.code, error.key), (422, "invalid_type", "font_size"))
        self.assertTrue(error.expected)
        self.assertIn("send", error.hint)
        self.assertIn("font_size", str(error))

    def test_names_the_servers_code_for_other_refusals(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        with self.assertRaises(prefbase.PrefbaseError) as unknown:
            segment.set({"nope": 1})
        self.assertEqual((unknown.exception.status, unknown.exception.code, unknown.exception.key), (422, "unknown_preference", "nope"))
        with self.assertRaises(prefbase.PrefbaseError) as empty:
            segment.unset()
        self.assertEqual((empty.exception.status, empty.exception.code), (400, "invalid_request"))

    def test_leaves_the_cache_and_the_values_as_they_were(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        segment.set({"font_size": 20})
        with self.assertRaises(prefbase.PrefbaseError):
            segment.set({"font_size": 2.5})
        state = segment.get_all()
        self.assertEqual(state.values["font_size"], 20)
        self.assertEqual(state.revision, 1)

    def test_raises_401_for_a_wrong_token_and_403_for_a_read_only_token(self) -> None:
        server = self.server(read_only=True)
        wrong = self.client(server, token="pbp_wrong").user("u1").segment("settings")
        with self.assertRaises(prefbase.PrefbaseError) as unauthorized:
            wrong.set({"font_size": 20})
        self.assertEqual((unauthorized.exception.status, unauthorized.exception.code), (401, "unauthorized"))
        read_only = self.client(server).user("u1").segment("settings")
        with self.assertRaises(prefbase.PrefbaseError) as forbidden:
            read_only.set({"font_size": 20})
        self.assertEqual((forbidden.exception.status, forbidden.exception.code), (403, "token_read_only"))

    def test_raises_prefbase_error_for_a_status_without_the_error_body_with_a_code_from_the_status(self) -> None:
        server = self.server()
        server.script(Status(418))
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            self.client(server).user("u1").segment("settings").set({"font_size": 20})
        error = raised.exception
        self.assertEqual((error.status, error.code, error.hint, error.key, error.expected), (418, "http_418", "", None, None))

    def test_sends_if_match_with_the_revision_and_raises_412_when_the_segment_moved_on(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        first = segment.set({"font_size": 20})
        self.assertEqual(first.revision, 1)

        ok = segment.set({"font_size": 21}, if_revision=1)
        self.assertEqual(ok.revision, 2)
        self.assertEqual(server.requests[-1]["headers"]["if-match"], '"1"')

        # Another client writes in between.
        self.client(server).user("u1").segment("settings").set({"font_size": 30})
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.set({"font_size": 22}, if_revision=2)
        self.assertEqual((raised.exception.status, raised.exception.code), (412, "revision_mismatch"))

    def test_reads_the_segment_again_after_a_412_even_inside_the_ttl_so_the_caller_can_retry(self) -> None:
        server = self.server()
        segment = self.client(server, ttl=60).user("u1").segment("settings")
        segment.set({"font_size": 20})
        # An equal write from elsewhere moves the revision and leaves the values. The ETag covers the revision.
        self.client(server).user("u1").segment("settings").set({"font_size": 20})
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.set({"font_size": 21}, if_revision=1)
        self.assertEqual(raised.exception.status, 412)

        # The copy in memory is young, but the 412 expired it: this read asks the server, with the stored ETag.
        state = segment.get_all()
        read = server.requests[-1]
        self.assertEqual(read["method"], "GET")
        self.assertEqual(read["headers"]["if-none-match"], server.requests[0]["etag"])
        self.assertEqual(read["status"], 200)
        self.assertEqual(state.revision, 2)

        retry = segment.set({"font_size": 21}, if_revision=state.revision)
        self.assertEqual(retry.values["font_size"], 21)
        self.assertEqual(retry.revision, 3)

    def test_sets_and_unsets_in_one_request_with_update_and_guards_it_with_if_revision(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        segment.set({"theme": "dark", "font_size": 20})
        state = segment.update(set={"theme": "light"}, unset=["font_size"], if_revision=1)
        self.assertEqual((state.values["theme"], state.values["font_size"], state.revision), ("light", 14, 2))
        self.assertEqual(json.loads(server.requests[-1]["body"]), {"set": {"theme": "light"}, "unset": ["font_size"]})
        self.assertEqual(server.requests[-1]["headers"]["if-match"], '"1"')
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.update(set={"theme": "dark"}, unset=["theme"])
        self.assertEqual((raised.exception.status, raised.exception.code), (400, "invalid_request"))

    def test_takes_a_mapping_so_a_key_may_hold_a_dot_or_a_dash(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            segment.set({"a.b-c": 1})
        self.assertEqual((raised.exception.code, raised.exception.key), ("unknown_preference", "a.b-c"))
        self.assertEqual(json.loads(server.requests[0]["body"]), {"set": {"a.b-c": 1}})
        with self.assertRaises(TypeError):
            segment.set(font_size=1)  # type: ignore[call-arg]
        with self.assertRaises(TypeError):
            segment.set(["font_size"])  # type: ignore[arg-type]
        self.assertEqual(len(server.requests), 1)

    def test_refuses_an_if_revision_that_is_not_a_whole_number_without_sending_anything(self) -> None:
        server = self.server()
        segment = self.client(server).user("u1").segment("settings")
        for bad in ("1", 1.5, True):
            with self.assertRaises(TypeError):
                segment.set({"font_size": 20}, if_revision=bad)  # type: ignore[arg-type]
        self.assertEqual(server.requests, [])


class UndeliverableWriteTest(WorldCase):
    def test_raises_unavailable_when_the_server_is_down_and_queues_nothing(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        segment = self.client(server, cache_dir=cache_dir).user("u1").segment("settings")
        segment.get_all()
        server.stop()

        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            segment.set({"font_size": 22})
        self.assertNotIsInstance(raised.exception, prefbase.PrefbaseError)
        self.assertNotEqual(raised.exception.reason, "")

        # Nothing was kept: the cache and the copy on disk show the old value, and the server never gets the write later.
        self.assertEqual(segment.get_all().values["font_size"], 14)
        server.restart()
        time.sleep(0.3)
        self.assertEqual([r for r in server.requests if r["method"] == "PATCH"], [])
        self.assertEqual(self.client(server).user("u1").segment("settings").get_all().values["font_size"], 14)

    def test_the_copy_on_disk_does_not_make_a_write_succeed(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").get_all()
        server.stop()
        fresh = self.client(server, cache_dir=cache_dir).user("u1").segment("settings")
        self.assertTrue(fresh.get_all().stale)  # the read is covered
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            fresh.set({"font_size": 22})  # the write is not

    def test_is_not_retried_on_a_network_error_one_request_only(self) -> None:
        server = self.server()
        server.always(Drop())
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            self.client(server).user("u1").segment("settings").set({"font_size": 22})
        self.assertEqual(len(server.requests), 1)

    def test_raises_unavailable_after_the_timeout_once(self) -> None:
        server = self.server()
        server.always(Hang())
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            self.client(server, timeout=0.1).user("u1").segment("settings").set({"font_size": 22})
        self.assertIn("timed out after 0.1 s", raised.exception.reason)
        self.assertEqual(len(server.requests), 1)

    def test_raises_unavailable_with_the_status_for_a_5xx_once(self) -> None:
        for status in (500, 502, 503):
            with self.subTest(status=status):
                server = self.server()
                server.always(Status(status, {"error": "internal error", "code": "internal"}))
                with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
                    self.client(server).user("u1").segment("settings").set({"font_size": 22})
                self.assertEqual(raised.exception.status, status)
                self.assertEqual(len(server.requests), 1)

    def test_raises_unavailable_for_a_200_whose_body_is_not_a_segment(self) -> None:
        server = self.server()
        server.always(Status(200, {"ok": True}))
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            self.client(server).user("u1").segment("settings").set({"font_size": 22})

    def test_follows_no_redirect_so_the_token_stays_with_the_server(self) -> None:
        # urllib would send the Authorization header to the target of a redirect. The SDK treats a 3xx as an answer.
        import http.server
        import threading

        target = self.server()

        class Redirect(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: object) -> None:
                pass

            def do_GET(self) -> None:
                self.send_response(302)
                self.send_header("Location", target.url + self.path)
                self.send_header("Content-Length", "0")
                self.end_headers()

        origin = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
        threading.Thread(target=origin.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(origin.server_close)
        self.addCleanup(origin.shutdown)
        client = prefbase.Prefbase(
            url=f"http://127.0.0.1:{origin.server_address[1]}", token=target.token, project="demo", logger=CollectLogger()
        )
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            client.user("u1").segment("settings").get_all()
        self.assertIn("302", raised.exception.reason)
        self.assertEqual(target.requests, [])

    def test_definitions_and_explain_raise_too_as_they_are_not_reads_that_fall_back(self) -> None:
        server = self.server()
        server.stop()
        client = self.client(server)
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            client.definitions()
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            client.user("u1").segment("settings").explain("theme")


class OptionsTest(WorldCase):
    BASE = {"url": "http://127.0.0.1:1", "token": "pbp_x", "project": "demo"}

    def make(self, **overrides: object) -> "prefbase.Prefbase":
        return prefbase.Prefbase(**{**self.BASE, **overrides})  # type: ignore[arg-type]

    def test_refuses_a_bad_option_at_creation_without_repeating_the_url(self) -> None:
        for url in ("not a url", "ftp://host", "http://user:hunter2@", "ftp://user:hunter2@host", "http://user:hunter2@host:1234"):
            with self.subTest(url=url):
                with self.assertRaises(ValueError) as raised:
                    self.make(url=url)
                self.assertNotIn("hunter2", str(raised.exception))
                self.assertNotIn("hunter2", "".join(map(str, [raised.exception.__context__, raised.exception.__cause__])))
        with self.assertRaises(ValueError):
            self.make(url="http://host:notaport")
        with self.assertRaises(TypeError):
            self.make(url=None)
        with self.assertRaises(ValueError):
            self.make(token="")
        with self.assertRaises(ValueError):
            self.make(token="pbp_with space")
        with self.assertRaises(TypeError):
            self.make(token=None)
        with self.assertRaises(ValueError):
            self.make(project="")
        for ttl in (-1, float("nan"), "1", True):
            with self.subTest(ttl=ttl):
                with self.assertRaises(ValueError):
                    self.make(ttl=ttl)
        for timeout in (0, -1, float("inf")):
            with self.subTest(timeout=timeout):
                with self.assertRaises(ValueError):
                    self.make(timeout=timeout)

    def test_refuses_an_empty_user_id_and_an_empty_segment_name(self) -> None:
        client = self.make()
        with self.assertRaises(ValueError):
            client.user("")
        with self.assertRaises(ValueError):
            client.segment("")
        with self.assertRaises(ValueError):
            client.user("u").segment("")
        with self.assertRaises(TypeError):
            client.user(5)  # type: ignore[arg-type]

    def test_options_are_keyword_only_so_a_token_cannot_land_in_the_wrong_place(self) -> None:
        with self.assertRaises(TypeError):
            prefbase.Prefbase("http://127.0.0.1:1", "pbp_x", "demo")  # type: ignore[misc]

    def test_uses_the_logger_it_is_given_and_survives_a_logger_that_raises(self) -> None:
        server = self.server()
        logger = CollectLogger()
        server.always(Status(404, {"error": "x", "code": "segment_not_found", "hint": "x"}))
        definition = {"project": "demo", "definition_version": 1, "segments": [{"key": "settings", "scope": "user", "preferences": []}]}
        self.client(server, logger=logger, definition=definition).user("u1").segment("settings").get_all()
        self.assertEqual(len(logger.lines), 1)

        class Throwing:
            def warning(self, message: str) -> None:
                raise RuntimeError("logger broke")

        state = self.client(server, logger=Throwing(), definition=definition).user("u1").segment("settings").get_all()
        self.assertTrue(state.stale)

    def test_logs_to_the_logging_module_by_default(self) -> None:
        server = self.server()
        server.always(Status(404, {"error": "x", "code": "segment_not_found", "hint": "x"}))
        definition = {"project": "demo", "definition_version": 1, "segments": [{"key": "settings", "scope": "user", "preferences": []}]}
        with self.assertLogs("prefbase", level="WARNING") as logged:
            self.client(server, definition=definition, logger=None).user("u1").segment("settings").get_all()
        self.assertEqual(len(logged.records), 1)
        self.assertIn("cannot read segment", logged.output[0])

    def test_uses_the_transport_it_is_given(self) -> None:
        calls = []

        def answer(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Response:
            calls.append((method, url, dict(headers), body, timeout))
            return Response(200, {"ETag": '"x"'}, b'{"values":{"a":1},"sources":{"a":"user"},"meta":{},"revision":3}')

        state = self.make(transport=answer, timeout=1.5).user("u1").segment("s").get_all()
        self.assertEqual((state.values, state.revision, state.stale), ({"a": 1}, 3, False))
        method, url, headers, body, timeout = calls[0]
        self.assertEqual((method, url, body, timeout), ("GET", "http://127.0.0.1:1/api/v1/projects/demo/users/u1/segments/s", None, 1.5))
        self.assertEqual(headers["Authorization"], "Bearer pbp_x")


if __name__ == "__main__":
    unittest.main()
