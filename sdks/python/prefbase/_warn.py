"""Warnings that a log shows once per process."""

from __future__ import annotations

import threading
from typing import Any, Set

_seen: Set[str] = set()
_lock = threading.Lock()


def warn_once(logger: Any, key: str, message: str) -> None:
    """Logs a warning once per ``key`` in this process. A logger that raises never breaks a read."""
    with _lock:
        if key in _seen:
            return
        _seen.add(key)
    warn(logger, message)


def warn(logger: Any, message: str) -> None:
    """Logs a warning every time. A logger that raises never breaks a read."""
    try:
        logger.warning(message)
    except Exception:  # noqa: BLE001 - a broken logger is not a reason to fail a read
        pass


def reset_warnings() -> None:
    """Forgets every key, so a test can see a warning again. The package does not export it."""
    with _lock:
        _seen.clear()
