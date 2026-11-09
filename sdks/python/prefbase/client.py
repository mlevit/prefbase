"""The Prefbase client: the cache, the fallbacks and the check against the shipped definition."""

from __future__ import annotations

import copy
import errno
import json
import logging
import math
import os
import threading
import time
import urllib.parse
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any, Dict, List, Mapping, NamedTuple, Optional, Sequence, Set, Tuple, Union, cast

from ._disk import CopyKey, read_copy, read_definitions_copy, write_copy, write_definitions_copy
from ._http import HttpResult, NetworkError, Requester, Secret, Transport, urllib_transport
from ._state import Explanation, OptionItem, Options, RawState, SegmentState, parse_definitions, parse_state
from ._validate import check_value
from ._warn import warn, warn_once
from .errors import PrefbaseError, PrefbaseUnavailableError

DEFAULT_TTL_SECONDS = 30.0
DEFAULT_TIMEOUT_SECONDS = 2.0
#: The most segments the SDK keeps in memory. The copies on disk are not limited.
MAX_MEMORY_ENTRIES = 1000
_EXPIRED = float("-inf")
# The characters that JavaScript's encodeURIComponent leaves as they are, so a path is the same as the Node SDK's.
_PATH_SAFE = "!'()*"


def _monotonic() -> float:
    """The clock of the TTL. A module function, so a test can move it."""
    return time.monotonic()


class _Slot(NamedTuple):
    """One segment of one user, or one project-scope segment: what the SDK caches and requests."""

    segment: str
    user: Optional[str]
    #: The request path.
    path: str
    #: The key of the memory cache.
    id: str


class _Entry:
    __slots__ = ("state", "etag", "checked_at")

    def __init__(self, state: RawState, etag: Optional[str], checked_at: float) -> None:
        self.state = state
        self.etag = etag
        #: When the server last confirmed this state (a 200 or a 304), on the monotonic clock.
        self.checked_at = checked_at


class _DefinitionsEntry:
    __slots__ = ("body", "checked_at")

    def __init__(self, body: Dict[str, Any], checked_at: float) -> None:
        self.body = body
        #: When the server last sent these definitions, on the monotonic clock. ``_EXPIRED`` for a copy from disk.
        self.checked_at = checked_at


class _Outcome(NamedTuple):
    """A read answers with a state and whether it came from a fallback."""

    state: RawState
    stale: bool


class _Flight:
    """One request in progress. Callers that ask for the same segment at the same time wait for it."""

    def __init__(self) -> None:
        self.done = threading.Event()
        self.outcome: Optional[_Outcome] = None
        self.error: Optional[Exception] = None


class _DefinitionsFlight:
    """The definitions request in progress. Callers that ask at the same time wait for it."""

    def __init__(self) -> None:
        self.done = threading.Event()
        self.body: Optional[Dict[str, Any]] = None
        #: The answer went into memory, so the leader also saves it on disk.
        self.keep = False
        self.error: Optional[Exception] = None


class _Logger:
    """Sends every line to the caller's logger with the token removed."""

    __slots__ = ("_sink", "_secret")

    def __init__(self, sink: Any, secret: Secret) -> None:
        self._sink = sink
        self._secret = secret

    def warning(self, message: str) -> None:
        self._sink.warning(self._secret.redact(message))


