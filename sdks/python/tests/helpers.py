"""Shared test code: the import path, a movable clock, a collecting logger and a base class with a fake server.

Every test module imports this module before it imports ``prefbase``. The repository has a ``prefbase`` folder at its
root that is not a package, so the path of the SDK must come first.
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest
from typing import Any, List, Optional
from unittest import mock

SDK_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if not sys.path or sys.path[0] != SDK_ROOT:
    sys.path.insert(0, SDK_ROOT)

import prefbase  # noqa: E402
from prefbase._warn import reset_warnings  # noqa: E402

from fake_server import FakeServer  # noqa: E402


class Clock:
    """The SDK's TTL clock, moved by hand. No test sleeps to expire a TTL."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class CollectLogger:
    """A logger that keeps what it is given."""

    def __init__(self) -> None:
        self.lines: List[str] = []

    def warning(self, message: str) -> None:
        self.lines.append(message)


class WorldCase(unittest.TestCase):
    """A test case that starts fake servers, makes folders and clients, and cleans up after itself."""

    maxDiff = None

    def setUp(self) -> None:
        reset_warnings()
        self.addCleanup(reset_warnings)
        # The retry waits 0.1 s between its two attempts. A test does not need to wait.
        patcher = mock.patch("prefbase._http._sleep", lambda seconds: None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def clock(self) -> Clock:
        clock = Clock()
        patcher = mock.patch("prefbase.client._monotonic", clock)
        patcher.start()
        self.addCleanup(patcher.stop)
        return clock

    def server(self, **options: Any) -> FakeServer:
        server = FakeServer(**options)
        self.addCleanup(server.close)
        return server

    def dir(self) -> str:
        path = tempfile.mkdtemp(prefix="prefbase-sdk-")
        self.addCleanup(shutil.rmtree, path, True)
        return path

    def client(self, server: FakeServer, **options: Any) -> "prefbase.Prefbase":
        # A logger that keeps the lines, so a warning does not print in the middle of the test run.
        settings: dict = {"url": server.url, "token": server.token, "project": server.project, "logger": CollectLogger()}
        settings.update(options)
        return prefbase.Prefbase(**settings)


def find_preference(server: FakeServer, segment: str, key: str) -> dict:
    for seg in server.segments:
        if seg["key"] == segment:
            for pref in seg["preferences"]:
                if pref["key"] == key:
                    return pref
    raise KeyError(f"no preference {segment}.{key}")


def shipped_from(server: FakeServer, definition_version: Optional[int] = None) -> dict:
    """A ``prefbase.json`` the way an app ships it: the server's definitions without state, version and description."""
    import copy

    return {
        "project": server.project,
        "definition_version": server.definition_version if definition_version is None else definition_version,
        "segments": [
            {
                "key": seg["key"],
                "scope": seg["scope"],
                "preferences": [
                    {
                        "key": pref["key"],
                        "type": pref["def"]["type"],
                        **({"element": copy.deepcopy(pref["def"]["element"])} if "element" in pref["def"] else {}),
                        "nullable": pref["def"].get("nullable") is True,
                        "default": copy.deepcopy(pref["def"]["default"]),
                        **({"constraints": copy.deepcopy(pref["def"]["constraints"])} if "constraints" in pref["def"] else {}),
                    }
                    for pref in seg["preferences"]
                ],
            }
            for seg in server.segments
        ],
    }
