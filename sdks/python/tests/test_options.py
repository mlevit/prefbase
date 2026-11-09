import copy
import dataclasses
import json
import os
import re
import stat
import threading
import unittest
from typing import Any, Dict, List, Optional

from helpers import CollectLogger, WorldCase

import prefbase
from fake_server import Delay, FakeServer, Status
from prefbase import OptionItem, Options
from prefbase._disk import CopyKey, copy_path, definitions_path, read_copy, read_definitions_copy
from test_threads import run_in_threads

FETCHED_AT = 1_762_400_000_000
#: What the genre function returned: the options on offer.
GENRES: Dict[str, Any] = {
    "items": [{"value": "drama", "label": "Drama"}, {"value": "western", "label": "Western"}],
    "source": "function",
    "fetchedAt": FETCHED_AT,
    "stale": False,
}
GENRE_ITEMS = [OptionItem("drama", "Drama"), OptionItem("western", "Western")]


def media() -> List[Dict[str, Any]]:
    """A segment with one preference that has an options function, and one without."""
    return [
        {
            "key": "media",
            "scope": "user",
            "preferences": [
                {
                    "key": "genres",
                    "def": {"type": "list", "element": {"type": "string"}, "default": [], "constraints": {"maxItems": 5}},
                    "options": copy.deepcopy(GENRES),
                },
                {"key": "rows", "def": {"type": "int", "default": 3, "constraints": {"min": 1, "max": 10}}},
            ],
        }
    ]


def shipped(fallback: Optional[List[Any]] = None) -> Dict[str, Any]:
    """The prefbase.json of the app, as ``prefbase export`` writes it: the fallback list is in ``functions.options``."""
    listed = ["drama", {"value": "comedy", "label": "Comedy"}] if fallback is None else fallback
    return {
        "project": "demo",
        "definition_version": 1,
        "segments": [
            {
                "key": "media",
                "scope": "user",
                "preferences": [
                    {
                        "key": "genres",
                        "type": "list",
                        "element": {"type": "string"},
                        "nullable": False,
                        "default": [],
                        "constraints": {"maxItems": 5},
                        "functions": {"options": {"fallback": listed}},
                    },
                    {"key": "rows", "type": "int", "nullable": False, "default": 3, "constraints": {"min": 1, "max": 10}},
                ],
            }
        ],
    }


def definition_requests(server: FakeServer) -> int:
    return len([r for r in server.requests if r["path"].endswith("/definitions")])