class Prefbase:
    """A Prefbase client. It does no I/O until the first call. It is safe to share between threads.

    Reads fall back instead of failing: see ``SegmentHandle.get_all``. Writes raise when the server cannot be reached.

    Args:
        url: The base URL of the Prefbase server, such as ``http://127.0.0.1:8841``.
        token: A project token (``pbp_...``). The SDK sends it in the ``Authorization`` header and nowhere else.
        project: The project key.
        definition: The parsed ``prefbase.json`` the app ships. It is the last fallback, and the SDK checks every
            value against it.
        cache_dir: A folder for the last-known-good copy of each segment. Without it the SDK keeps no copy on disk.
        ttl: How long a value counts as fresh, in seconds. Default 30.
        timeout: How long one request may take, in seconds. Default 2.
        logger: Where warnings go: any object with a ``warning(message)`` method. Default ``logging.getLogger("prefbase")``.
        transport: A function that sends one request, in place of ``urllib``. See ``prefbase._http.Transport``.
    """

    def __init__(
        self,
        *,
        url: str,
        token: str,
        project: str,
        definition: Optional[Mapping[str, Any]] = None,
        cache_dir: Optional[Union[str, "os.PathLike[str]"]] = None,
        ttl: float = DEFAULT_TTL_SECONDS,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        logger: Any = None,
        transport: Optional[Transport] = None,
    ) -> None:
        _non_empty("token", token)
        _non_empty("project", project)
        if any(ord(ch) <= 32 or ord(ch) >= 127 for ch in token):
            raise ValueError("prefbase: token must be printable ASCII without spaces")
        if _bad_number(ttl) or ttl < 0:
            raise ValueError("prefbase: ttl must be a number of seconds, 0 or more")
        if _bad_number(timeout) or timeout <= 0:
            raise ValueError("prefbase: timeout must be a number of seconds above 0")
        base_url = _parse_base_url(url)

        self._project = project
        self._secret = Secret(token)
        self._ttl = float(ttl)
        self._cache_dir = os.fspath(cache_dir) if cache_dir is not None else None
        self._shipped = definition
        self._shipped_segments = _compile_definition(definition)
        self._logger = _Logger(logger if logger is not None else logging.getLogger("prefbase"), self._secret)
        self._requester = Requester(base_url, self._secret, float(timeout), transport or urllib_transport)
        self._project_path = f"/api/v1/projects/{_quote(project)}"

        self._lock = threading.Lock()
        self._memory: "OrderedDict[str, _Entry]" = OrderedDict()
        self._inflight: Dict[str, _Flight] = {}
        #: Slots whose last read failed, so a long outage logs one warning, not one per read.
        self._failing: Set[str] = set()
        #: Goes up on every write and every invalidate. A read that began earlier does not fill the cache.
        self._generation = 0
        self._disk_lock = threading.Lock()
        #: The last definitions the server sent, for ``options(key)``.
        self._definitions_entry: Optional[_DefinitionsEntry] = None
        #: The definitions request in progress, so callers that ask at the same time share it.
        self._definitions_flight: Optional[_DefinitionsFlight] = None
        #: Goes up on every invalidate. A definitions request that began earlier does not fill the cache.
        self._definitions_generation = 0
        #: The last definitions request failed, so a long outage logs one warning.
        self._definitions_failing = False

    def __repr__(self) -> str:
        return f"Prefbase(project={self._project!r})"

    def user(self, user_id: str) -> "UserHandle":
        """A user of the project. The app has already identified this user. The id is 1 to 256 characters."""
        _non_empty("the user id", user_id)
        return UserHandle(self, user_id)

    def segment(self, name: str) -> "SegmentHandle":
        """A project-scope segment. It has no user."""
        return SegmentHandle(self, self._slot(name, None))

    def definitions(self) -> Dict[str, Any]:
        """The published definitions of the project, from the server (``GET /definitions``).

        It always asks the server. It raises ``PrefbaseError`` or ``PrefbaseUnavailableError``: it is not a read that
        falls back. It keeps the answer in memory and, with ``cache_dir``, on disk, for ``options(key)``. Threads that
        call it at the same time share one request. The dict is the caller's own copy.
        """
        return copy.deepcopy(self._definitions_shared())

    def invalidate(self) -> None:
        """Drops every value and the definitions in memory, so the next read asks the server. The copies on disk stay."""
        with self._lock:
            self._generation += 1
            self._definitions_generation += 1
            self._memory.clear()
            self._definitions_entry = None

    # ---- Slots -----------------------------------------------------------------------------------------------

    def _slot(self, segment: str, user: Optional[str]) -> _Slot:
        _non_empty("the segment name", segment)
        quoted = _quote(segment)
        if user is None:
            path = f"{self._project_path}/segments/{quoted}"
        else:
            path = f"{self._project_path}/users/{_quote(user)}/segments/{quoted}"
        return _Slot(segment, user, path, json.dumps([user, segment]))

    def _copy_key(self, slot: _Slot) -> CopyKey:
        return CopyKey(self._project, slot.user, slot.segment)

    # ---- Reads -----------------------------------------------------------------------------------------------

    def _is_fresh(self, checked_at: float) -> bool:
        return _monotonic() - checked_at < self._ttl

    def _read(self, slot: _Slot, force: bool) -> SegmentState:
        """``force`` skips the TTL check and asks the server now (with the stored ETag, so an unchanged state costs a 304)."""
        with self._lock:
            entry = self._memory.get(slot.id)
            fresh = not force and entry is not None and self._is_fresh(entry.checked_at)
            # Callers that ask at the same time share one request.
            flight = self._inflight.get(slot.id)
            leader = flight is None and not fresh
            if flight is None and not fresh:
                flight = self._inflight[slot.id] = _Flight()
        # The logger runs outside the lock, so a logger that calls the client cannot deadlock it.
        if fresh and entry is not None:
            return self._finalize(slot, entry.state, False)
        assert flight is not None
        if leader:
            try:
                flight.outcome = self._fetch_segment(slot, entry)
            except Exception as error:  # noqa: BLE001 - the waiting callers get the same error
                flight.error = error
            finally:
                with self._lock:
                    self._inflight.pop(slot.id, None)
                flight.done.set()
        else:
            flight.done.wait()
        if flight.outcome is None:
            if flight.error is not None:
                raise flight.error
            raise PrefbaseUnavailableError("prefbase: the shared request did not finish", reason="interrupted")
        return self._finalize(slot, flight.outcome.state, flight.outcome.stale)

    def _fetch_segment(self, slot: _Slot, entry: Optional[_Entry]) -> _Outcome:
        with self._lock:
            started = self._generation
        # With a stored ETag the request is conditional. The server hashes what the reader gets, so a 304 means the
        # stored state is still right, even when only a default changed.
        headers = {"If-None-Match": entry.etag} if entry is not None and entry.etag else None
        result: Optional[HttpResult] = None
        failure = ""
        try:
            result = self._requester.request("GET", slot.path, headers)
        except NetworkError as error:
            failure = error.reason
        if result is None:
            return self._fallback(slot, entry, failure)

        if result.status == 304 and entry is not None:
            with self._lock:
                entry.checked_at = _monotonic()
                self._failing.discard(slot.id)
            return _Outcome(entry.state, False)
        state = parse_state(result.json) if result.status == 200 else None
        if state is None:
            return self._fallback(slot, entry, self._describe_status(result))

        with self._lock:
            self._failing.discard(slot.id)
            keep = self._generation == started
            if keep:
                self._remember(slot, _Entry(state, result.etag, _monotonic()))
        if keep:
            self._persist(slot, state)
        return _Outcome(state, False)

    def _remember(self, slot: _Slot, entry: _Entry) -> None:
        """Puts an entry in memory. The oldest goes when there are more than MAX_MEMORY_ENTRIES. The caller holds the lock."""
        self._memory.pop(slot.id, None)
        self._memory[slot.id] = entry
        if len(self._memory) > MAX_MEMORY_ENTRIES:
            self._memory.popitem(last=False)

    def _fallback(self, slot: _Slot, entry: Optional[_Entry], reason: str) -> _Outcome:
        """The server gave no usable answer. Use the copy in memory (even expired), then the disk, then the shipped defaults."""
        with self._lock:
            first = slot.id not in self._failing
            self._failing.add(slot.id)
        if first:
            warn(
                self._logger,
                f'prefbase: cannot read segment "{slot.segment}" ({reason}); using a stored copy or the defaults of prefbase.json',
            )
        if entry is not None:
            return _Outcome(entry.state, True)
        if self._cache_dir is not None:
            stored = read_copy(self._cache_dir, self._copy_key(slot))
            if stored is not None:
                return _Outcome(stored, True)
        defaults = self._defaults_of(slot.segment)
        if defaults is not None:
            return _Outcome(defaults, True)
        raise PrefbaseUnavailableError(
            f'prefbase: cannot read segment "{slot.segment}" and there is no stored copy or default ({reason})',
            reason=reason,
        )

    # ---- Writes ----------------------------------------------------------------------------------------------

    def _write(self, slot: _Slot, change: Dict[str, Any], if_revision: Optional[int]) -> SegmentState:
        headers = {"Content-Type": "application/json"}
        if if_revision is not None:
            if isinstance(if_revision, bool) or not isinstance(if_revision, int):
                raise TypeError("prefbase: if_revision must be the whole number revision of the last read")
            headers["If-Match"] = f'"{if_revision}"'
        body = json.dumps(change, separators=(",", ":"), allow_nan=False).encode("utf-8")
        try:
            result = self._call("PATCH", slot.path, headers, body)
        except PrefbaseError as error:
            # The segment moved on, so the caller reads it again. The stored copy expires now, so that read asks the
            # server (a changed revision changes the ETag, so the answer is a 200) instead of returning the old revision.
            if error.status == 412:
                with self._lock:
                    self._generation += 1
                    entry = self._memory.get(slot.id)
                    if entry is not None:
                        entry.checked_at = _EXPIRED
            raise
        state = parse_state(result.json)
        if state is None:
            raise PrefbaseUnavailableError(
                "prefbase: the server answered a write with a body the SDK cannot read",
                reason="unexpected response body",
                status=result.status,
            )
        with self._lock:
            self._generation += 1
            self._failing.discard(slot.id)
            # Two writes at the same time can finish out of order. The higher revision is the newer state.
            held = self._memory.get(slot.id)
            if held is None or held.state.revision <= state.revision:
                self._remember(slot, _Entry(state, result.etag, _monotonic()))
        self._persist(slot, state)
        return self._finalize(slot, state, False)

    def _call(
        self,
        method: str,
        path: str,
        headers: Optional[Mapping[str, str]] = None,
        body: Optional[bytes] = None,
    ) -> HttpResult:
        """A request that must succeed: a 4xx raises ``PrefbaseError``, anything else but a 200 raises ``PrefbaseUnavailableError``."""
        result: Optional[HttpResult] = None
        failure = ""
        try:
            result = self._requester.request(method, path, headers, body)
        except NetworkError as error:
            failure = error.reason
        # Raised after the `except` block, so the failed request is not kept in `__context__`.
        if result is None:
            raise PrefbaseUnavailableError(f"prefbase: cannot reach the server ({failure})", reason=failure)
        if result.status == 200:
            return result
        if 400 <= result.status < 500:
            raise self._to_error(result)
        reason = f"the server answered {result.status}"
        raise PrefbaseUnavailableError(f"prefbase: {reason}", reason=reason, status=result.status)

    def _explain(self, slot: _Slot, key: str) -> Dict[str, Any]:
        _non_empty("the key", key)
        result = self._call("GET", f"{slot.path}/explain/{_quote(key)}")
        if not isinstance(result.json, dict) or not isinstance(result.json.get("key"), str):
            raise PrefbaseUnavailableError(
                "prefbase: the server answered explain with a body the SDK cannot read",
                reason="unexpected response body",
                status=result.status,
            )
        return result.json

    # ---- Definitions and options -----------------------------------------------------------------------------

    def _definitions_shared(self) -> Dict[str, Any]:
        """Asks the server for the definitions. Callers that ask at the same time share one request. The dict is the
        SDK's own: ``definitions()`` copies it, and ``options`` reads it without changing it."""
        with self._lock:
            flight = self._definitions_flight
            leader = flight is None
            if flight is None:
                flight = self._definitions_flight = _DefinitionsFlight()
        if leader:
            try:
                self._fetch_definitions(flight)
            except Exception as error:  # noqa: BLE001 - the waiting callers get the same error
                flight.error = error
            finally:
                with self._lock:
                    self._definitions_flight = None
                flight.done.set()
            # Both run after the flight is released, so a logger that calls the client cannot wait for its own flight.
            if flight.body is not None:
                self._warn_if_behind(flight.body)
                if flight.keep:
                    self._persist_definitions(flight.body)
        else:
            flight.done.wait()
        if flight.body is None:
            if flight.error is not None:
                raise flight.error
            raise PrefbaseUnavailableError("prefbase: the shared request did not finish", reason="interrupted")
        return flight.body

    def _fetch_definitions(self, flight: _DefinitionsFlight) -> None:
        with self._lock:
            started = self._definitions_generation
        body = parse_definitions(self._call("GET", f"{self._project_path}/definitions").json)
        if body is None:
            raise PrefbaseUnavailableError(
                "prefbase: the server answered definitions with a body the SDK cannot read",
                reason="unexpected response body",
                status=200,
            )
        with self._lock:
            self._definitions_failing = False
            keep = self._definitions_generation == started
            if keep:
                self._definitions_entry = _DefinitionsEntry(body, _monotonic())
        flight.keep = keep
        flight.body = body

    def _warn_if_behind(self, body: Dict[str, Any]) -> None:
        version = body["definition_version"]
        shipped_version = self._shipped.get("definition_version") if self._shipped is not None else None
        if _is_number(shipped_version) and version > shipped_version:
            warn_once(
                self._logger,
                f"behind:{self._project}",
                f"prefbase: the server is at definition version {version} and prefbase.json is at {shipped_version}: "
                "export prefbase.json again and ship it",
            )

    def _options(self, segment: str, key: str) -> Optional[Options]:
        """The options of one preference: from definitions younger than the TTL, else from the server. When the server
        gives no usable answer: the definitions in memory (even expired), then the copy on disk, then the fallback list
        of ``prefbase.json``. None when the preference has no options function."""
        _non_empty("the key", key)
        with self._lock:
            entry = self._definitions_entry
        if entry is not None and self._is_fresh(entry.checked_at):
            return _options_in(entry.body, segment, key, False)[1]
        reason = ""
        body: Optional[Dict[str, Any]] = None
        try:
            body = self._definitions_shared()
        except (PrefbaseError, PrefbaseUnavailableError) as error:
            reason = error.reason if isinstance(error, PrefbaseUnavailableError) else f"the server answered {error.status} {error.code}"
        # Out of the `except` block, so an error raised below has no `__context__` that holds the failed request.
        if body is None:
            return self._offline_options(segment, key, reason)
        return _options_in(body, segment, key, False)[1]

    def _offline_options(self, segment: str, key: str, reason: str) -> Optional[Options]:
        with self._lock:
            first = not self._definitions_failing
            self._definitions_failing = True
            entry = self._definitions_entry
        if first:
            warn(
                self._logger,
                f"prefbase: cannot read the definitions ({reason}); using a stored copy of the options or the fallback of prefbase.json",
            )
        stored = entry.body if entry is not None else None
        if stored is None and self._cache_dir is not None:
            stored = read_definitions_copy(self._cache_dir, self._project)
            if stored is not None:
                with self._lock:
                    # Kept in memory as an expired entry, so the next call does not read the file again.
                    if self._definitions_entry is None:
                        self._definitions_entry = _DefinitionsEntry(stored, _EXPIRED)
        if stored is not None:
            listed, options = _options_in(stored, segment, key, True)
            if listed:
                return options
        listed, options = self._shipped_options(segment, key)
        if listed:
            return options
        raise PrefbaseUnavailableError(
            f"prefbase: cannot read the options of {segment}.{key} and there is no stored copy or fallback ({reason})",
            reason=reason,
        )

    def _shipped_options(self, segment: str, key: str) -> Tuple[bool, Optional[Options]]:
        """The fallback list of ``prefbase.json``: ``functions.options.fallback``, else ``options.items``. The first
        value is False when the file does not list the preference, and the second is None when it lists it without options."""
        pref = next((p for p in self._shipped_segments.get(segment, ()) if p["key"] == key), None)
        if pref is None:
            return False, None
        functions = pref.get("functions")
        from_function = functions.get("options") if isinstance(functions, dict) else None
        listed = from_function.get("fallback") if isinstance(from_function, dict) else None
        if listed is None:
            saved = pref.get("options")
            listed = saved.get("items") if isinstance(saved, dict) else None
        if not isinstance(listed, list):
            return True, None
        return True, Options(_items_of(listed), "shipped", None, True, True)

    def _persist_definitions(self, body: Dict[str, Any]) -> None:
        """Saves the definitions as the last-known-good copy. A disk error is logged once and never fails the call."""
        if self._cache_dir is None:
            return
        # As `_persist`: one write at a time, and each writes what memory holds now.
        failure = ""
        with self._disk_lock:
            with self._lock:
                current = self._definitions_entry
            saved = current.body if current is not None else body
            try:
                write_definitions_copy(self._cache_dir, self._project, saved)
            except Exception as error:  # noqa: BLE001 - the disk may refuse for any reason
                failure = errno.errorcode.get(error.errno or 0, "error") if isinstance(error, OSError) else "error"
        self._warn_disk(failure)

    def _to_error(self, result: HttpResult) -> PrefbaseError:
        """Turns a 4xx answer into a ``PrefbaseError``. Every text from the server loses the token, in case the server repeats it."""
        body = result.json if isinstance(result.json, dict) else {}

        def text(value: Any) -> Optional[str]:
            return self._secret.redact(value) if isinstance(value, str) else None

        code = text(body.get("code"))
        message = text(body.get("error"))
        return PrefbaseError(
            message if message is not None else f"the server answered {result.status}",
            status=result.status,
            code=code if code is not None else f"http_{result.status}",
            key=text(body.get("key")),
            expected=text(body.get("expected")),
            hint=text(body.get("hint")),
        )

    def _describe_status(self, result: HttpResult) -> str:
        if result.status == 200:
            return "the server answered with a body the SDK cannot read"
        code = result.json.get("code") if isinstance(result.json, dict) else None
        return f"the server answered {result.status}" + (f" {self._secret.redact(code)}" if isinstance(code, str) else "")

    # ---- The copy on disk ------------------------------------------------------------------------------------

    def _persist(self, slot: _Slot, state: RawState) -> None:
        """Saves the state as the last-known-good copy. A disk error is logged once and never fails the call."""
        if self._cache_dir is None:
            return
        # One write at a time, and each writes what memory holds now. So when two threads save the same segment, the
        # file ends with the newer state, whichever thread writes last. (A state that left memory is saved as it is.)
        failure = ""
        with self._disk_lock:
            with self._lock:
                current = self._memory.get(slot.id)
            saved = current.state if current is not None else state
            try:
                write_copy(self._cache_dir, self._copy_key(slot), saved)
            except Exception as error:  # noqa: BLE001 - the disk may refuse for any reason
                failure = errno.errorcode.get(error.errno or 0, "error") if isinstance(error, OSError) else "error"
        self._warn_disk(failure)

    def _warn_disk(self, failure: str) -> None:
        """Logs once that a copy could not be saved. The logger runs outside both locks."""
        if failure:
            warn_once(
                self._logger,
                f"disk:{self._project}",
                f"prefbase: cannot save the copy on disk in cache_dir ({failure}); reads still work, but a restart will not find this copy",
            )

    # ---- The shipped definition ------------------------------------------------------------------------------

    def _defaults_of(self, segment: str) -> Optional[RawState]:
        """The segment with the app's own defaults, or None when ``prefbase.json`` does not list the segment."""
        prefs = self._shipped_segments.get(segment)
        if prefs is None:
            return None
        state = RawState({}, {}, {}, 0)
        for pref in prefs:
            if "default" not in pref:
                continue
            state.values[pref["key"]] = copy.deepcopy(pref["default"])
            state.sources[pref["key"]] = "default"
        return state

    def _finalize(self, slot: _Slot, raw: RawState, stale: bool) -> SegmentState:
        """Builds what the caller gets from the state the server sent (or a stored copy of it), and checks every value
        against the app's ``prefbase.json``. A value that does not fit becomes the app's default with the source
        ``incompatible``. A key the server did not send gets the app's default. A key the app does not list stays as it is."""
        values = copy.deepcopy(raw.values)
        sources = dict(raw.sources)
        meta = copy.deepcopy(raw.meta)
        for pref in self._shipped_segments.get(slot.segment, ()):
            key = pref["key"]
            if key not in values:
                if "default" in pref:
                    values[key] = copy.deepcopy(pref["default"])
                    sources[key] = "default"
                continue
            problem = check_value(pref, values[key])
            if problem is None:
                continue
            values[key] = copy.deepcopy(pref.get("default"))
            sources[key] = "incompatible"
            warn_once(
                self._logger,
                f"incompatible:{self._project}/{slot.segment}/{key}",
                f"prefbase: the server's value for {slot.segment}.{key} does not fit prefbase.json ({problem}); using the default of prefbase.json",
            )
        for key, info in meta.items():
            deprecated = info.get("deprecated") if isinstance(info, dict) else None
            if deprecated is None:
                continue
            warn_once(
                self._logger,
                f"deprecated:{self._project}/{slot.segment}/{key}",
                _deprecation_message(slot.segment, key, deprecated),
            )
        return SegmentState(values, sources, meta, raw.revision, stale)


