"""Boots the built Prefbase server on a free port with a scratch SQLite file, and seeds one project through its admin API.

A test that uses it is skipped, with the reason, when the server is not built (``bun run build``) or
there is no ``node``. The golden replay is the drift guard that always runs. This is the check against the real thing.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from typing import Any, Dict, Optional

from helpers import SDK_ROOT

from prefbase._http import urllib_transport

MAIN = os.path.join(SDK_ROOT, "..", "..", "server", "dist", "main.js")

#: One project with a user-scope segment (a deprecated key among its preferences) and a project-scope segment.
DEFINITION: Dict[str, Any] = {
    "project": "demo",
    "definition_version": 0,
    "segments": [
        {
            "key": "prefs",
            "scope": "user",
            "preferences": [
                {"key": "theme", "type": "string", "default": "light", "constraints": {"enum": ["light", "dark", "system"]}},
                {"key": "font_size", "type": "int", "default": 14, "constraints": {"min": 8, "max": 40}},
                {"key": "tags", "type": "list", "element": {"type": "string"}, "default": [], "constraints": {"maxItems": 5}},
                {"key": "old_mode", "type": "bool", "default": False, "state": "deprecated", "replacedBy": "prefs/theme"},
            ],
        },
        {"key": "site", "scope": "project", "preferences": [{"key": "motd", "type": "string", "nullable": True, "default": None, "constraints": {"maxLength": 200}}]},
    ],
}


class RealServer:
    """A running server. ``url``, ``rw_token`` and ``ro_token`` are what a test needs."""

    def __init__(self) -> None:
        node = shutil.which("node")
        if node is None or not os.path.isfile(MAIN):
            raise unittest.SkipTest("the real-server test needs `node` and the built server (bun run build)")
        self.dir = tempfile.mkdtemp(prefix="prefbase-real-")
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        # No PREFBASE_* variable of the caller reaches the scratch server, so it can never open a real database.
        env = {k: v for k, v in os.environ.items() if not k.startswith("PREFBASE_")}
        env.update(
            PREFBASE_DATABASE_URL="sqlite:" + os.path.join(self.dir, "scratch.db"),
            PREFBASE_PORT=str(port),
            PREFBASE_BIND="127.0.0.1",
            PREFBASE_LOG_LEVEL="silent",
        )
        self.process = subprocess.Popen([node, MAIN], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            self._wait_until_healthy()
            self._seed()
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        self.process.terminate()
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()
        shutil.rmtree(self.dir, ignore_errors=True)

    def _wait_until_healthy(self) -> None:
        for _ in range(100):
            if self.process.poll() is not None:
                raise RuntimeError(f"the server exited with code {self.process.returncode}")
            try:
                if urllib_transport("GET", self.url + "/health", {}, None, 1.0).status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.1)
        raise RuntimeError("the server did not answer /health in 10 s")

    def _admin(self, method: str, path: str, body: Dict[str, Any], cookie: Optional[str]) -> Any:
        headers = {"Content-Type": "application/json", "Origin": self.url}  # a cookie request must prove it is same-origin
        if cookie:
            headers["Cookie"] = cookie
        response = urllib_transport(method, self.url + path, headers, json.dumps(body).encode("utf-8"), 10.0)
        if response.status not in (200, 201):
            raise RuntimeError(f"{method} {path} answered {response.status}: {response.body[:200]!r}")
        self.cookie_header = response.headers.get("set-cookie", "")
        return json.loads(response.body)

    def _seed(self) -> None:
        self._admin("POST", "/api/admin/setup", {"username": "admin", "password": "a-long-scratch-password"}, None)
        cookie = self.cookie_header.split(";")[0]
        options = {"definition": DEFINITION, "createProject": True}
        plan = self._admin("POST", "/api/admin/projects/demo/definition/plan", options, cookie)
        self._admin("PUT", "/api/admin/projects/demo/definition", {**options, "plan_hash": plan["plan_hash"]}, cookie)
        self.rw_token = self._admin("POST", "/api/admin/projects/demo/tokens", {"name": "python rw", "scope": "rw"}, cookie)["token"]
        self.ro_token = self._admin("POST", "/api/admin/projects/demo/tokens", {"name": "python ro", "scope": "ro"}, cookie)["token"]