class OptionsTest(WorldCase):
    def test_gives_the_options_on_offer_with_their_labels_from_one_definitions_request_and_asks_again_after_the_ttl(self) -> None:
        clock = self.clock()
        server = self.server(segments=media())
        genres = self.client(server, ttl=1.0).user("u1").segment("media")

        self.assertEqual(genres.options("genres"), Options(GENRE_ITEMS, "function", FETCHED_AT, False, False))
        genres.options("genres")
        self.assertEqual(definition_requests(server), 1)

        # The function's result is past its TTL on the server: the list says so.
        server.set_options("media", "genres", {**GENRES, "stale": True})
        clock.advance(1.001)
        again = genres.options("genres")
        assert again is not None
        self.assertEqual((again.source, again.fallback, again.stale), ("function", False, True))
        self.assertEqual(definition_requests(server), 2)

    def test_shares_one_request_between_calls_at_the_same_time(self) -> None:
        # ttl 0: nothing is ever fresh, so only the shared request keeps the count at one. The delay holds the
        # request while every thread arrives.
        server = self.server(segments=media())
        server.always(Delay(0.3))
        client = self.client(server, ttl=0)
        segment = client.user("u1").segment("media")

        def ask(i: int) -> Any:
            if i % 3 == 0:
                return client.definitions()["definition_version"]
            return segment.options("genres" if i % 3 == 1 else "rows")

        results = run_in_threads(9, ask)
        self.assertEqual(definition_requests(server), 1)
        self.assertEqual([r for i, r in enumerate(results) if i % 3 == 1], [Options(GENRE_ITEMS, "function", FETCHED_AT, False, False)] * 3)
        self.assertEqual([r for i, r in enumerate(results) if i % 3 == 2], [None] * 3)
        self.assertEqual([r for i, r in enumerate(results) if i % 3 == 0], [1] * 3)

    def test_raises_the_servers_refusal_to_every_caller_and_leaves_no_request_in_progress(self) -> None:
        server = self.server(segments=media())
        server.always(Status(403, {"error": "no", "code": "token_read_only", "hint": "none"}))
        client = self.client(server, ttl=0)

        def ask(_: int) -> Any:
            try:
                return client.definitions()
            except prefbase.PrefbaseError as error:
                return error.code

        self.assertEqual(run_in_threads(4, ask), ["token_read_only"] * 4)
        # A failed request leaves no flight behind: the next call asks again.
        server.always(None)
        self.assertEqual(client.definitions()["definition_version"], 1)

    def test_is_none_for_a_preference_without_an_options_function_and_for_a_key_the_server_does_not_list(self) -> None:
        server = self.server(segments=media())
        client = self.client(server)
        self.assertIsNone(client.user("u1").segment("media").options("rows"))
        self.assertIsNone(client.user("u1").segment("media").options("nothing"))
        self.assertIsNone(client.segment("nothing").options("genres"))

    def test_marks_the_servers_fallback_list_as_the_fallback_before_the_first_run_and_after_a_failed_run_with_no_good_result(self) -> None:
        server = self.server(segments=media())
        segment = self.client(server, ttl=0).user("u1").segment("media")
        listed = [{"value": "drama", "label": "Drama"}, {"value": "comedy"}]
        items = [OptionItem("drama", "Drama"), OptionItem("comedy")]

        server.set_options("media", "genres", {"items": listed, "source": "fallback", "fetchedAt": None, "stale": False})
        self.assertEqual(segment.options("genres"), Options(items, "fallback", None, True, False))
        server.set_options("media", "genres", {"items": listed, "source": "function_error", "fetchedAt": None, "stale": False})
        self.assertEqual(segment.options("genres"), Options(items, "function_error", None, True, False))
        # A failed run after a good one: the server serves the last good result, marked stale.
        server.set_options("media", "genres", {**GENRES, "source": "function_error", "stale": True})
        self.assertEqual(segment.options("genres"), Options(GENRE_ITEMS, "function_error", FETCHED_AT, False, True))

    def test_uses_the_definitions_that_definitions_read_with_no_request_of_its_own_within_the_ttl(self) -> None:
        server = self.server(segments=media())
        client = self.client(server)
        client.definitions()
        result = client.user("u1").segment("media").options("genres")
        assert result is not None
        self.assertEqual(result.items, GENRE_ITEMS)
        self.assertEqual(definition_requests(server), 1)

    def test_definitions_always_asks_the_server_and_gives_the_caller_its_own_copy(self) -> None:
        server = self.server(segments=media())
        client = self.client(server)
        first = client.definitions()
        client.definitions()
        self.assertEqual(definition_requests(server), 2)

        # Changing what definitions() returned changes nothing in the cache that options(key) reads.
        first["segments"][0]["preferences"][0]["options"]["items"].clear()
        first["segments"][0]["preferences"][0]["options"]["source"] = "changed"
        result = client.user("u1").segment("media").options("genres")
        assert result is not None
        self.assertEqual((result.items, result.source), (GENRE_ITEMS, "function"))
        self.assertEqual(definition_requests(server), 2)

    def test_gives_the_caller_its_own_list_and_a_result_that_cannot_be_assigned_to(self) -> None:
        server = self.server(segments=media())
        segment = self.client(server).user("u1").segment("media")
        result = segment.options("genres")
        assert result is not None
        result.items.clear()
        again = segment.options("genres")
        assert again is not None
        self.assertEqual(again.items, GENRE_ITEMS)
        with self.assertRaises(dataclasses.FrozenInstanceError):
            result.stale = True  # type: ignore[misc]
        self.assertEqual(definition_requests(server), 1)

    def test_gives_map_keys_and_whole_objects_unchanged_frozen_and_as_the_callers_own_copy(self) -> None:
        people = {"type": "object", "fields": {"id": {"type": "int", "required": True}, "name": {"type": "string", "required": True}}}
        places = {"items": [{"value": "work", "label": "Work"}, {"value": "home"}], "source": "function", "fetchedAt": FETCHED_AT, "stale": False}
        contacts = {"items": [{"value": {"id": 1, "name": "Ann"}, "label": "Ann"}, {"value": {"id": 2, "name": "Bob"}}], "source": "function", "fetchedAt": FETCHED_AT, "stale": False}
        server = self.server(
            segments=[
                {
                    "key": "media",
                    "scope": "user",
                    "preferences": [
                        {"key": "labels", "def": {"type": "map", "element": {"type": "string"}, "default": {}}, "options": places},
                        {"key": "contacts", "def": {"type": "list", "element": people, "default": []}, "options": contacts},
                    ],
                }
            ]
        )
        segment = self.client(server).user("u1").segment("media")
        labels = segment.options("labels")
        assert labels is not None
        self.assertEqual(labels.items, [OptionItem("work", "Work"), OptionItem("home")])
        result = segment.options("contacts")
        assert result is not None
        self.assertEqual(result.items, [OptionItem({"id": 1, "name": "Ann"}, "Ann"), OptionItem({"id": 2, "name": "Bob"})])
        with self.assertRaises(dataclasses.FrozenInstanceError):
            result.items[0].value = {}  # type: ignore[misc]
        # The dict is the caller's own: changing it changes nothing in the cache.
        assert isinstance(result.items[0].value, dict)
        result.items[0].value["name"] = "changed"
        again = segment.options("contacts")
        assert again is not None
        self.assertEqual(again.items[0], OptionItem({"id": 1, "name": "Ann"}, "Ann"))
        self.assertEqual(definition_requests(server), 1)

    def test_reads_object_fallbacks_from_prefbase_json_and_leaves_out_a_bare_object_and_a_list(self) -> None:
        server = self.server(segments=media())
        server.stop()
        listed = [{"value": {"id": 1, "name": "Ann"}, "label": "Ann"}, {"id": 2, "name": "Bob"}, {"value": ["x"]}]
        client = self.client(server, definition=shipped(listed), logger=CollectLogger())
        self.assertEqual(
            client.user("u1").segment("media").options("genres"),
            Options([OptionItem({"id": 1, "name": "Ann"}, "Ann")], "shipped", None, True, True),
        )

    def test_invalidate_drops_the_definitions_so_the_next_call_asks_the_server(self) -> None:
        server = self.server(segments=media())
        client = self.client(server)
        segment = client.user("u1").segment("media")
        segment.options("genres")
        client.invalidate()
        server.set_options("media", "genres", {**GENRES, "items": [{"value": "noir"}]})
        result = segment.options("genres")
        assert result is not None
        self.assertEqual(result.items, [OptionItem("noir")])
        self.assertEqual(definition_requests(server), 2)

    def test_refuses_a_key_that_is_not_a_non_empty_string_and_sends_nothing(self) -> None:
        server = self.server(segments=media())
        segment = self.client(server).user("u1").segment("media")
        with self.assertRaises(ValueError):
            segment.options("")
        with self.assertRaises(TypeError):
            segment.options(3)  # type: ignore[arg-type]
        self.assertEqual(server.requests, [])


