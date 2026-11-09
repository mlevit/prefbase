"""A replay server for the golden contract files (``server/test/fixtures/contract/*.json``).

The format is in `the upstream design notes`, "Golden contract files". It serves one file: each request that arrives must
match the next step, and the answer is the recorded response. A request that differs is written to ``problems``, and
the server still sends the recorded answer, so the replay goes on and the test reports every difference at the end.

It ignores ``before``, which only the server's own test acts on.
"""

from __future__ import annotations

import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Mapping, Optional

#: The tokens a file names with ``{{TOKEN}}`` and the rest. The values are made up: the replay server accepts any.
REPLAY_TOKENS: Dict[str, str] = {
    "TOKEN": "pbp_replay_rw_token",
    "RO_TOKEN": "pbp_replay_ro_token",
    "OTHER_TOKEN": "pbp_replay_other_token",
    "REVOKED_TOKEN": "pbp_replay_revoked_token",
    "ADMIN_TOKEN": "pba_replay_admin_token",
}


def fill(text: str, variables: Mapping[str, str]) -> str:
    """Replaces each ``{{name}}`` with its value. It raises for a name it does not know, so a typo in a file fails the test."""

    def replace(match: "re.Match[str]") -> str:
        name = match.group(1)
        if name not in variables:
            raise KeyError(f"the golden file uses {{{{{name}}}}}, which no earlier step captured")
        return variables[name]

    return re.sub(r"\{\{(\w+)\}\}", replace, text)


def header_of(headers: Optional[Mapping[str, Any]], name: str) -> Any:
    """A header of a request or response record, by name without regard to case."""
    for key, value in (headers or {}).items():
        if key.lower() == name.lower():
            return value
    return None


def canonical(value: Any) -> str:
    """JSON text that tells ``1`` from ``true`` and from ``1.0``, which Python's ``==`` does not."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


class Replay:
    def __init__(self, file: Mapping[str, Any]) -> None:
        self.file = file
        #: The value of each ``{{name}}``: the tokens, and what the steps captured so far.
        self.vars: Dict[str, str] = dict(REPLAY_TOKENS)
        #: What did not match, one line each.
        self.problems: List[str] = []
        self._index = 0
        self._lock = threading.Lock()
        replay = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def _serve(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length).decode("utf-8") if length else ""
                replay._answer(self, body)

            do_GET = _serve
            do_PATCH = _serve
            do_POST = _serve

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def served(self) -> int:
        """How many requests arrived."""
        return self._index

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def _answer(self, h: BaseHTTPRequestHandler, body: str) -> None:
        with self._lock:
            at = self._index
            self._index += 1
            steps = self.file["steps"]
            step = steps[at] if at < len(steps) else None
            label = f"{self.file['name']} step {at + 1}"
            if step is None:
                self.problems.append(f"{label}: the file has no such step, but {h.command} {h.path} arrived")
                h.send_response(599)
                h.send_header("Content-Length", "0")
                h.end_headers()
                return
            try:
                self._compare(step, h, body, label)
            except Exception as error:  # noqa: BLE001 - a typo in a file is a problem to report
                self.problems.append(f"{label}: {error!r}")
            for name, spec in (step.get("capture") or {}).items():
                value = self._capture(step, spec)
                if value is None:
                    self.problems.append(f"{label}: nothing to capture for {name} from {spec}")
                else:
                    self.vars[name] = value
        response = step["response"]
        text = b"" if "body" not in response else json.dumps(response["body"]).encode("utf-8")
        h.send_response(response["status"])
        if "body" in response:
            h.send_header("Content-Type", "application/json")
        # A null header value means "the answer must not have it", so it is not sent.
        for name, value in (response.get("headers") or {}).items():
            if value is not None:
                h.send_header(name, value)
        h.send_header("Content-Length", str(len(text)))
        h.end_headers()
        h.wfile.write(text)

    def _compare(self, step: Mapping[str, Any], h: BaseHTTPRequestHandler, body: str, label: str) -> None:
        request = step["request"]
        want_path = fill(request["path"], self.vars)
        if h.command != request["method"]:
            self.problems.append(f"{label}: method {h.command}, the file says {request['method']}")
        if h.path != want_path:
            self.problems.append(f"{label}: path {h.path}, the file says {want_path}")
        # Only the headers a file lists are compared.
        for name, value in request["headers"].items():
            want = fill(value, self.vars)
            got = h.headers.get(name)
            if got != want:
                self.problems.append(f"{label}: header {name} is {json.dumps(got)}, the file says {json.dumps(want)}")
        if "body" not in request:
            if body != "":
                self.problems.append(f"{label}: the request has a body, the file says it has none")
        else:
            try:
                same = body != "" and canonical(json.loads(body)) == canonical(request["body"])
            except ValueError:
                same = False
            if not same:
                self.problems.append(f"{label}: body {body}, the file says {json.dumps(request['body'])}")

    @staticmethod
    def _capture(step: Mapping[str, Any], spec: str) -> Optional[str]:
        """``headers.<name>`` or ``body.<dotted.path>`` of the recorded response."""
        response = step["response"]
        if spec.startswith("headers."):
            value = header_of(response.get("headers"), spec[len("headers.") :])
            return value if isinstance(value, str) else None
        if not spec.startswith("body."):
            return None
        value = response.get("body")
        for part in spec[len("body.") :].split("."):
            if not isinstance(value, dict):
                return None
            value = value.get(part)
        if isinstance(value, bool):
            return "true" if value else "false"
        return str(value) if isinstance(value, (str, int, float)) else None
