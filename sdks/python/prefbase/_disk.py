"""The last-known-good copy of a segment on disk, and of a project's definitions.

One file per project, user and segment, and one per project for the definitions. The file is ``<sha256>.python.json``,
so a folder that a Node process also uses holds two kinds of file and neither SDK reads the other's.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import time
from typing import Any, Dict, NamedTuple, Optional

from ._state import RawState, parse_definitions, parse_state

_FORMAT = 1
_SUFFIX = ".python.json"


class CopyKey(NamedTuple):
    """What identifies one copy. ``user`` is None for a project-scope segment."""

    project: str
    user: Optional[str]
    segment: str


def copy_path(cache_dir: str, key: CopyKey) -> str:
    """The file of one copy. The name is a hash, because a user id is up to 256 arbitrary characters and could hold
    ``/`` or ``..``. The file repeats the key, and a read refuses a file for another key."""
    ident = json.dumps([key.project, key.user, key.segment], separators=(",", ":"), ensure_ascii=False)
    digest = hashlib.sha256(ident.encode("utf-8", "surrogatepass")).hexdigest()
    return os.path.join(cache_dir, digest + _SUFFIX)


def write_copy(cache_dir: str, key: CopyKey, state: RawState) -> None:
    """Saves the last-known-good copy. The write is atomic: a temporary file in the same folder, then a rename.

    The file has mode 0600 and the folder is made on demand with mode 0700. It raises when the disk refuses.
    """
    record = {
        "format": _FORMAT,
        "project": key.project,
        "user": key.user,
        "segment": key.segment,
        "savedAt": int(time.time() * 1000),
        "state": {"values": state.values, "sources": state.sources, "meta": state.meta, "revision": state.revision},
    }
    _write_record(cache_dir, copy_path(cache_dir, key), record)


def definitions_path(cache_dir: str, project: str) -> str:
    """The file of the copy of a project's definitions, which keeps the last options. The hash input is a list of two
    and a segment's is a list of three, so the two names never meet."""
    ident = json.dumps([project, "definitions"], separators=(",", ":"), ensure_ascii=False)
    return os.path.join(cache_dir, hashlib.sha256(ident.encode("utf-8", "surrogatepass")).hexdigest() + _SUFFIX)


def write_definitions_copy(cache_dir: str, project: str, definitions: Dict[str, Any]) -> None:
    """Saves the last definitions the server sent, as ``write_copy`` saves a segment."""
    record = {"format": _FORMAT, "kind": "definitions", "project": project, "savedAt": int(time.time() * 1000), "definitions": definitions}
    _write_record(cache_dir, definitions_path(cache_dir, project), record)


def read_definitions_copy(cache_dir: str, project: str) -> Optional[Dict[str, Any]]:
    """Reads the copy of the definitions. A missing, unreadable, corrupt or foreign file gives None."""
    try:
        with open(definitions_path(cache_dir, project), "r", encoding="utf-8") as handle:
            record = json.loads(handle.read(), parse_constant=_reject_constant)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(record, dict) or record.get("format") != _FORMAT or record.get("kind") != "definitions":
        return None
    if record.get("project") != project:
        return None
    return parse_definitions(record.get("definitions"))


def _write_record(cache_dir: str, path: str, record: Dict[str, Any]) -> None:
    text = json.dumps(record, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    os.makedirs(cache_dir, mode=0o700, exist_ok=True)
    descriptor, temp = tempfile.mkstemp(dir=cache_dir, prefix=os.path.basename(path) + ".", suffix=".tmp")  # mode 0600
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def read_copy(cache_dir: str, key: CopyKey) -> Optional[RawState]:
    """Reads a copy. A missing, unreadable or corrupt file gives None."""
    try:
        with open(copy_path(cache_dir, key), "r", encoding="utf-8") as handle:
            record = json.loads(handle.read(), parse_constant=_reject_constant)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(record, dict) or record.get("format") != _FORMAT:
        return None
    if record.get("project") != key.project or record.get("user") != key.user or record.get("segment") != key.segment:
        return None
    return parse_state(record.get("state"))


def _reject_constant(name: str) -> None:
    raise ValueError(name)