class OptionsFallbackTest(WorldCase):
    """options(key) never fails while a copy or a fallback exists."""

    def test_answers_from_memory_marked_stale_when_the_server_is_gone_and_warns_once(self) -> None:
        clock = self.clock()
        server = self.server(segments=media())
        logger = CollectLogger()
        genres = self.client(server, ttl=1.0, logger=logger).user("u1").segment("media")
        genres.options("genres")
        server.stop()
        clock.advance(1.001)

        self.assertEqual(genres.options("genres"), Options(GENRE_ITEMS, "function", FETCHED_AT, False, True))
        genres.options("genres")
        self.assertEqual(len([line for line in logger.lines if "cannot read the definitions" in line]), 1)

    def test_is_fresh_again_when_the_server_comes_back_and_warns_again_on_the_next_outage(self) -> None:
        clock = self.clock()
        server = self.server(segments=media())
        logger = CollectLogger()
        genres = self.client(server, ttl=1.0, logger=logger).user("u1").segment("media")
        genres.options("genres")
        server.stop()
        clock.advance(1.001)
        self.assertTrue(genres.options("genres").stale)  # type: ignore[union-attr]

        server.restart()
        self.assertFalse(genres.options("genres").stale)  # type: ignore[union-attr]

        server.stop()
        clock.advance(1.001)
        self.assertTrue(genres.options("genres").stale)  # type: ignore[union-attr]
        self.assertEqual(len([line for line in logger.lines if "cannot read the definitions" in line]), 2)

    def test_offers_the_list_from_the_copy_on_disk_after_a_restart_with_the_server_down(self) -> None:
        server = self.server(segments=media())
        cache_dir = self.dir()
        self.client(server, cache_dir=cache_dir).user("u1").segment("media").options("genres")
        server.stop()

        # A new client: nothing in memory, as after a restart.
        client = self.client(server, cache_dir=cache_dir, definition=shipped())
        genres = client.user("u1").segment("media")
        self.assertEqual(genres.options("genres"), Options(GENRE_ITEMS, "function", FETCHED_AT, False, True))
        self.assertIsNone(genres.options("rows"))
        # The copy is in memory now, as an expired entry: deleting the file changes nothing.
        os.unlink(definitions_path(cache_dir, "demo"))
        self.assertEqual(genres.options("genres"), Options(GENRE_ITEMS, "function", FETCHED_AT, False, True))

    def test_offers_the_fallback_of_prefbase_json_when_the_server_and_the_copy_on_disk_are_both_gone(self) -> None:
        server = self.server(segments=media())
        server.stop()
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir, definition=shipped())
        self.assertEqual(
            client.user("u1").segment("media").options("genres"),
            Options([OptionItem("drama"), OptionItem("comedy", "Comedy")], "shipped", None, True, True),
        )
        # The file lists rows without options.
        self.assertIsNone(client.user("u1").segment("media").options("rows"))
        # The file does not list it: there is nothing to give.
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            client.segment("other").options("genres")
        with self.assertRaises(prefbase.PrefbaseUnavailableError):
            client.user("u1").segment("media").options("nothing")

    def test_raises_when_there_is_no_copy_and_no_prefbase_json(self) -> None:
        server = self.server(segments=media())
        server.stop()
        with self.assertRaises(prefbase.PrefbaseUnavailableError) as raised:
            self.client(server).user("u1").segment("media").options("genres")
        self.assertIn("media.genres", str(raised.exception))
        self.assertTrue(raised.exception.reason)
        # The failed request is not kept in the error's chain, where its headers could be.
        self.assertIsNone(raised.exception.__context__)
        self.assertIsNone(raised.exception.__cause__)

    def test_falls_back_for_every_failure_of_the_server_with_a_reason_in_the_warning(self) -> None:
        cases = [
            (Status(503, {"error": "down", "code": "unavailable"}), "the server answered 503"),
            (Status(403, {"error": "no", "code": "token_read_only", "hint": "x"}), "the server answered 403 token_read_only"),
            (Status(200, {"nonsense": True}), "unexpected response body"),
        ]
        for behavior, reason in cases:
            with self.subTest(reason=reason):
                server = self.server(segments=media())
                server.always(behavior)
                logger = CollectLogger()
                result = self.client(server, definition=shipped(), logger=logger).user("u1").segment("media").options("genres")
                assert result is not None
                self.assertEqual(result.source, "shipped")
                self.assertEqual(len(logger.lines), 1)
                self.assertIn(reason, logger.lines[0])

    def test_skips_a_damaged_copy_on_disk_and_offers_the_fallback_of_prefbase_json(self) -> None:
        good = {
            "format": 1,
            "kind": "definitions",
            "project": "demo",
            "savedAt": 0,
            "definitions": {"definition_version": 1, "segments": [{"key": "media", "preferences": []}]},
        }

        def with_definitions(definitions: Any) -> Dict[str, Any]:
            return {**good, "definitions": definitions}

        copies: Dict[str, str] = {
            "preferences is not a list": json.dumps(with_definitions({"definition_version": 1, "segments": [{"key": "media", "preferences": "damaged"}]})),
            "a segment is not an object": json.dumps(with_definitions({"definition_version": 1, "segments": ["media"]})),
            "a preference is not an object": json.dumps(with_definitions({"definition_version": 1, "segments": [{"key": "media", "preferences": ["genres"]}]})),
            "segments is not a list": json.dumps(with_definitions({"definition_version": 1, "segments": {"key": "media"}})),
            "no definition version": json.dumps(with_definitions({"segments": []})),
            "the definitions are not an object": json.dumps(with_definitions(["media"])),
            "another kind": json.dumps({**good, "kind": "segment"}),
            "another project": json.dumps({**good, "project": "other"}),
            "another format": json.dumps({**good, "format": 2}),
            "not JSON": "{\"format\": 1,",
            "NaN": '{"format": 1, "kind": "definitions", "project": "demo", "definitions": NaN}',
            "empty": "",
        }
        for name, text in copies.items():
            with self.subTest(name):
                server = self.server(segments=media())
                server.stop()
                cache_dir = self.dir()
                with open(definitions_path(cache_dir, "demo"), "w", encoding="utf-8") as handle:
                    handle.write(text)
                result = self.client(server, cache_dir=cache_dir, definition=shipped()).user("u1").segment("media").options("genres")
                assert result is not None
                self.assertEqual((result.source, result.fallback, result.stale), ("shipped", True, True))

    def test_treats_a_listed_preference_with_a_damaged_options_block_as_one_without_options(self) -> None:
        for damaged in ("x", {"items": "x", "source": "function"}, {"items": [], "source": 3}, {"source": "function"}):
            with self.subTest(damaged=damaged):
                server = self.server(segments=media())
                server.set_options("media", "genres", damaged)
                self.assertIsNone(self.client(server).user("u1").segment("media").options("genres"))

    def test_also_reads_the_fallback_from_a_saved_get_definitions_in_options_items(self) -> None:
        server = self.server(segments=media())
        server.stop()
        definition = shipped()
        genres = definition["segments"][0]["preferences"][0]
        del genres["functions"]
        genres["options"] = {"items": [{"value": "drama", "label": "Drama"}]}
        result = self.client(server, definition=definition).user("u1").segment("media").options("genres")
        self.assertEqual(result, Options([OptionItem("drama", "Drama")], "shipped", None, True, True))

    def test_keeps_only_the_items_it_can_read_and_a_label_only_when_it_is_text(self) -> None:
        server = self.server(segments=media())
        server.stop()
        definition = shipped(["a", 2, 3.5, True, {"value": "b", "label": 4}, {"value": None}, {"label": "no value"}, ["x"], None, float("inf")])
        result = self.client(server, definition=definition).user("u1").segment("media").options("genres")
        assert result is not None
        self.assertEqual(result.items, [OptionItem("a"), OptionItem(2), OptionItem(3.5), OptionItem(True), OptionItem("b")])

    def test_a_logger_that_calls_the_client_cannot_deadlock_options(self) -> None:
        server = self.server(segments=media())
        server.definition_version = 4  # the app's file is behind: the leader logs after its request
        holder: List[Any] = []

        class Reentrant:
            def __init__(self) -> None:
                self.lines: List[str] = []

            def warning(self, message: str) -> None:
                self.lines.append(message)
                try:
                    holder[0].definitions()
                except prefbase.PrefbaseUnavailableError:
                    pass  # the server is gone in the second part of the test
                holder[0].user("u1").segment("media").options("genres")

        logger = Reentrant()
        client = self.client(server, logger=logger, ttl=0, definition=shipped())
        holder.append(client)
        done = threading.Event()

        def read() -> None:
            client.user("u1").segment("media").options("genres")
            server.stop()
            client.user("u1").segment("media").options("genres")  # the outage warning calls the client too
            done.set()

        thread = threading.Thread(target=read, daemon=True)
        thread.start()
        self.assertTrue(done.wait(10), "options did not finish: a lock or a flight was held while the logger ran")
        self.assertEqual(len(logger.lines), 2)


