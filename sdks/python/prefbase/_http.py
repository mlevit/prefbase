"""One request to the server, with a timeout and the one retry of a GET. Standard library only."""

from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Mapping, NamedTuple, Optional

REDACTED = "[token]"
_RETRY_DELAY_SECONDS = 0.1
_RETRY_STATUSES = frozenset({502, 503, 504})
_CHUNK = 64 * 1024


class Secret:
    """Holds the token. Its repr and str say ``[token]``, and it cannot be pickled or copied by accident.

    The token sits in an object with no ``__dict__``, so ``vars(client)`` and a debugger's repr never show it.
    """

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    def redact(self, text: str) -> str:
        """Removes the token from a text, in case a custom transport or a server repeats it."""
        return text.replace(self._value, REDACTED)

    def __repr__(self) -> str:
        return REDACTED

    __str__ = __repr__

    def __reduce__(self) -> Any:
        raise TypeError("a token cannot be pickled or copied")


class Response(NamedTuple):
    """What a transport returns. ``headers`` has lower-case names. A transport raises for a failure to get a response."""

    status: int
    headers: Mapping[str, str]
    body: bytes


#: ``transport(method, url, headers, body, timeout_seconds)``. It returns a ``Response`` for any status, 4xx and 5xx
#: included, and raises when there is no response (a refused connection, a timeout).
Transport = Callable[[str, str, Mapping[str, str], Optional[bytes], float], Response]


class HttpResult(NamedTuple):
    """What the SDK keeps of a response: the status, the ETag and the parsed JSON body (None when there is none)."""

    status: int
    etag: Optional[str]
    json: Any


class NetworkError(Exception):
    """The request never produced a response: a network error or a timeout. ``reason`` has the token removed."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # urllib would send the Authorization header to the redirect target. The SDK follows no redirect: a 3xx is an
    # answer that is not a 200, so a read falls back and a write fails.
    def redirect_request(self, req: Any, fp: Any, code: Any, msg: Any, headers: Any, newurl: Any) -> None:
        return None


# No proxy from the environment: the token goes to the server named in `url` and nowhere else.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)


def urllib_transport(method: str, url: str, headers: Mapping[str, str], body: Optional[bytes], timeout: float) -> Response:
    """The default transport. ``timeout`` bounds the connect, every wait for data, and the time to read the body."""
    request = urllib.request.Request(url, data=body, headers=dict(headers), method=method)
    deadline = time.monotonic() + timeout
    try:
        response: Any = _opener.open(request, timeout=timeout)
    except urllib.error.HTTPError as error:  # urllib raises for 304 and for every 4xx and 5xx, and the error is the response
        response = error
    try:
        chunks = []
        # read1 returns after one read of the socket. read(n) would wait until it has n bytes, so a server that sends a
        # byte at a time would keep the call past the deadline.
        read = getattr(response, "read1", response.read)
        while True:
            chunk = read(_CHUNK)
            if not chunk:
                break
            chunks.append(chunk)
            # `timeout` of the socket is per wait. A server that sends a byte at a time must not hold the call.
            if time.monotonic() > deadline:
                raise socket.timeout("the response took too long")
        return Response(
            int(response.getcode()),
            {name.lower(): value for name, value in response.headers.items()},
            b"".join(chunks),
        )
    finally:
        response.close()


def _reject_constant(name: str) -> Any:
    raise ValueError(name)


def _parse_json(body: bytes) -> Any:
    """The JSON of a body, or None when there is none or it is not JSON. NaN and Infinity are not JSON."""
    if not body:
        return None
    try:
        return json.loads(body.decode("utf-8"), parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        return None


def _sleep(seconds: float) -> None:
    time.sleep(seconds)


class Requester:
    """Sends the SDK's requests: the bearer token, the timeout and the one retry of a GET."""

    def __init__(self, base_url: str, secret: Secret, timeout: float, transport: Transport) -> None:
        self._base_url = base_url
        self._secret = secret
        self._timeout = timeout
        self._transport = transport

    def request(
        self,
        method: str,
        path: str,
        headers: Optional[Mapping[str, str]] = None,
        body: Optional[bytes] = None,
    ) -> HttpResult:
        """Sends one request. A GET gets one quick retry on a network error and on 502, 503 and 504.

        It raises ``NetworkError``. The exception carries text only, with the token removed.
        """
        if method != "GET":
            return self._once(method, path, headers, body)
        result: Optional[HttpResult] = None
        failure: Optional[NetworkError] = None
        for attempt in range(2):
            if attempt > 0:
                _sleep(_RETRY_DELAY_SECONDS)
            try:
                result = self._once(method, path, headers, body)
                failure = None
                if result.status not in _RETRY_STATUSES:
                    return result
            except NetworkError as error:
                failure = error
                result = None
        if failure is not None:
            raise failure
        assert result is not None
        return result

    def _once(self, method: str, path: str, headers: Optional[Mapping[str, str]], body: Optional[bytes]) -> HttpResult:
        sent: Dict[str, str] = {"Authorization": f"Bearer {self._secret.reveal()}", "Accept": "application/json"}
        sent.update(headers or {})
        failure: Optional[str] = None
        response: Optional[Response] = None
        try:
            response = self._transport(method, self._base_url + path, sent, body, self._timeout)
        except Exception as error:  # noqa: BLE001 - any failure of a transport is a failure to get a response
            # The reason is computed here and the exception is raised after this block. So the error that holds the
            # request (and so the token) is not left in `__context__` of what the caller sees.
            failure = self._describe(error)
        if response is None:
            raise NetworkError(failure or "the request failed")
        headers_out = {name.lower(): value for name, value in response.headers.items()}
        return HttpResult(response.status, headers_out.get("etag"), _parse_json(response.body))

    def _describe(self, error: BaseException) -> str:
        """Describes a failure in one line. It keeps no exception object, only text without the token."""
        inner = error.reason if isinstance(error, urllib.error.URLError) and isinstance(error.reason, BaseException) else error
        if isinstance(inner, (socket.timeout, TimeoutError)):
            return f"the request timed out after {self._timeout:g} s"
        return self._secret.redact(f"{type(error).__name__}: {error}")