class UserHandle:
    """One user of a project. ``segment(name)`` gives a ``user``-scope segment of that user."""

    __slots__ = ("_client", "_user")

    def __init__(self, client: Prefbase, user: str) -> None:
        self._client = client
        self._user = user

    def segment(self, name: str) -> "SegmentHandle":
        return SegmentHandle(self._client, self._client._slot(name, self._user))

    def __repr__(self) -> str:
        return "UserHandle()"


class SegmentHandle:
    """One segment of one user, or one project-scope segment."""

    __slots__ = ("_client", "_slot")

    def __init__(self, client: Prefbase, slot: _Slot) -> None:
        self._client = client
        self._slot = slot

    def __repr__(self) -> str:
        return f"SegmentHandle(segment={self._slot.segment!r})"

    def get_all(self) -> SegmentState:
        """Reads the segment. It does not raise while any fallback exists: the fresh value, else the copy in memory
        (even when expired), else the copy on disk, else the defaults of ``prefbase.json``. A fallback sets
        ``stale=True``. It raises ``PrefbaseUnavailableError`` when there is none."""
        return self._client._read(self._slot, False)

    def get(self, key: str, default: Any = None) -> Any:
        """The value of one key, as ``get_all().values.get(key, default)``. It reads as ``get_all`` does."""
        return self.get_all().values.get(key, default)

    def refresh(self) -> Optional[SegmentState]:
        """Asks the server now, whatever the TTL says, and stores the answer in memory and on disk. It never raises:
        it returns the fresh state, or None when the server gave no usable answer. Call it from a timer to keep
        ``get_all()`` quick."""
        try:
            state = self._client._read(self._slot, True)
        except Exception:  # noqa: BLE001 - refresh never raises
            return None
        return None if state.stale else state

    def set(self, values: Mapping[str, Any], *, if_revision: Optional[int] = None) -> SegmentState:
        """Writes values. It returns the new state, or raises ``PrefbaseError`` or ``PrefbaseUnavailableError``.

        ``if_revision`` makes the server refuse the write (412, ``revision_mismatch``) when the segment is no longer at
        that revision. The copy in memory then expires, so the next ``get_all()`` reads the new revision."""
        return self.update(set=values, if_revision=if_revision)

    def unset(self, *keys: str) -> SegmentState:
        """Removes the user's values for these keys, so the default applies again."""
        return self.update(unset=list(keys))

    def reset(self, key: str) -> SegmentState:
        """The same as ``unset(key)``."""
        return self.update(unset=[key])

    def update(
        self,
        *,
        set: Optional[Mapping[str, Any]] = None,
        unset: Optional[Sequence[str]] = None,
        if_revision: Optional[int] = None,
    ) -> SegmentState:
        """Sets and unsets in one request, so the server applies both or neither. A key may not be in both."""
        change: Dict[str, Any] = {}
        if set is not None:
            if not isinstance(set, Mapping):
                raise TypeError("prefbase: set takes a mapping of preference key to value")
            change["set"] = dict(set)
        if unset is not None:
            change["unset"] = list(unset)
        return self._client._write(self._slot, change, if_revision)

    def explain(self, key: str) -> Explanation:
        """Shows why the user sees a key's value. It never registers a user. It returns the server's dict as it is, so
        its keys keep the server's names. For a preference with functions it has a ``functions`` block."""
        return cast(Explanation, self._client._explain(self._slot, key))

    def options(self, key: str) -> Optional[Options]:
        """The options of a preference with an options function: the values a write may set now, with their labels.

        It reads the project's definitions and keeps them like a segment: fresh within ``ttl``, else the server, else
        the copy in memory (even expired), else the copy on disk, else the fallback list of ``prefbase.json``. It
        returns ``None`` when the preference has no options function, and raises ``PrefbaseUnavailableError`` when it
        has nothing to give. See ``Options`` for the fields.
        """
        return self._client._options(self._slot.segment, key)