class OptionsOnDiskTest(WorldCase):
    def test_keeps_the_definitions_in_a_file_that_never_meets_a_segments_file(self) -> None:
        server = self.server(segments=media())
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir)
        client.definitions()
        client.user("u1").segment("media").get_all()

        files = sorted(os.listdir(cache_dir))
        self.assertEqual(len(files), 2)
        self.assertTrue(all(re.match(r"^[0-9a-f]{64}\.python\.json$", f) for f in files), files)
        path = definitions_path(cache_dir, "demo")
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        with open(path, "r", encoding="utf-8") as handle:
            record = json.load(handle)
        self.assertEqual({k: record[k] for k in ("format", "kind", "project")}, {"format": 1, "kind": "definitions", "project": "demo"})
        self.assertEqual(record["definitions"]["segments"][0]["preferences"][0]["options"], GENRES)
        self.assertNotIn(server.token, json.dumps(record))

        # No segment key names the definitions file, whatever the user and the segment are called.
        segment_files = {
            copy_path(cache_dir, CopyKey("demo", user, segment))
            for user in (None, "definitions", "demo", "u1", "")
            for segment in ("definitions", "demo", "media", "")
        }
        self.assertNotIn(path, segment_files)

    def test_refuses_a_segments_file_as_the_definitions_and_the_definitions_file_as_a_segment(self) -> None:
        server = self.server(segments=media())
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir)
        client.definitions()
        client.user("u1").segment("media").get_all()
        segment_path = copy_path(cache_dir, CopyKey("demo", "u1", "media"))
        path = definitions_path(cache_dir, "demo")
        with open(segment_path, "rb") as handle:
            segment_bytes = handle.read()
        with open(path, "rb") as handle:
            definitions_bytes = handle.read()

        with open(path, "wb") as handle:
            handle.write(segment_bytes)
        self.assertIsNone(read_definitions_copy(cache_dir, "demo"))
        with open(path, "wb") as handle:
            handle.write(definitions_bytes)
        self.assertIsNotNone(read_definitions_copy(cache_dir, "demo"))
        with open(segment_path, "wb") as handle:
            handle.write(definitions_bytes)
        self.assertIsNone(read_copy(cache_dir, CopyKey("demo", "u1", "media")))

    def test_saves_the_definitions_after_every_request_and_leaves_no_temporary_file(self) -> None:
        server = self.server(segments=media())
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir, ttl=0)
        client.user("u1").segment("media").options("genres")
        server.set_options("media", "genres", {**GENRES, "items": [{"value": "noir"}]})
        client.user("u1").segment("media").options("genres")
        saved = read_definitions_copy(cache_dir, "demo")
        assert saved is not None
        self.assertEqual(saved["segments"][0]["preferences"][0]["options"]["items"], [{"value": "noir"}])
        self.assertTrue(all(f.endswith(".python.json") for f in os.listdir(cache_dir)))

    def test_warns_once_and_still_answers_when_the_disk_refuses_the_copy(self) -> None:
        server = self.server(segments=media())
        root = self.dir()
        blocker = os.path.join(root, "not-a-folder")
        with open(blocker, "w", encoding="utf-8") as handle:
            handle.write("a file where the folder should be")
        logger = CollectLogger()
        client = self.client(server, cache_dir=os.path.join(blocker, "cache"), logger=logger, ttl=0)
        for _ in range(3):
            result = client.user("u1").segment("media").options("genres")
            assert result is not None
            self.assertEqual(result.items, GENRE_ITEMS)
        self.assertEqual(len([line for line in logger.lines if "cannot save the copy on disk" in line]), 1)

    def test_does_not_save_or_keep_a_request_that_began_before_invalidate(self) -> None:
        server = self.server(segments=media())
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir)
        server.script(Delay(0.3))
        results: List[Any] = []
        thread = threading.Thread(target=lambda: results.append(client.definitions()), daemon=True)
        thread.start()
        deadline = threading.Event()
        while not server.requests and not deadline.wait(0.01):
            pass
        client.invalidate()
        thread.join(10)
        self.assertEqual(len(results), 1)  # the caller still gets its answer
        self.assertFalse(os.path.exists(definitions_path(cache_dir, "demo")))
        client.user("u1").segment("media").options("genres")
        self.assertEqual(definition_requests(server), 2)  # nothing was kept in memory either


