"""A fake Prefbase server for the SDK tests, on ``http.server`` in a thread.

It speaks the ``/api/v1`` contract: bearer auth (401, 403), the segment GET with an ETag that is a hash of the whole
body and 304 on a matching ``If-None-Match``, PATCH with ``If-Match`` (412), validation (422), the options of a
preference (``not_offered`` on a read and a write), ``definitions`` and ``explain``. It records every request. It is for
what a recording cannot say: an outage, a timeout, a default that changes between two reads. The golden replay and the
real server cover the contract itself.

Its validation uses the SDK's own ``check_value``, so its 422 answers have the right shape but not always the server's
exact code. The real-server test checks the real codes.
"""

from __future__ import annotations

import base64
import hashlib
import json
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, NamedTuple, Optional, Tuple

from prefbase._validate import check_value

TOKEN = "pbp_test_token_0123456789abcdef"


class Status(NamedTuple):
    """Answer with this status instead of routing the request."""

    status: int
    body: Any = None


class Drop(NamedTuple):
    """Close the connection without an answer."""


class Hang(NamedTuple):
    """Never answer, until the server stops."""


class Delay(NamedTuple):
    """Wait, then route the request."""

    seconds: float


Behavior = Any


def standard_segments() -> List[Dict[str, Any]]:
    """The definitions most tests use."""
    return [
        {
            "key": "settings",
            "scope": "user",
            "preferences": [
                {"key": "theme", "def": {"type": "string", "default": "light", "constraints": {"enum": ["light", "dark"]}}},
                {"key": "font_size", "def": {"type": "int", "default": 14, "constraints": {"min": 8, "max": 40}}},
                {"key": "notifications", "def": {"type": "bool", "default": True}},
                {"key": "timezone", "def": {"type": "string", "nullable": True, "default": None}},
                {"key": "ratio", "def": {"type": "double", "default": 1.5}},
                {"key": "tags", "def": {"type": "list", "element": {"type": "string"}, "default": [], "constraints": {"maxItems": 5}}},
                {
                    "key": "children",
                    "def": {
                        "type": "list",
                        "element": {"type": "object", "fields": {"name": {"type": "string", "required": True}, "age": {"type": "int"}}},
                        "default": [],
                    },
                },
                {"key": "limits", "def": {"type": "map", "element": {"type": "int"}, "default": {}}},
            ],
        },
        {"key": "global", "scope": "project", "preferences": [{"key": "site_name", "def": {"type": "string", "default": "Prefbase"}}]},
    ]


def etag_of(body: Any) -> str:
    """The ETag of a body: a hash of the whole body as sent, in quotes. For a segment that covers ``revision`` too."""
    text = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    digest = base64.urlsafe_b64encode(hashlib.sha256(text.encode("utf-8")).digest()).decode("ascii").rstrip("=")
    return f'"{digest[:22]}"'


def _offered(pref: Dict[str, Any], value: Any) -> bool:
    """True when a value is on offer: a preference without options offers every value, and every item of a list must be offered."""
    if "options" not in pref or value is None:
        return True
    on_offer = {json.dumps(item["value"]) for item in pref["options"]["items"]}
    return all(json.dumps(v) in on_offer for v in value) if isinstance(value, list) else json.dumps(value) in on_offer


def _matches(header: Optional[str], etag: str) -> bool:
    """``If-None-Match``: ``*``, or tags separated by commas. The comparison is weak, so ``W/"x"`` matches ``"x"``."""
    if header is None:
        return False
    tags = [tag.strip() for tag in header.split(",")]
    return "*" in tags or any((tag[2:] if tag.startswith("W/") else tag) == etag for tag in tags)


