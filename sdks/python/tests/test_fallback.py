import socket
import threading
import time
import unittest

from helpers import CollectLogger, WorldCase, shipped_from

import prefbase
from fake_server import Drop, Hang, Status


class FallbackTest(WorldCase):
    """A read never fails while a fallback exists."""

    def test_answers_from_memory_marked_stale_when_the_server_is_gone_and_the_entry_has_expired(self) -> None:
        clock = self.clock()
        server = self.server()
        logger = CollectLogger()
        segment = self.client(server, ttl=1.0, logger=logger).user("u1").segment("settings")

        segment.set({"font_size": 22})
        server.stop()
        clock.advance(1.001)

        state = segment.get_all()
        self.assertEqual(state.values["font_size"], 22)
        self.assertEqual(state.sources["font_size"], "user")
        self.assertTrue(state.stale)

        # One warning for the outage, not one per read.
        segment.get_all()
        segment.get_all()
        self.assertEqual(len([l for l in logger.lines if "cannot read segment" in l]), 1)

    def test_is_fresh_again_when_the_server_comes_back_and_warns_again_on_the_next_outage(self) -> None:
        clock = self.clock()
        server = self.server()
        logger = CollectLogger()
        segment = self.client(server, ttl=1.0, logger=logger).user("u1").segment("settings")

        segment.get_all()
        server.stop()
        clock.advance(1.001)
        self.assertTrue(segment.get_all().stale)

        server.restart()
        self.assertFalse(segment.get_all().stale)

        server.stop()
        clock.advance(1.001)
        self.assertTrue(segment.get_all().stale)
        self.assertEqual(len([l for l in logger.lines if "cannot read segment" in l]), 2)

    def test_keeps_the_entrys_old_etag_across_a_failure_so_the_first_answer_after_it_can_be_a_304(self) -> None:
        clock = self.clock()
        server = self.server()
        segment = self.client(server, ttl=1.0).user("u1").segment("settings")

        segment.get_all()
        etag = server.requests[0]["etag"]
        server.always(Status(503))
        clock.advance(1.001)
        self.assertTrue(segment.get_all().stale)
        server.always(None)
        clock.advance(1.001)
        self.assertFalse(segment.get_all().stale)
        self.assertEqual(server.requests[-1]["headers"]["if-none-match"], etag)
        self.assertEqual(server.requests[-1]["status"], 304)

    def test_answers_from_the_copy_on_disk_marked_stale_after_a_restart_with_the_server_down(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").set({"theme": "dark"})
        server.stop()

        # A new client: nothing in memory, as after a restart.
        state = self.client(server, cache_dir=cache_dir).user("u1").segment("settings").get_all()
        self.assertEqual(state.values["theme"], "dark")
        self.assertEqual(state.sources["theme"], "user")
        self.assertEqual(state.revision, 1)
        self.assertTrue(state.stale)

    def test_prefers_the_copy_in_memory_to_the_copy_on_disk(self) -> None:
        clock = self.clock()
        server = self.server()
        cache_dir = self.dir()
        segment = self.client(server, cache_dir=cache_dir, ttl=1.0).user("u1").segment("settings")
        segment.set({"theme": "dark"})
        # Another process wrote to disk later; this client's memory is still its own.
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").set({"theme": "light", "font_size": 30})
        server.stop()
        clock.advance(1.001)
        state = segment.get_all()
        self.assertEqual(state.values["theme"], "dark")
        self.assertTrue(state.stale)

    def test_answers_with_the_defaults_of_prefbase_json_on_a_cold_start_with_no_copy(self) -> None:
        server = self.server()
        definition = shipped_from(server)
        server.stop()
        state = self.client(server, definition=definition).user("u1").segment("settings").get_all()
        self.assertEqual(
            state.values,
            {
                "theme": "light",
                "font_size": 14,
                "notifications": True,
                "timezone": None,
                "ratio": 1.5,
                "tags": [],
                "children": [],
                "limits": {},
            },
        )
        self.assertTrue(all(source == "default" for source in state.sources.values()))
        self.assertEqual(state.revision, 0)
        self.assertTrue(state.stale)

    def test_falls_back_in_order_memory_then_disk_then_prefbase_json_then_unavailable(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        definition = shipped_from(server)
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").set({"font_size": 30})
        server.stop()

        with_disk = self.client(server, cache_dir=cache_dir, definition=definition).user("u1").segment("settings").get_all()
        self.assertEqual(with_disk.values["font_size"], 30)

        other_user = self.client(server, cache_dir=cache_dir, definition=definition).user("u2").segment("settings").get_all()
        self.assertEqual(other_user.values["font_size"], 14)

        nothing = self.client(server, cache_dir=cache_dir).user("u2").segment("settings")
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            nothing.get_all()

    def test_raises_for_a_segment_that_prefbase_json_does_not_list_even_with_prefbase_json(self) -> None:
        server = self.server()
        definition = shipped_from(server)
        server.stop()
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            self.client(server, definition=definition).segment("unlisted").get_all()

    def test_falls_back_on_a_status_the_server_should_not_send_with_the_code_in_the_warning(self) -> None:
        server = self.server()
        logger = CollectLogger()
        definition = shipped_from(server)
        server.always(Status(401, {"error": "missing or invalid token", "code": "unauthorized", "hint": "x"}))
        state = self.client(server, definition=definition, logger=logger).user("u1").segment("settings").get_all()
        self.assertTrue(state.stale)
        self.assertEqual(len(logger.lines), 1)
        self.assertIn("401 unauthorized", logger.lines[0])
        # A 401 is not retried: the token will not get better in 100 ms.
        self.assertEqual(len(server.requests), 1)

    def test_falls_back_on_a_200_whose_body_is_not_a_segment(self) -> None:
        server = self.server()
        server.always(Status(200, {"hello": "world"}))
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            self.client(server).user("u1").segment("settings").get_all()

    def test_reports_why_when_nothing_is_left_to_fall_back_on(self) -> None:
        server = self.server()
        server.always(Status(404, {"error": "no such segment", "code": "segment_not_found", "hint": "x"}))
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            self.client(server).user("u1").segment("settings").get_all()
        self.assertIn("404 segment_not_found", raised.exception.reason)

    def test_refresh_never_raises_and_returns_none_without_a_fresh_answer(self) -> None:
        server = self.server()
        logger = CollectLogger()
        segment = self.client(server, logger=logger).user("u1").segment("settings")
        server.set_stored("settings", "u1", "theme", "dark")
        fresh = segment.refresh()
        self.assertEqual((fresh.values["theme"], fresh.stale), ("dark", False))  # type: ignore[union-attr]
        server.stop()

        self.assertIsNone(segment.refresh())
        self.assertIsNone(segment.refresh())
        # The last copy is still there for get_all().
        self.assertEqual(segment.get_all().values["theme"], "dark")
        self.assertEqual(len([l for l in logger.lines if "cannot read segment" in l]), 1)
        # With nothing to fall back on it is still None, not an exception.
        self.assertIsNone(self.client(server).user("u2").segment("settings").refresh())

    def test_refresh_asks_the_server_whatever_the_ttl_says_and_an_unchanged_state_costs_a_304(self) -> None:
        server = self.server()
        segment = self.client(server, ttl=60).user("u1").segment("settings")
        segment.refresh()
        segment.refresh()
        self.assertEqual([r["status"] for r in server.requests], [200, 304])
        self.assertEqual(server.requests[1]["headers"]["if-none-match"], server.requests[0]["etag"])

    def test_refresh_returns_none_for_a_4xx_and_for_a_body_that_is_not_a_segment(self) -> None:
        server = self.server()
        server.always(Status(401, {"error": "x", "code": "unauthorized", "hint": "x"}))
        self.assertIsNone(self.client(server).user("u1").segment("settings").refresh())
        server.always(Status(200, {"nope": True}))
        self.assertIsNone(self.client(server).user("u1").segment("settings").refresh())

    def test_refresh_saves_what_it_reads_on_disk_so_a_restarted_app_finds_it(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        server.set_stored("settings", "u1", "theme", "dark")
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").refresh()
        server.stop()
        boot = self.client(server, cache_dir=cache_dir).user("u1").segment("settings").get_all()
        self.assertEqual((boot.values["theme"], boot.stale), ("dark", True))


class RetryAndTimeoutTest(WorldCase):
    def test_retries_a_get_once_on_502_503_and_504(self) -> None:
        for status in (502, 503, 504):
            with self.subTest(status=status):
                server = self.server()
                server.script(Status(status))
                state = self.client(server).user("u1").segment("settings").get_all()
                self.assertFalse(state.stale)
                self.assertEqual([r["status"] for r in server.requests], [status, 200])

    def test_retries_a_get_once_on_a_dropped_connection(self) -> None:
        server = self.server()
        server.script(Drop())
        state = self.client(server).user("u1").segment("settings").get_all()
        self.assertFalse(state.stale)
        self.assertEqual(len(server.requests), 2)

    def test_retries_only_once(self) -> None:
        server = self.server()
        definition = shipped_from(server)
        server.always(Status(503))
        state = self.client(server, definition=definition).user("u1").segment("settings").get_all()
        self.assertTrue(state.stale)
        self.assertEqual(len(server.requests), 2)

    def test_does_not_retry_a_500(self) -> None:
        server = self.server()
        definition = shipped_from(server)
        server.always(Status(500, {"error": "internal error", "code": "internal"}))
        state = self.client(server, definition=definition).user("u1").segment("settings").get_all()
        self.assertTrue(state.stale)
        self.assertEqual(len(server.requests), 1)

    def test_gives_up_on_a_server_that_does_not_answer_after_the_timeout_and_falls_back(self) -> None:
        server = self.server()
        definition = shipped_from(server)
        server.always(Hang())
        started = time.monotonic()
        state = self.client(server, definition=definition, timeout=0.1).user("u1").segment("settings").get_all()
        self.assertTrue(state.stale)
        self.assertEqual(state.values["font_size"], 14)
        # Two attempts of 0.1 s.
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual(len(server.requests), 2)

    def test_names_the_timeout_when_there_is_nothing_to_fall_back_on(self) -> None:
        server = self.server()
        server.always(Hang())
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            self.client(server, timeout=0.08).user("u1").segment("settings").get_all()
        self.assertIn("timed out after 0.08 s", raised.exception.reason)

    def test_names_a_refused_connection(self) -> None:
        server = self.server()
        server.stop()
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            self.client(server).user("u1").segment("settings").get_all()
        self.assertTrue(raised.exception.reason)


class SlowServerTest(WorldCase):
    """A server that answers the headers and then stalls, or sends the body a byte at a time."""

    def serve(self, body_prefix: bytes, pause: float, total: int) -> str:
        release = threading.Event()
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(5)
        listener.settimeout(0.05)
        stopping = threading.Event()

        def loop() -> None:
            while not stopping.is_set():
                try:
                    connection, _ = listener.accept()
                except OSError:
                    continue
                threading.Thread(target=answer, args=(connection,), daemon=True).start()

        def answer(connection: socket.socket) -> None:
            try:
                connection.recv(65536)
                connection.sendall(b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n" + body_prefix[:1])
                for index in range(1, total):
                    if release.wait(pause):
                        break
                    connection.sendall(body_prefix[index : index + 1] or b" ")
            except OSError:
                pass
            finally:
                connection.close()

        threading.Thread(target=loop, daemon=True).start()

        def stop() -> None:
            stopping.set()
            release.set()
            listener.close()

        self.addCleanup(stop)
        return f"http://127.0.0.1:{listener.getsockname()[1]}"

    def test_times_out_a_server_that_stalls_while_it_sends_the_body(self) -> None:
        url = self.serve(b'{"values":', pause=60, total=100)
        client = prefbase.Prefbase(url=url, token="pbp_x", project="demo", timeout=0.1, logger=CollectLogger())
        started = time.monotonic()
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            client.user("u1").segment("settings").get_all()
        self.assertIn("timed out", raised.exception.reason)
        self.assertLess(time.monotonic() - started, 3)

    def test_stops_waiting_for_a_server_that_sends_a_byte_at_a_time_when_the_time_is_up(self) -> None:
        # Each byte comes in time, so the timeout of the socket never trips. The total deadline does.
        url = self.serve(b" " * 500, pause=0.03, total=500)
        client = prefbase.Prefbase(url=url, token="pbp_x", project="demo", timeout=0.3, logger=CollectLogger())
        started = time.monotonic()
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            client.user("u1").segment("settings").get_all()
        self.assertIn("timed out", raised.exception.reason)
        self.assertLess(time.monotonic() - started, 3)


if __name__ == "__main__":
    unittest.main()