class OptionsThreadsTest(WorldCase):
    def test_parallel_calls_with_a_short_ttl_and_invalidates_give_correct_answers(self) -> None:
        server = self.server(segments=media())
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir, ttl=0.005, definition=shipped())
        segment = client.user("u1").segment("media")

        def work(i: int) -> List[Any]:
            seen = []
            for n in range(12):
                if i % 4 == 0 and n % 3 == 0:
                    client.invalidate()
                elif i % 4 == 1:
                    client.definitions()
                seen.append(segment.options("genres"))
            return seen

        for answers in run_in_threads(8, work):
            self.assertTrue(all(answer == Options(GENRE_ITEMS, "function", FETCHED_AT, False, False) for answer in answers))
        saved = read_definitions_copy(cache_dir, "demo")
        assert saved is not None
        self.assertEqual(saved["definition_version"], 1)


class ValuesOfAPreferenceWithOptionsTest(WorldCase):
    def test_carries_not_offered_from_the_server_and_checks_only_the_type_and_the_constraints_against_prefbase_json(self) -> None:
        server = self.server(segments=media())
        # The user chose comedy when the options offered it. They no longer do.
        server.set_stored("media", "u1", "genres", ["comedy"])
        logger = CollectLogger()
        state = self.client(server, definition=shipped(["drama"]), logger=logger).user("u1").segment("media").get_all()
        self.assertEqual(state.values["genres"], ["comedy"])
        self.assertEqual(state.sources["genres"], "user")
        self.assertEqual(state.meta["genres"], {"not_offered": True})
        # The SDK did not treat the fallback list as an enum.
        self.assertEqual(logger.lines, [])

    def test_keeps_not_offered_next_to_the_other_marks_of_the_key(self) -> None:
        server = self.server(segments=media())
        server.set_stored("media", "u1", "genres", ["comedy"])
        server.segments[0]["preferences"][0]["state"] = "deprecated"
        state = self.client(server, logger=CollectLogger()).user("u1").segment("media").get_all()
        self.assertEqual(set(state.meta["genres"]), {"not_offered", "deprecated"})

    def test_still_replaces_a_value_that_breaks_the_type_of_prefbase_json(self) -> None:
        server = self.server(segments=media())
        server.set_stored("media", "u1", "genres", ["drama", "western", "noir"])
        definition = shipped()
        definition["segments"][0]["preferences"][0]["constraints"] = {"maxItems": 2}
        state = self.client(server, definition=definition, logger=CollectLogger()).user("u1").segment("media").get_all()
        self.assertEqual(state.values["genres"], [])
        self.assertEqual(state.sources["genres"], "incompatible")

    def test_rejects_a_write_of_a_value_that_is_not_on_offer_with_prefbase_error_not_offered(self) -> None:
        server = self.server(segments=media())
        genres = self.client(server).user("u1").segment("media")
        with self.assertRaises(prefbase.PrefbaseError) as raised:
            genres.set({"genres": ["comedy"]})
        error = raised.exception
        self.assertEqual((error.status, error.code, error.key, error.expected), (422, "not_offered", "genres", "one of the options in the definitions"))
        self.assertEqual(genres.set({"genres": ["western"]}).values["genres"], ["western"])


if __name__ == "__main__":
    unittest.main()