# ---- Helpers -------------------------------------------------------------------------------------------------


def _quote(part: str) -> str:
    return urllib.parse.quote(part, safe=_PATH_SAFE)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _bad_number(value: Any) -> bool:
    return not _is_number(value) or not math.isfinite(value)


def _non_empty(label: str, value: Any) -> None:
    if not isinstance(value, str):
        raise TypeError(f"prefbase: {label} must be a string")
    if value == "":
        raise ValueError(f"prefbase: {label} must not be empty")


def _parse_base_url(url: Any) -> str:
    # The messages do not repeat the URL, because it can hold a password.
    problem = "prefbase: url must be an http or https URL"
    if not isinstance(url, str):
        raise TypeError(problem)
    parts = None
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname
        parts.port  # noqa: B018 - raises ValueError for a port that is not a number
    except ValueError:
        host = None
    if parts is None or parts.scheme not in ("http", "https") or not host:
        raise ValueError(problem)
    if parts.username is not None or parts.password is not None:
        raise ValueError("prefbase: url must not hold a user name or a password")
    return f"{parts.scheme}://{parts.netloc}{parts.path.rstrip('/')}"


def _compile_definition(definition: Optional[Mapping[str, Any]]) -> Dict[str, List[Dict[str, Any]]]:
    """Indexes the shipped definition by segment key, and refuses a file that is not shaped like one."""
    segments: Dict[str, List[Dict[str, Any]]] = {}
    if definition is None:
        return segments

    def bad(problem: str) -> None:
        raise ValueError(f"prefbase: the definition is not a prefbase.json: {problem}")

    if not isinstance(definition, dict) or not isinstance(definition.get("segments"), list):
        bad("it needs a segments list")
    if not _is_number(definition.get("definition_version")):
        bad("it needs a definition_version number")
    for i, segment in enumerate(definition["segments"]):
        if not isinstance(segment, dict) or not isinstance(segment.get("key"), str) or not isinstance(segment.get("preferences"), list):
            bad(f"segments[{i}] needs a key and a preferences list")
        for j, pref in enumerate(segment["preferences"]):
            if not isinstance(pref, dict) or not isinstance(pref.get("key"), str) or not isinstance(pref.get("type"), str):
                bad(f"segments[{i}].preferences[{j}] needs a key and a type")
        segments[segment["key"]] = segment["preferences"]
    return segments


