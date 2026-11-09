"""The two errors of the SDK."""

from __future__ import annotations

from typing import Optional


class PrefbaseError(Exception):
    """The server refused a request: it answered with a 4xx status.

    The fields come from the error body ``{error, code, key?, expected?, hint}``. A write that fails validation has a
    ``code`` such as ``invalid_type`` or ``not_in_enum``, with the preference ``key`` and what was ``expected``.
    ``key`` and ``expected`` are ``None`` when the server did not send them. ``hint`` is ``""`` in that case.
    """

    status: int
    code: str
    key: Optional[str]
    expected: Optional[str]
    hint: str

    def __init__(
        self,
        message: str,
        *,
        status: int,
        code: str,
        key: Optional[str] = None,
        expected: Optional[str] = None,
        hint: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.key = key
        self.expected = expected
        self.hint = hint if hint is not None else ""


class PrefbaseUnavailableError(Exception):
    """The SDK could not get an answer.

    A read raises it only when no fallback exists. A write raises it when the request fails or times out, or when the
    server answers 5xx. After a timeout the write may still have happened: read the segment again to see. The SDK
    never queues or retries a write.
    """

    reason: str
    status: Optional[int]

    def __init__(self, message: str, *, reason: str, status: Optional[int] = None) -> None:
        super().__init__(message)
        #: A short description of the failure, with the token removed.
        self.reason = reason
        #: The HTTP status, when the server answered.
        self.status = status