class FakeServer:
    def __init__(
        self,
        token: str = TOKEN,
        project: str = "demo",
        segments: Optional[List[Dict[str, Any]]] = None,
        read_only: bool = False,
    ) -> None:
        self.token = token
        self.project = project
        self.segments = segments if segments is not None else standard_segments()
        self.read_only = read_only
        self.definition_version = 1
        #: Every request, in order: ``method``, ``path``, ``headers`` (lower-case names), ``body``, ``status``, ``etag``.
        self.requests: List[Dict[str, Any]] = []
        self._scripted: List[Behavior] = []
        self._permanent: Optional[Behavior] = None
        self._stored: Dict[Tuple[str, str], Dict[str, str]] = {}
        self._revisions: Dict[Tuple[str, str], int] = {}
        self._lock = threading.Lock()
        self._port = 0
        self.url = ""
        self._release = threading.Event()
        self._start()

    # ---- Control ---------------------------------------------------------------------------------------------

    def script(self, *behaviors: Behavior) -> None:
        """The next requests get these behaviors, one each, in order."""
        self._scripted.extend(behaviors)

    def always(self, behavior: Optional[Behavior]) -> None:
        """Every request gets this behavior until it is set to None."""
        self._permanent = behavior

    def set_default(self, segment: str, key: str, value: Any) -> None:
        """Changes the default of a published preference."""
        pref = self.preference(segment, key)
        pref["def"] = {**pref["def"], "default": value}

    def set_options(self, segment: str, key: str, options: Dict[str, Any]) -> None:
        """Changes the options on offer of a preference, as a function's new result would. ``options`` is what the
        definitions send: ``items`` (each ``{value, label?}``), ``source``, ``fetchedAt`` and ``stale``."""
        self.preference(segment, key)["options"] = options

    def set_stored(self, segment: str, user: Optional[str], key: str, value: Any) -> None:
        """Stores a value without validation, as an older definition would have allowed it."""
        self._slot(segment, user)[key] = json.dumps(value)

    def preference(self, segment: str, key: str) -> Dict[str, Any]:
        for seg in self.segments:
            if seg["key"] == segment:
                for pref in seg["preferences"]:
                    if pref["key"] == key:
                        return pref
        raise KeyError(f"no preference {segment}.{key}")

    def stop(self) -> None:
        """Stops listening. The port stays reserved for ``restart``."""
        self._release.set()
        self._server.shutdown()
        self._server.server_close()

    def restart(self) -> None:
        self._release = threading.Event()
        self._start()

    def close(self) -> None:
        self.stop()

    def _start(self) -> None:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def _serve(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length).decode("utf-8") if length else ""
                fake._handle(self, body)

            do_GET = _serve
            do_PATCH = _serve
            do_POST = _serve
            do_PUT = _serve
            do_DELETE = _serve

        self._server = ThreadingHTTPServer(("127.0.0.1", self._port), Handler)
        self._server.daemon_threads = True
        self._port = self._server.server_address[1]
        self.url = f"http://127.0.0.1:{self._port}"
        thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()

    # ---- Requests --------------------------------------------------------------------------------------------

    def _slot(self, segment: str, user: Optional[str]) -> Dict[str, str]:
        return self._stored.setdefault((segment, user or ""), {})

    def _handle(self, h: BaseHTTPRequestHandler, body: str) -> None:
        url = urllib.parse.urlsplit(h.path)
        record: Dict[str, Any] = {
            "method": h.command,
            "path": url.path,
            "headers": {name.lower(): value for name, value in h.headers.items()},
            "body": body,
            "status": None,
            "etag": None,
        }
        with self._lock:
            self.requests.append(record)
            behavior = self._scripted.pop(0) if self._scripted else self._permanent
        if isinstance(behavior, Drop):
            h.close_connection = True
            h.connection.close()
            return
        if isinstance(behavior, Hang):
            self._release.wait(30)
            h.close_connection = True
            return
        if isinstance(behavior, Status):
            self._send(h, record, behavior.status, behavior.body)
            return
        if isinstance(behavior, Delay):
            time.sleep(behavior.seconds)
        try:
            self._route(h, record, url.path, body)
        except Exception as error:  # noqa: BLE001 - a bug in the fake shows as a 500 and a line on stderr
            self._send(h, record, 500, {"error": "internal error", "code": "internal"})
            print("fake server bug:", repr(error))

    def _send(self, h: BaseHTTPRequestHandler, record: Dict[str, Any], status: int, body: Any = None, etag: Optional[str] = None) -> None:
        text = b"" if body is None else json.dumps(body).encode("utf-8")
        # Recorded before the client can see the response, so a test reads it without a race.
        record["status"] = status
        if etag is not None:
            record["etag"] = etag
        h.send_response(status)
        if body is not None:
            h.send_header("Content-Type", "application/json")
        h.send_header("Cache-Control", "no-cache")
        if etag is not None:
            h.send_header("ETag", etag)
        h.send_header("Content-Length", str(len(text)))
        h.end_headers()
        h.wfile.write(text)

    def _fail(self, h: BaseHTTPRequestHandler, record: Dict[str, Any], status: int, code: str, error: str, hint: str, **extra: str) -> None:
        self._send(h, record, status, {"error": error, "code": code, **extra, "hint": hint})

    def _route(self, h: BaseHTTPRequestHandler, record: Dict[str, Any], path: str, body: str) -> None:
        method = h.command
        if path == "/health":
            return self._send(h, record, 200, {"status": "ok"})
        if record["headers"].get("authorization") != f"Bearer {self.token}":
            return self._fail(h, record, 401, "unauthorized", "missing or invalid token", "send Authorization: Bearer <project token>")
        parts = [urllib.parse.unquote(p) for p in path.split("/") if p != ""]
        if parts[:3] != ["api", "v1", "projects"] or len(parts) < 4:
            return self._fail(h, record, 404, "not_found", "no such route", "see /openapi.json")
        if parts[3] != self.project:
            return self._fail(h, record, 403, "forbidden_project", "this token belongs to another project", "use the token of this project")
        if self.read_only and method != "GET":
            return self._fail(h, record, 403, "token_read_only", "this token is read only", "use a read-write token")

        rest = parts[4:]
        if rest == ["definitions"] and method == "GET":
            return self._definitions(h, record)
        user: Optional[str] = None
        tail = rest
        if len(rest) >= 2 and rest[0] == "users":
            user, tail = rest[1], rest[2:]
        if len(tail) < 2 or tail[0] != "segments":
            return self._fail(h, record, 404, "not_found", "no such route", "see /openapi.json")
        segment = next((s for s in self.segments if s["key"] == tail[1]), None)
        if segment is None:
            return self._fail(h, record, 404, "segment_not_found", "the project has no such segment", "list the segments with GET /definitions")
        if segment["scope"] == "project" and user is not None:
            return self._fail(h, record, 400, "user_not_allowed", "a project-scope segment takes no user", "remove the user from the path")
        if segment["scope"] == "user" and user is None:
            return self._fail(h, record, 400, "user_required", "a user-scope segment needs a user", "use /users/{user}/segments/{segment}")
        if len(tail) == 4 and tail[2] == "explain" and method == "GET":
            return self._explain(h, record, segment, user, tail[3])
        if len(tail) != 2:
            return self._fail(h, record, 404, "not_found", "no such route", "see /openapi.json")
        if method == "GET":
            return self._get_segment(h, record, segment, user)
        if method == "PATCH":
            return self._patch_segment(h, record, segment, user, body)
        return self._fail(h, record, 404, "not_found", "no such route", "see /openapi.json")

    @staticmethod
    def _served(segment: Dict[str, Any]) -> List[Dict[str, Any]]:
        return [p for p in segment["preferences"] if p.get("state", "public") in ("public", "deprecated")]

    def _resolve(self, segment: Dict[str, Any], user: Optional[str]) -> Dict[str, Any]:
        """The segment as a reader gets it. A stored value that no longer fits is ignored."""
        slot = self._slot(segment["key"], user)
        values: Dict[str, Any] = {}
        sources: Dict[str, str] = {}
        meta: Dict[str, Dict[str, Any]] = {}
        for pref in self._served(segment):
            value, source = pref["def"]["default"], "default"
            text = slot.get(pref["key"])
            if text is not None:
                candidate = json.loads(text)
                if check_value({**pref["def"], "nullable": pref["def"].get("nullable") is True}, candidate) is None:
                    value, source = candidate, segment["scope"]
                    # A stored value that the options no longer offer is still served, and marked.
                    if not _offered(pref, candidate):
                        meta[pref["key"]] = {"not_offered": True}
                else:
                    meta[pref["key"]] = {"invalid_override": True}
            values[pref["key"]], sources[pref["key"]] = value, source
            if pref.get("state") == "deprecated":
                meta[pref["key"]] = {
                    **meta.get(pref["key"], {}),
                    "deprecated": pref.get("deprecated") or {"since": 1_700_000_000_000, "sunset": None, "replacedBy": None},
                }
        revision = self._revisions.get((segment["key"], user or ""), 0)
        return {"values": values, "sources": sources, "meta": meta, "revision": revision}

    def _get_segment(self, h: BaseHTTPRequestHandler, record: Dict[str, Any], segment: Dict[str, Any], user: Optional[str]) -> None:
        resolved = self._resolve(segment, user)
        etag = etag_of(resolved)
        if _matches(record["headers"].get("if-none-match"), etag):
            return self._send(h, record, 304, None, etag)
        self._send(h, record, 200, resolved, etag)

    def _patch_segment(self, h: BaseHTTPRequestHandler, record: Dict[str, Any], segment: Dict[str, Any], user: Optional[str], text: str) -> None:
        if not str(record["headers"].get("content-type", "")).startswith("application/json"):
            return self._fail(h, record, 415, "unsupported_media_type", "send application/json", "set Content-Type: application/json")
        try:
            change = json.loads(text)
        except ValueError:
            return self._fail(h, record, 400, "invalid_request", "the body is not JSON", "send { set?, unset? }")
        to_set = change.get("set") or {}
        to_unset = change.get("unset") or []
        if not to_set and not to_unset:
            return self._fail(h, record, 400, "invalid_request", "the write changes nothing", "send set or unset")
        ident = (segment["key"], user or "")
        revision = self._revisions.get(ident, 0)
        if any(key in to_set for key in to_unset):
            return self._fail(h, record, 400, "invalid_request", "a key is in both set and unset", "put each key in set or in unset, not both")
        # `If-Match` is the revision as a quoted whole number, or `*` for no check. Anything else is a mistake.
        if_match = record["headers"].get("if-match")
        if if_match is not None and if_match != "*":
            if not (len(if_match) > 2 and if_match[0] == '"' and if_match[-1] == '"' and if_match[1:-1].isdigit()):
                return self._fail(h, record, 400, "invalid_request", "If-Match is the revision as a quoted whole number", "send the revision of the last read")
            if if_match != f'"{revision}"':
                return self._fail(h, record, 412, "revision_mismatch", "the segment changed since you read it", "read it again and retry")
        for key, value in to_set.items():
            pref = next((p for p in self._served(segment) if p["key"] == key), None)
            if pref is None:
                return self._fail(h, record, 422, "unknown_preference", "the segment has no such preference", "list the preferences with GET /definitions", key=key)
            problem = check_value({**pref["def"], "nullable": pref["def"].get("nullable") is True}, value)
            if problem is not None:
                return self._fail(h, record, 422, "invalid_type", f"{key}: {problem}", "send a value that fits the definition", key=key, expected="a value that fits")
            if not _offered(pref, value):
                return self._fail(
                    h,
                    record,
                    422,
                    "not_offered",
                    f"{key}: the value is not one of the options on offer",
                    "read the project's definitions for the options of this preference, and send one of them",
                    key=key,
                    expected="one of the options in the definitions",
                )
        slot = self._slot(segment["key"], user)
        for key, value in to_set.items():
            slot[key] = json.dumps(value)
        for key in to_unset:
            slot.pop(key, None)
        self._revisions[ident] = revision + 1
        resolved = self._resolve(segment, user)
        self._send(h, record, 200, resolved, etag_of(resolved))

    def _explain(self, h: BaseHTTPRequestHandler, record: Dict[str, Any], segment: Dict[str, Any], user: Optional[str], key: str) -> None:
        pref = next((p for p in self._served(segment) if p["key"] == key), None)
        if pref is None:
            return self._fail(h, record, 404, "preference_not_found", "the segment has no such preference", "list the preferences with GET /definitions", key=key)
        text = self._slot(segment["key"], user).get(key)
        stored = None if text is None else json.loads(text)
        resolved = self._resolve(segment, user)
        self._send(
            h,
            record,
            200,
            {
                "key": key,
                "state": pref.get("state", "public"),
                "type": pref["def"]["type"],
                "default": pref["def"]["default"],
                "stored": stored,
                "stored_valid": None if text is None else check_value({**pref["def"], "nullable": pref["def"].get("nullable") is True}, stored) is None,
                "value": resolved["values"][key],
                "source": "default" if resolved["sources"][key] == "default" else segment["scope"],
            },
        )

    def _definitions(self, h: BaseHTTPRequestHandler, record: Dict[str, Any]) -> None:
        body = {
            "definition_version": self.definition_version,
            "segments": [
                {
                    "key": seg["key"],
                    "scope": seg["scope"],
                    "preferences": [
                        {
                            "key": pref["key"],
                            "state": "deprecated" if pref.get("state") == "deprecated" else "public",
                            "version": 1,
                            "type": pref["def"]["type"],
                            **({"element": pref["def"]["element"]} if "element" in pref["def"] else {}),
                            "nullable": pref["def"].get("nullable") is True,
                            "default": pref["def"]["default"],
                            **({"constraints": pref["def"]["constraints"]} if "constraints" in pref["def"] else {}),
                            **({"deprecated": pref["deprecated"]} if "deprecated" in pref else {}),
                            **({"options": pref["options"]} if "options" in pref else {}),
                        }
                        for pref in self._served(seg)
                    ],
                }
                for seg in self.segments
            ],
        }
        etag = etag_of(body)
        if _matches(record["headers"].get("if-none-match"), etag):
            return self._send(h, record, 304, None, etag)
        self._send(h, record, 200, body, etag)