def _options_in(body: Dict[str, Any], segment: str, key: str, offline: bool) -> Tuple[bool, Optional[Options]]:
    """The options of one preference in a definitions body. The first value is False when the body does not list the
    preference, and the second is None when it lists it without options. ``offline``: the body is a stored copy, so the
    list may be out of date."""
    # A copy from disk may be damaged, so each level is checked before it is read.
    segments = body.get("segments")
    seg = next((s for s in segments if isinstance(s, dict) and s.get("key") == segment), None) if isinstance(segments, list) else None
    prefs = seg.get("preferences") if seg is not None else None
    pref = next((p for p in prefs if isinstance(p, dict) and p.get("key") == key), None) if isinstance(prefs, list) else None
    if pref is None:
        return False, None
    raw = pref.get("options")
    if not isinstance(raw, dict) or not isinstance(raw.get("items"), list) or not isinstance(raw.get("source"), str):
        return True, None
    fetched_at = _milliseconds(raw.get("fetchedAt"))
    return True, Options(
        items=_items_of(raw["items"]),
        source=raw["source"],
        fetched_at=fetched_at,
        # The server sends a fetch time only with a function's result. Without one, the list is the fallback.
        fallback=fetched_at is None,
        stale=raw.get("stale") is True or offline,
    )


def _milliseconds(value: Any) -> Optional[int]:
    """A time in milliseconds as a whole number, or None when the value is not a finite number."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    return int(value) if isinstance(value, float) and math.isfinite(value) else None


def _items_of(listed: Sequence[Any]) -> List[OptionItem]:
    """Each option as an ``OptionItem``. A bare scalar has no label. A dict is always ``{ value, label? }``, and its
    ``value`` is a scalar or a dict (an item of a list of objects). An item of another shape is left out. A dict value
    is a deep copy, so a caller that changes it changes nothing in the cache."""
    items: List[OptionItem] = []
    for item in listed:
        value = item.get("value") if isinstance(item, dict) else item
        if isinstance(value, dict):
            value = copy.deepcopy(value)
        elif not isinstance(value, (str, int, float)) or (isinstance(value, float) and not math.isfinite(value)):
            continue  # a bool is an int, so it passes
        label = item.get("label") if isinstance(item, dict) else None
        items.append(OptionItem(value, label if isinstance(label, str) else None))
    return items


def _deprecation_message(segment: str, key: str, deprecated: Any) -> str:
    parts: List[str] = []
    info = deprecated if isinstance(deprecated, dict) else {}
    sunset = info.get("sunset")
    if _is_number(sunset):
        try:
            parts.append(f"sunset {datetime.fromtimestamp(sunset / 1000, tz=timezone.utc).strftime('%Y-%m-%d')}")
        except (OverflowError, OSError, ValueError):
            pass
    # The server writes the replacement as "<segment>/<key>". It is text from the server, so the logger redacts it.
    replaced_by = info.get("replacedBy")
    if isinstance(replaced_by, str):
        parts.append(f"use {replaced_by}")
    return f"prefbase: {segment}.{key} is deprecated" + (f" ({', '.join(parts)})" if parts else "")
