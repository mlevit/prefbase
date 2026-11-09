import json
import os
import pathlib
import re
import stat
import threading
import unittest
from typing import Callable, List, Tuple

from helpers import CollectLogger, WorldCase, shipped_from

import prefbase
from prefbase._disk import CopyKey, copy_path, read_copy, write_copy
from prefbase._state import RawState

KEY = CopyKey("demo", "u1", "settings")


def state(revision: int, font_size: int = 14) -> RawState:
    return RawState({"font_size": font_size}, {"font_size": "default"}, {}, revision)


class CopyOnDiskTest(WorldCase):
    def test_writes_one_file_per_project_user_and_segment_with_mode_0600_in_a_folder_made_on_demand(self) -> None:
        server = self.server()
        root = self.dir()
        cache_dir = os.path.join(root, "deep", "cache")
        client = self.client(server, cache_dir=cache_dir)

        client.user("u1").segment("settings").get_all()
        client.user("u2").segment("settings").get_all()
        client.segment("global").get_all()

        files = os.listdir(cache_dir)
        self.assertEqual(len(files), 3)
        # `.python.json` is not the Node SDK's `.json`, so a folder that both use holds two kinds of file.
        self.assertTrue(all(re.match(r"^[0-9a-f]{64}\.python\.json$", f) for f in files), files)

        path = copy_path(cache_dir, KEY)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(cache_dir).st_mode), 0o700)

        with open(path, "r", encoding="utf-8") as handle:
            record = json.load(handle)
        self.assertEqual({k: record[k] for k in ("format", "project", "user", "segment")}, {"format": 1, "project": "demo", "user": "u1", "segment": "settings"})
        self.assertEqual(record["state"]["revision"], 0)
        self.assertEqual(record["state"]["values"]["theme"], "light")
        # The token is not in the file.
        self.assertNotIn(server.token, json.dumps(record))

    def test_takes_a_path_object_as_cache_dir(self) -> None:
        server = self.server()
        cache_dir = pathlib.Path(self.dir()) / "cache"
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").get_all()
        self.assertEqual(len(os.listdir(cache_dir)), 1)

    def test_keeps_a_user_id_such_as_dot_dot_slash_x_inside_the_folder(self) -> None:
        server = self.server()
        root = self.dir()
        cache_dir = os.path.join(root, "cache")
        self.client(server, cache_dir=cache_dir).user("../../x/../../etc/passwd").segment("settings").get_all()
        self.assertEqual(os.listdir(root), ["cache"])
        files = os.listdir(cache_dir)
        self.assertEqual(len(files), 1)
        self.assertNotIn("passwd", files[0])

    def test_saves_the_state_after_a_write_and_leaves_no_temporary_file(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        segment = self.client(server, cache_dir=cache_dir).user("u1").segment("settings")
        segment.get_all()
        segment.set({"font_size": 30})

        saved = read_copy(cache_dir, KEY)
        assert saved is not None
        self.assertEqual((saved.values["font_size"], saved.revision), (30, 1))
        self.assertTrue(all(f.endswith(".python.json") for f in os.listdir(cache_dir)))

    def test_is_written_atomically_a_reader_never_sees_half_a_file_while_it_is_replaced(self) -> None:
        cache_dir = self.dir()
        write_copy(cache_dir, KEY, state(0))
        big = lambda revision: RawState({"text": "x" * 400_000}, {"text": "user"}, {}, revision)  # noqa: E731

        writing = threading.Event()
        writing.set()
        failures: List[str] = []

        def write_many() -> None:
            try:
                for i in range(40):
                    write_copy(cache_dir, KEY, big(i + 1))
            finally:
                writing.clear()

        thread = threading.Thread(target=write_many)
        thread.start()
        reads = 0
        while writing.is_set():
            if read_copy(cache_dir, KEY) is None:
                failures.append("a half file")
            reads += 1
        thread.join(30)
        self.assertEqual(failures, [])
        self.assertGreater(reads, 0)
        self.assertEqual([f for f in os.listdir(cache_dir) if f.endswith(".tmp")], [])

    def test_removes_its_temporary_file_when_the_write_fails(self) -> None:
        cache_dir = self.dir()
        circular: dict = {}
        circular["self"] = circular
        with self.assertRaises(ValueError):
            write_copy(cache_dir, KEY, RawState(circular, {}, {}, 0))
        self.assertEqual(os.listdir(cache_dir), [])

    def test_writes_what_memory_holds_now_so_an_older_state_never_replaces_a_newer_one(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        client = self.client(server, cache_dir=cache_dir)
        segment = client.user("u1").segment("settings")
        segment.set({"font_size": 20})
        newer = segment.set({"font_size": 25})
        self.assertEqual(newer.revision, 2)

        # A thread that saved the first write late would call this with the older state.
        client._persist(client._slot("settings", "u1"), state(1, 20))
        saved = read_copy(cache_dir, KEY)
        assert saved is not None
        self.assertEqual((saved.revision, saved.values["font_size"]), (2, 25))


class UnusableCopyTest(WorldCase):
    DAMAGE: List[Tuple[str, Callable[[str], str]]] = [
        ("an empty file", lambda valid: ""),
        ("text that is not JSON", lambda valid: "this is not json"),
        ("a file cut in half", lambda valid: valid[: len(valid) // 2]),
        ("a JSON array", lambda valid: "[]"),
        ("a record of another format", lambda valid: valid.replace('"format":1', '"format":2')),
        ("a record of another user", lambda valid: valid.replace('"user":"u1"', '"user":"u2"')),
        ("a record of another segment", lambda valid: valid.replace('"segment":"settings"', '"segment":"global"')),
        ("a record without a state", lambda valid: json.dumps({"format": 1, "project": "demo", "user": "u1", "segment": "settings"})),
        ("a state of the wrong shape", lambda valid: json.dumps({"format": 1, "project": "demo", "user": "u1", "segment": "settings", "state": {"values": [], "sources": {}, "meta": {}, "revision": 1}})),
        ("a state with a text revision", lambda valid: json.dumps({"format": 1, "project": "demo", "user": "u1", "segment": "settings", "state": {"values": {}, "sources": {}, "meta": {}, "revision": "1"}})),
        ("a state with NaN in it", lambda valid: '{"format":1,"project":"demo","user":"u1","segment":"settings","state":{"values":{"a":NaN},"sources":{},"meta":{},"revision":1}}'),
    ]

    def test_ignores_a_damaged_copy_and_falls_back_to_prefbase_json(self) -> None:
        for name, damage in self.DAMAGE:
            with self.subTest(name):
                server = self.server()
                cache_dir = self.dir()
                definition = shipped_from(server)
                self.client(server, cache_dir=cache_dir).user("u1").segment("settings").set({"font_size": 33})
                path = copy_path(cache_dir, KEY)
                with open(path, "r", encoding="utf-8") as handle:
                    valid = handle.read()
                self.assertNotEqual(damage(valid), valid)
                with open(path, "w", encoding="utf-8") as handle:
                    handle.write(damage(valid))
                server.stop()

                read = self.client(server, cache_dir=cache_dir, definition=definition).user("u1").segment("settings").get_all()
                self.assertEqual(read.values["font_size"], 14)
                self.assertTrue(read.stale)

                # Without prefbase.json there is nothing left.
                bare = self.client(server, cache_dir=cache_dir).user("u1").segment("settings")
                with self.assertRaises(prefbase.PrefbaseUnavailableError):
                    bare.get_all()

    def test_replaces_a_damaged_copy_at_the_next_good_read(self) -> None:
        server = self.server()
        cache_dir = self.dir()
        with open(copy_path(cache_dir, KEY), "w", encoding="utf-8") as handle:
            handle.write("garbage")
        self.client(server, cache_dir=cache_dir).user("u1").segment("settings").get_all()
        saved = read_copy(cache_dir, KEY)
        assert saved is not None
        self.assertEqual(saved.revision, 0)

    def test_does_not_fail_a_read_or_a_write_when_the_folder_cannot_be_made_and_warns_once(self) -> None:
        server = self.server()
        root = self.dir()
        blocker = os.path.join(root, "file")
        with open(blocker, "w", encoding="utf-8") as handle:
            handle.write("x")
        logger = CollectLogger()
        cache_dir = os.path.join(blocker, "cache")
        segment = self.client(server, cache_dir=cache_dir, logger=logger).user("u1").segment("settings")

        self.assertFalse(segment.get_all().stale)
        self.assertEqual(segment.set({"font_size": 20}).values["font_size"], 20)
        self.client(server, cache_dir=cache_dir, logger=logger).user("u2").segment("settings").get_all()
        self.assertEqual(len(logger.lines), 1)
        self.assertIn("cannot save the copy on disk", logger.lines[0])
        self.assertIn("ENOTDIR", logger.lines[0])

    def test_a_cache_dir_that_is_a_file_does_not_stop_a_cold_start_from_getting_the_defaults(self) -> None:
        server = self.server()
        path = os.path.join(self.dir(), "file")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("x")
        definition = shipped_from(server)
        server.stop()
        read = self.client(server, cache_dir=path, definition=definition).user("u1").segment("settings").get_all()
        self.assertEqual((read.values["font_size"], read.stale), (14, True))


if __name__ == "__main__":
    unittest.main()
